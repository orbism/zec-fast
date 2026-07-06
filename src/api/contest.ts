import { FastifyInstance, FastifyRequest } from 'fastify';
import crypto from 'crypto';
import { createHash } from 'crypto';
import { prisma } from '../lib/prisma';
import { Prisma } from '@prisma/client';
import { getUser } from './user';
import { walletConfigured, backendZaddr, zListReceivedByAddress, zSendMany, decodeMemoHex } from '../wallet/rpc';

// Admin-configurable, multi-game, multiple-concurrent tournaments.
// A verified user pays feeZat + a nonce memo to enter a specific tournament;
// their game score counts toward every OPEN paid entry they hold for that game.
// Sysop schedules/opens/closes; a ticker auto-opens at startAt and auto-closes
// (rank + on-chain commit + payout) at endAt.

const ENTRY_TTL_MS = 20 * 60 * 1000;
const COMMITMENT_DUST_ZEC = 0.0001;

function mode(): 'off' | 'test' | 'live' {
  const m = process.env.GAMBLING_MODE;
  return m === 'live' || m === 'test' ? m : 'off';
}
function isAdmin(user: { displayName: string | null }): boolean {
  const h = (process.env.ADMIN_HANDLE ?? 'orb').trim().toLowerCase();
  return h !== '' && (user.displayName ?? '').toLowerCase() === h;
}
async function requireVerified(req: FastifyRequest) {
  const user = await getUser(req);
  if (!user || !user.isVerified || user.frozen) return null;
  return user;
}
async function requireAdmin(req: FastifyRequest) {
  const user = await getUser(req);
  return user && user.isVerified && isAdmin(user) ? user : null;
}
function parseSplit(csv: string): number[] {
  const parts = csv.split(',').map((s) => parseFloat(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
  return parts.length && parts.reduce((a, b) => a + b, 0) <= 100 ? parts : [70, 20, 10];
}
function memoFor(nonce: string): string { return `ZEC-OS-T:${nonce}`; }

// Scan the wallet for an entry's nonce memo + sufficient amount; atomic claim.
async function maybeMarkPaid(entryId: string, nonce: string, valueZat: number): Promise<boolean> {
  if (!walletConfigured()) return false;
  const notes = await zListReceivedByAddress(backendZaddr(), 1);
  const funded = notes.find((n) => decodeMemoHex(n.memo).includes(nonce) && (n.amountZat ?? 0) >= valueZat);
  if (!funded) return false;
  // Only credit the payment while the tournament is genuinely OPEN and unfinished.
  // If it has closed (or its end time passed), the entry is NOT marked paid — no
  // one buys into a tournament that isn't running.
  const claimed = await prisma.contestEntry.updateMany({
    where: { id: entryId, status: 'pending', tournament: { status: 'open', endAt: { gt: new Date() } } },
    data: { status: 'paid', fundedTxid: funded.txid, paidAt: new Date() },
  });
  return claimed.count === 1;
}

// Score hook used by the games (rpg/shmup). Bumps every OPEN paid entry the user
// holds for that game if the new score is a personal best.
export async function submitContestScore(userId: string, game: string, score: number) {
  if (mode() === 'off') return;
  const now = new Date();
  const entries = await prisma.contestEntry.findMany({
    where: { userId, status: 'paid', tournament: { game, status: 'open', endAt: { gt: now } } },
  });
  for (const e of entries) {
    if (score > e.score) await prisma.contestEntry.update({ where: { id: e.id }, data: { score } });
  }
  // test mode: auto-enter any open tournament for this game the user hasn't joined
  if (mode() === 'test') {
    const open = await prisma.tournament.findMany({ where: { game, status: 'open', endAt: { gt: now } } });
    for (const t of open) {
      const existing = await prisma.contestEntry.findUnique({ where: { tournamentId_userId: { tournamentId: t.id, userId } } });
      if (!existing) {
        await prisma.contestEntry.create({ data: { tournamentId: t.id, userId, nonce: crypto.randomBytes(12).toString('hex'), status: 'paid', valueZat: 0, memoText: '', zip321: '', score, paidAt: now, expiresAt: new Date(now.getTime() + ENTRY_TTL_MS) } });
      } else if (existing.status === 'paid' && score > existing.score) {
        await prisma.contestEntry.update({ where: { id: existing.id }, data: { score } });
      }
    }
  }
}

// Close a tournament: rank, on-chain commit, payout, mark closed.
export async function closeTournament(tournamentId: string, log: (m: string) => void = console.log) {
  const t = await prisma.tournament.findUnique({ where: { id: tournamentId } });
  if (!t || t.status === 'closed') return;
  const entries = await prisma.contestEntry.findMany({
    where: { tournamentId, status: 'paid' },
    orderBy: { score: 'desc' }, take: 20,
    include: { user: { select: { displayName: true, address: true } } },
  });
  const board = entries.slice(0, 10).map((e, i) => ({ rank: i + 1, handle: e.user.displayName, score: e.score }));
  const hash = createHash('sha256').update(JSON.stringify(board) + tournamentId).digest('hex');
  for (let i = 0; i < entries.length; i++) await prisma.contestEntry.update({ where: { id: entries[i].id }, data: { rank: i + 1 } });

  let txid: string | null = null;
  const split = parseSplit(t.splitCsv);
  const poolZat = entries.reduce((s, e) => s + e.valueZat, 0);

  if (mode() === 'live' && walletConfigured()) {
    try { txid = await zSendMany(backendZaddr(), [{ address: backendZaddr(), amount: COMMITMENT_DUST_ZEC, memo: `ZEC-OS-COMMIT:${tournamentId}:${hash}` }]); }
    catch (e) { log(`[contest] commit broadcast failed: ${e}`); }
    // payouts to winners' verified addresses
    for (let i = 0; i < Math.min(split.length, entries.length); i++) {
      const zat = Math.floor((poolZat * split[i]) / 100);
      if (zat <= 0) continue;
      const w = entries[i];
      try {
        const ptx = await zSendMany(backendZaddr(), [{ address: w.user.address, amount: zat / 100_000_000, memo: `ZEC-OS ${t.name} — rank #${i + 1} prize. GG ${w.user.displayName ?? ''}` }]);
        await prisma.contestEntry.update({ where: { id: w.id }, data: { payoutZat: BigInt(zat), payoutTxid: ptx } });
        log(`[contest] rank ${i + 1} → ${w.user.displayName}: ${zat} zat`);
      } catch (e) { log(`[contest] payout rank ${i + 1} FAILED: ${e}`); }
    }
  } else {
    log(`[contest] TEST/off close ${t.name}: hash ${hash}, pool ${poolZat} zat, ${entries.length} entries`);
  }
  // Void any still-pending (unpaid) entries so their payment memos/QRs can never
  // be honored after the tournament has closed.
  await prisma.contestEntry.updateMany({ where: { tournamentId, status: 'pending' }, data: { status: 'expired' } });
  await prisma.tournament.update({ where: { id: tournamentId }, data: { status: 'closed', commitHash: hash, commitTxid: txid } });
}

// Ticker: open scheduled tournaments whose start has passed; close open ones past end.
export async function contestTick() {
  const now = new Date();
  const toOpen = await prisma.tournament.findMany({ where: { status: 'scheduled', startAt: { lte: now }, endAt: { gt: now } } });
  for (const t of toOpen) await prisma.tournament.update({ where: { id: t.id }, data: { status: 'open' } });
  const toClose = await prisma.tournament.findMany({ where: { status: { in: ['scheduled', 'open'] }, endAt: { lte: now } } });
  for (const t of toClose) { try { await closeTournament(t.id); } catch (e) { console.error('[contest] close failed', t.id, e); } }
}
export function startContestTicker() {
  contestTick().catch(() => {});
  setInterval(() => contestTick().catch(() => {}), 30_000);
  console.log('[contest] ticker started (30s)');
}

function serializeTournament(t: { id: string; game: string; name: string; feeZat: number; startAt: Date; endAt: Date; status: string; commitTxid: string | null }, entries: { rank: number | null; score: number; user: { displayName: string | null } }[], myEntry: unknown) {
  return {
    id: t.id, game: t.game, name: t.name, feeZat: t.feeZat,
    feeZEC: (t.feeZat / 100_000_000).toFixed(8),
    startAt: t.startAt.getTime(), endAt: t.endAt.getTime(), status: t.status,
    prizePoolZat: entries.length * t.feeZat,
    commitTxid: t.commitTxid,
    entries: entries.slice(0, 10).map((e, i) => ({ rank: i + 1, handle: e.user.displayName, score: e.score })),
    myEntry,
  };
}

export async function contestRoutes(server: FastifyInstance) {
  // Public list of tournaments for a game (open + upcoming + recently closed), with my entry.
  server.get<{ Querystring: { game?: string } }>('/status', async (req, reply) => {
    const game = (req.query?.game ?? 'rpg').trim();
    const now = new Date();
    const list = await prisma.tournament.findMany({
      where: { game, OR: [{ status: { in: ['scheduled', 'open'] } }, { status: 'closed', endAt: { gt: new Date(now.getTime() - 3 * 24 * 3600_000) } }] },
      orderBy: [{ status: 'asc' }, { endAt: 'asc' }], take: 12,
    });
    const user = await requireVerified(req);
    const out = [];
    for (const t of list) {
      const paid = await prisma.contestEntry.findMany({ where: { tournamentId: t.id, status: 'paid' }, orderBy: { score: 'desc' }, take: 10, include: { user: { select: { displayName: true } } } });
      let myEntry = null;
      if (user) {
        let e = await prisma.contestEntry.findUnique({ where: { tournamentId_userId: { tournamentId: t.id, userId: user.id } } });
        // Payment is only possible while the tournament is genuinely open & unfinished.
        const canPay = t.status === 'open' && new Date() < t.endAt;
        if (e && e.status === 'pending' && canPay && new Date() <= e.expiresAt) {
          try { if (await maybeMarkPaid(e.id, e.nonce, e.valueZat)) e = await prisma.contestEntry.findUnique({ where: { id: e.id } }); }
          catch (err) { server.log.warn({ err }, 'contest pay check'); }
        }
        if (e) {
          const payable = e.status === 'pending' && canPay && new Date() <= e.expiresAt;
          const status = e.status === 'paid' ? 'paid' : (payable ? 'pending' : 'expired');
          myEntry = {
            status,
            valueZEC: (e.valueZat / 100_000_000).toFixed(8),
            // Never hand out payment rails for a tournament that isn't open — this is
            // what stops stragglers from sending money when there's no live contest.
            toAddress: payable ? (backendZaddr() || null) : null,
            memoText: payable ? e.memoText : '',
            zip321: payable ? e.zip321 : '',
            expiresAt: e.expiresAt.getTime(),
            score: e.score,
            rank: e.rank,
          };
        }
      }
      out.push(serializeTournament(t, paid, myEntry));
    }
    return reply.send({ mode: mode(), game, tournaments: out });
  });

  // Enter a specific tournament.
  server.post<{ Body: { tournamentId: string } }>('/enter', async (req, reply) => {
    if (mode() === 'off') return reply.status(503).send({ error: 'Tournaments are closed' });
    const user = await requireVerified(req);
    if (!user) return reply.status(401).send({ error: 'Verified account required' });
    const t = await prisma.tournament.findUnique({ where: { id: req.body?.tournamentId ?? '' } });
    if (!t || t.status !== 'open' || new Date() > t.endAt) return reply.status(409).send({ error: 'That tournament is not open' });
    if (mode() === 'live' && !walletConfigured()) return reply.status(501).send({ error: 'Tournament payments not configured' });

    const existing = await prisma.contestEntry.findUnique({ where: { tournamentId_userId: { tournamentId: t.id, userId: user.id } } });
    if (existing?.status === 'paid') return reply.send({ ok: true });
    if (existing && existing.status === 'pending' && new Date() <= existing.expiresAt) return reply.send({ ok: true });

    const nonce = crypto.randomBytes(12).toString('hex');
    const memoText = memoFor(nonce);
    const valueZEC = (t.feeZat / 100_000_000).toFixed(8);
    const zip321 = `zcash:${backendZaddr()}?amount=${valueZEC}&memo=${Buffer.from(memoText, 'utf8').toString('base64url')}`;
    const test = mode() === 'test';
    // The payment window never extends past the tournament's own end time.
    const expiresAt = new Date(Math.min(Date.now() + ENTRY_TTL_MS, t.endAt.getTime()));
    const data = { tournamentId: t.id, userId: user.id, nonce, memoText, zip321, valueZat: t.feeZat, status: test ? 'paid' : 'pending', paidAt: test ? new Date() : null, expiresAt };
    if (existing) await prisma.contestEntry.update({ where: { id: existing.id }, data });
    else await prisma.contestEntry.create({ data });
    return reply.send({ ok: true });
  });

  // Generic authenticated score submit (used by non-RPG games, e.g. shmup).
  server.post<{ Body: { game: string; score: number } }>('/score', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user) return reply.status(401).send({ error: 'Verified account required' });
    const game = (req.body?.game ?? '').trim();
    const score = Math.max(0, Math.floor(req.body?.score ?? 0));
    if (!game) return reply.status(400).send({ error: 'game required' });
    try { await submitContestScore(user.id, game, score); } catch (err) { server.log.warn({ err }, 'contest /score'); }
    return reply.send({ ok: true });
  });

  server.get('/history', async (req, reply) => {
    const game = (req.query as { game?: string })?.game ?? 'rpg';
    const closed = await prisma.tournament.findMany({ where: { game, status: 'closed' }, orderBy: { endAt: 'desc' }, take: 20 });
    const weeks = [];
    for (const t of closed) {
      const top = await prisma.contestEntry.findMany({ where: { tournamentId: t.id, rank: { not: null } }, orderBy: { rank: 'asc' }, take: 3, include: { user: { select: { displayName: true } } } });
      weeks.push({ id: t.id, name: t.name, endAt: t.endAt.getTime(), commitTxid: t.commitTxid, entries: top.map((e) => ({ rank: e.rank!, handle: e.user.displayName, score: e.score, payoutZat: e.payoutZat != null ? Number(e.payoutZat) : null })) });
    }
    return reply.send({ weeks });
  });

  // ── Sysop controls ──────────────────────────────────────────────────────────
  server.post<{ Body: { game: string; name: string; feeZEC: number; startAt: number; endAt: number; splitCsv?: string } }>('/admin/create', async (req, reply) => {
    const admin = await requireAdmin(req);
    if (!admin) return reply.status(403).send({ error: 'Sysop only' });
    const b = req.body ?? ({} as { game?: string; name?: string; feeZEC?: number; startAt?: number; endAt?: number; splitCsv?: string });
    const game = (b.game ?? 'rpg').trim();
    const feeZat = Math.max(0, Math.round((b.feeZEC ?? 0.01) * 100_000_000));
    const startAt = new Date(b.startAt ?? Date.now());
    const endAt = new Date(b.endAt ?? Date.now() + 3600_000);
    if (endAt <= startAt) return reply.status(400).send({ error: 'endAt must be after startAt' });
    const status = startAt <= new Date() ? 'open' : 'scheduled';
    const t = await prisma.tournament.create({ data: { game, name: (b.name ?? 'Tournament').slice(0, 60), feeZat, startAt, endAt, splitCsv: b.splitCsv || '70,20,10', status } });
    return reply.send({ ok: true, id: t.id });
  });

  server.post<{ Body: { id: string } }>('/admin/open', async (req, reply) => {
    const admin = await requireAdmin(req);
    if (!admin) return reply.status(403).send({ error: 'Sysop only' });
    await prisma.tournament.update({ where: { id: req.body?.id ?? '' }, data: { status: 'open' } });
    return reply.send({ ok: true });
  });
  server.post<{ Body: { id: string } }>('/admin/close', async (req, reply) => {
    const admin = await requireAdmin(req);
    if (!admin) return reply.status(403).send({ error: 'Sysop only' });
    await closeTournament(req.body?.id ?? '', (m) => server.log.info(m));
    return reply.send({ ok: true });
  });
  server.post<{ Body: { id: string } }>('/admin/delete', async (req, reply) => {
    const admin = await requireAdmin(req);
    if (!admin) return reply.status(403).send({ error: 'Sysop only' });
    await prisma.tournament.delete({ where: { id: req.body?.id ?? '' } }).catch(() => {});
    return reply.send({ ok: true });
  });
  server.get('/admin/list', async (req, reply) => {
    const admin = await requireAdmin(req);
    if (!admin) return reply.status(403).send({ error: 'Sysop only' });
    const ts = await prisma.tournament.findMany({ orderBy: { createdAt: 'desc' }, take: 40, include: { _count: { select: { entries: true } } } });
    return reply.send({ tournaments: ts.map((t) => ({ id: t.id, game: t.game, name: t.name, feeZEC: (t.feeZat / 100_000_000).toFixed(4), startAt: t.startAt.getTime(), endAt: t.endAt.getTime(), status: t.status, entries: t._count.entries, splitCsv: t.splitCsv })) });
  });
}
