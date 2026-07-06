import { FastifyInstance, FastifyRequest } from 'fastify';
import crypto from 'crypto';
import { prisma } from '../lib/prisma';
import { currentWeekId } from '../lib/week';
import { getUser } from './user';
import { walletConfigured, backendZaddr, zListReceivedByAddress, decodeMemoHex } from '../wallet/rpc';
import { Prisma } from '@prisma/client';
import { newRun, apply, normalizeRun, type RunState, type Action, type CharacterClass, shopItemMeta } from '../game/engine';
import { submitContestScore } from './contest';

// Weekly paid tournament for the BBS RPG. A verified user's RPG character is
// their contest identity — one character, one entry per week. Entry = 0.01 ZEC
// paid to the system wallet with a nonce memo; the memo qualifies the entry
// (nonce maps to the user server-side, so no name/address needs to ride along).

const ENTRY_TTL_MS = 15 * 60 * 1000;

function mode(): 'off' | 'test' | 'live' {
  const m = process.env.GAMBLING_MODE;
  return m === 'live' || m === 'test' ? m : 'off';
}
function entryFeeZat(): number {
  return parseInt(process.env.WEEKLY_ENTRY_FEE || '1000000'); // 0.01 ZEC
}
function memoFor(weekId: string, nonce: string): string {
  return `ZEC-OS-RPG:${weekId}:${nonce}`;
}

async function maybeMarkPaid(entryId: string, nonce: string, valueZat: number): Promise<boolean> {
  // Scan the system wallet for the entry memo; atomic claim exactly like the
  // auth challenge flow so concurrent polls can't double-process.
  if (!walletConfigured()) return false;
  const notes = await zListReceivedByAddress(backendZaddr(), 1);
  const funded = notes.find((n) => decodeMemoHex(n.memo).includes(nonce) && (n.amountZat ?? 0) >= valueZat);
  if (!funded) return false;
  const claimed = await prisma.rpgEntry.updateMany({
    where: { id: entryId, status: 'pending' },
    data: { status: 'paid', fundedTxid: funded.txid, paidAt: new Date() },
  });
  return claimed.count === 1;
}

async function serializeEntry(e: { status: string; valueZat: number; memoText: string; zip321: string; expiresAt: Date; score: number; rank: number | null }) {
  return {
    status: e.status,
    valueZat: e.valueZat,
    valueZEC: (e.valueZat / 100_000_000).toFixed(8),
    toAddress: backendZaddr() || null,
    memoText: e.memoText,
    zip321: e.zip321,
    expiresAt: e.expiresAt.getTime(),
    score: e.score,
    rank: e.rank,
  };
}

async function requireVerified(req: FastifyRequest) {
  const user = await getUser(req);
  if (!user || !user.isVerified) return null;
  if (user.frozen) return null; // bbs- or fully-frozen: no game
  return user;
}

// Sysop god powers — gated on the verified admin handle (default "orb").
// Display names are DB-unique case-insensitively, so the handle is exclusive.
function isAdmin(user: { displayName: string | null }): boolean {
  const h = (process.env.ADMIN_HANDLE ?? 'orb').trim().toLowerCase();
  return h !== '' && (user.displayName ?? '').toLowerCase() === h;
}

export async function rpgRoutes(server: FastifyInstance) {
  // One-stop tournament state: mode, fee, leaderboard, and (if authed) my entry.
  // Pending entries are payment-checked here, so the client just polls status.
  server.get('/status', async (req, reply) => {
    const weekId = currentWeekId();
    const [entries, commitment] = await Promise.all([
      prisma.rpgEntry.findMany({
        where: { weekId, status: 'paid' },
        orderBy: { score: 'desc' },
        take: 10,
        include: { user: { select: { displayName: true, game: { select: { level: true } } } } },
      }),
      prisma.weeklyCommitment.findUnique({ where: { weekId } }),
    ]);

    let myEntry = null;
    const user = await requireVerified(req);
    if (user) {
      let e = await prisma.rpgEntry.findUnique({ where: { userId_weekId: { userId: user.id, weekId } } });
      if (e && e.status === 'pending') {
        if (new Date() > e.expiresAt) {
          // expired pending entry — surfaced as such; re-enter mints a new nonce
        } else {
          try {
            if (await maybeMarkPaid(e.id, e.nonce, e.valueZat)) {
              e = await prisma.rpgEntry.findUnique({ where: { id: e.id } });
            }
          } catch (err) {
            server.log.warn({ err }, 'RPG entry payment check failed');
          }
        }
      }
      if (e) {
        const expired = e.status === 'pending' && new Date() > e.expiresAt;
        myEntry = { ...(await serializeEntry(e)), status: expired ? 'expired' : e.status };
      }
    }

    return reply.send({
      mode: mode(),
      weekId,
      feeZat: entryFeeZat(),
      prizePoolZat: entries.length * entryFeeZat(),
      entries: entries.map((e, i) => ({
        rank: i + 1,
        handle: e.user.displayName,
        level: e.user.game?.level ?? null,
        score: e.score,
      })),
      commitmentTxid: commitment?.txid ?? null,
      myEntry,
    });
  });

  // DEPRECATED. The old auto-weekly tournament could mint a payment memo whenever
  // GAMBLING_MODE was on — i.e. with no sysop-activated contest. That's exactly
  // the "straggler pays when nothing is running" path we want closed. Entries now
  // go ONLY through the sysop-scheduled system (/api/contest/enter), which mints
  // a contestant memo only while an open tournament exists. This route no longer
  // creates entries or hands out any pay-to address / memo / QR.
  server.post('/enter', async (_req, reply) => {
    return reply.status(410).send({ error: 'Tournament entry has moved. Enter an active tournament from the Tournaments screen.' });
  });

  // Past weeks — final rankings with prizes and on-chain commitments.
  server.get('/history', async (_req, reply) => {
    const [ranked, commitments] = await Promise.all([
      prisma.rpgEntry.findMany({
        where: { rank: { not: null } },
        orderBy: [{ weekId: 'desc' }, { rank: 'asc' }],
        take: 120, // ~last year at top-10/week
        include: { user: { select: { displayName: true } } },
      }),
      prisma.weeklyCommitment.findMany({ orderBy: { weekId: 'desc' }, take: 60 }),
    ]);
    const txids = new Map(commitments.map((c) => [c.weekId, c.txid]));
    const weeks = new Map<string, { weekId: string; commitmentTxid: string | null; entries: { rank: number; handle: string | null; score: number; payoutZat: number | null }[] }>();
    for (const e of ranked) {
      if (!weeks.has(e.weekId)) weeks.set(e.weekId, { weekId: e.weekId, commitmentTxid: txids.get(e.weekId) ?? null, entries: [] });
      const w = weeks.get(e.weekId)!;
      if (w.entries.length < 3) w.entries.push({ rank: e.rank!, handle: e.user.displayName, score: e.score, payoutZat: e.payoutZat != null ? Number(e.payoutZat) : null });
    }
    return reply.send({ weeks: [...weeks.values()] });
  });

  // ── Sysop console ───────────────────────────────────────────────────────────
  server.get('/admin/players', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user || !isAdmin(user)) return reply.status(403).send({ error: 'Sysop only' });
    // ALL verified users (not just RPG players), with live-session presence so the
    // sysop can see/chat/freeze anyone who's logged into the OS — BBS or not.
    const ONLINE_WINDOW_MS = 5 * 60 * 1000;
    const now = Date.now();
    const [users, sessions] = await Promise.all([
      prisma.user.findMany({
        where: { isVerified: true, displayName: { not: null } },
        include: { game: true },
        take: 300,
      }),
      prisma.userSession.groupBy({
        by: ['userId'],
        where: { revokedAt: null, expiresAt: { gt: new Date() } },
        _max: { lastSeenAt: true },
      }),
    ]);
    const seen = new Map(sessions.map((s) => [s.userId, s._max.lastSeenAt?.getTime() ?? 0]));
    const players = users.map((u) => {
      const run = (u.game?.data as { run?: RunState } | null)?.run;
      const lastSeen = seen.get(u.id) ?? 0;
      return {
        handle: u.displayName,
        online: lastSeen >= now - ONLINE_WINDOW_MS,
        lastSeenAt: lastSeen ? new Date(lastSeen) : null,
        frozen: u.frozen, chatRole: u.chatRole,
        level: u.game?.level ?? null, class: u.game?.class ?? null, score: u.game?.score ?? null,
        phase: run?.phase ?? null,
        rebirthAt: run?.player?.rebirthAt ?? null,
        lastPlayedAt: u.game?.lastPlayedAt ?? null,
      };
    });
    // online first, then most-recently-seen, then handle
    players.sort((a, b) =>
      Number(b.online) - Number(a.online)
      || (b.lastSeenAt?.getTime() ?? 0) - (a.lastSeenAt?.getTime() ?? 0)
      || (a.handle ?? '').localeCompare(b.handle ?? ''));
    return reply.send({ players });
  });

  server.post<{ Body: { handle: string } }>('/admin/clear-timeout', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user || !isAdmin(user)) return reply.status(403).send({ error: 'Sysop only' });
    const handle = (req.body?.handle ?? '').trim();
    if (!handle) return reply.status(400).send({ error: 'handle required' });
    const target = await prisma.user.findUnique({ where: { nameKey: handle.toLowerCase() }, include: { game: true } });
    if (!target?.game) return reply.status(404).send({ error: 'No such player' });
    const run = (target.game.data as { run?: RunState } | null)?.run;
    if (!run || run.phase !== 'dead') return reply.status(409).send({ error: 'Player is not dead' });
    run.player = { ...run.player, rebirthAt: 0 };
    await prisma.userGame.update({
      where: { userId: target.id },
      data: { data: { run } as unknown as Prisma.InputJsonValue },
    });
    server.log.info({ sysop: user.displayName, target: handle }, 'sysop cleared rebirth timeout');
    return reply.send({ ok: true });
  });

  // ── Server-authoritative gameplay ──────────────────────────────────────────
  // The engine owns all state and RNG; the client only submits actions.
  // Ranked scores are written exclusively here, when a run ends.

  const actionHits = new Map<string, number[]>();
  function actionLimited(userId: string): boolean {
    const now = Date.now();
    const hits = (actionHits.get(userId) ?? []).filter((t) => now - t < 2000);
    if (hits.length >= 8) return true; // 8 actions / 2s — humanly generous, bot-hostile
    hits.push(now);
    actionHits.set(userId, hits);
    return false;
  }

  async function persistRun(userId: string, state: RunState) {
    await prisma.userGame.upsert({
      where: { userId },
      create: { userId, data: { run: state } as unknown as Prisma.InputJsonValue, level: state.player.level, class: state.player.class, score: state.player.score, lastPlayedAt: new Date() },
      update: { data: { run: state } as unknown as Prisma.InputJsonValue, level: state.player.level, class: state.player.class, score: state.player.score, lastPlayedAt: new Date() },
    });
  }

  async function submitRankedScore(userId: string, score: number) {
    if (mode() === 'off') return;
    // New admin-configurable tournaments (multiple concurrent, game='rpg').
    try { await submitContestScore(userId, 'rpg', score); } catch (err) { server.log.warn({ err }, 'contest score'); }
    // Legacy weekly RpgEntry path (kept until fully migrated):
    const weekId = currentWeekId();
    const entry = await prisma.rpgEntry.findUnique({ where: { userId_weekId: { userId, weekId } } });
    if (entry?.status === 'paid') {
      if (score > entry.score) await prisma.rpgEntry.update({ where: { id: entry.id }, data: { score } });
      return;
    }
    if (mode() === 'test') {
      // test mode: playing counts as entered; keep personal best
      const nonce = crypto.randomBytes(12).toString('hex');
      const e = await prisma.rpgEntry.upsert({
        where: { userId_weekId: { userId, weekId } },
        create: { userId, weekId, nonce, valueZat: 0, memoText: '', zip321: '', status: 'paid', paidAt: new Date(), score, expiresAt: new Date(Date.now() + ENTRY_TTL_MS) },
        update: { status: 'paid', paidAt: new Date() },
      });
      if (score > e.score) await prisma.rpgEntry.update({ where: { id: e.id }, data: { score } });
    }
    // live mode without a paid entry: run is unranked, nothing recorded
  }

  function runResponse(state: RunState, log: string[] = []) {
    return { state, log, shop: state.shopItems.map(shopItemMeta).filter(Boolean) };
  }

  server.get('/run', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user) return reply.status(401).send({ error: 'Verified account required' });
    const g = await prisma.userGame.findUnique({ where: { userId: user.id } });
    const run = (g?.data as { run?: RunState } | null)?.run;
    return reply.send(run ? runResponse(normalizeRun(run)) : {});
  });

  server.post<{ Body: { class: CharacterClass } }>('/run/new', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user) return reply.status(401).send({ error: 'Verified account required' });
    const cls = req.body?.class;
    if (!['miner', 'shielder', 'trader', 'technomancer'].includes(cls)) return reply.status(400).send({ error: 'Invalid class' });
    const g0 = await prisma.userGame.findUnique({ where: { userId: user.id } });
    const prev = (g0?.data as { run?: RunState } | null)?.run;
    if (prev) {
      const n = normalizeRun(prev);
      if (n.phase === 'dead' && Date.now() < (n.player.rebirthAt ?? 0)) {
        return reply.status(403).send({ error: 'You are dead. The roots release you when the timer ends — no rerolls.', rebirthAt: n.player.rebirthAt });
      }
    }
    // Identity is server-decided: the character IS the verified account.
    const state = newRun(user.displayName ?? `anon_${user.address.slice(-4)}`, cls);
    await persistRun(user.id, state);
    return reply.send(runResponse(state));
  });

  server.post<{ Body: { action: Action } }>('/run/act', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user) return reply.status(401).send({ error: 'Verified account required' });
    if (actionLimited(user.id)) return reply.status(429).send({ error: 'Too fast — the forest notices haste.' });
    const g = await prisma.userGame.findUnique({ where: { userId: user.id } });
    const raw = (g?.data as { run?: RunState } | null)?.run;
    if (!raw) return reply.status(404).send({ error: 'No active run' });
    const run = normalizeRun(raw);
    const action = req.body?.action;
    if (!action || typeof action.type !== 'string') return reply.status(400).send({ error: 'Invalid action' });
    if (run.phase === 'dead' && action.type !== 'rebirth')
      return reply.status(409).send({ error: 'You are dead — await rebirth', rebirthAt: run.player.rebirthAt ?? 0 });

    const { state, log } = apply(run, action);
    await persistRun(user.id, state);
    if (state.phase === 'dead' && run.phase !== 'dead') {
      // Ranked score locks in at the moment of death
      try { await submitRankedScore(user.id, state.player.score); }
      catch (err) { server.log.error({ err }, 'ranked score submission failed'); }
    }
    return reply.send(runResponse(state, log));
  });
}
