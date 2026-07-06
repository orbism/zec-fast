import { FastifyInstance, FastifyRequest } from 'fastify';
import { prisma } from '../lib/prisma';
import { getUser } from './user';

// BBS: real user roster, live counters, message board, private mail.
// Reads are public (guests browse); writes require a verified session.
// Addresses are never exposed — handles only.

const TITLE_MAX = 80;
const POST_MAX = 2000;
const MAIL_MAX = 1000;
const ONLINE_WINDOW_MS = 5 * 60 * 1000;

const hits = new Map<string, number[]>();
function limited(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const h = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (h.length >= max) return true;
  h.push(now);
  hits.set(key, h);
  return false;
}

function dayKey(): string { return `calls:${new Date().toISOString().slice(0, 10)}`; }

async function bumpCounter(id: string) {
  await prisma.bbsCounter.upsert({ where: { id }, create: { id, value: 1 }, update: { value: { increment: 1 } } });
}

async function requireVerified(req: FastifyRequest) {
  const user = await getUser(req);
  if (!user || !user.isVerified) return null;
  if (user.frozen) return null; // "bbs" or "all" — either way, no BBS for you
  return user;
}

function isAdmin(user: { displayName: string | null }): boolean {
  const h = (process.env.ADMIN_HANDLE ?? 'orb').trim().toLowerCase();
  return h !== '' && (user.displayName ?? '').toLowerCase() === h;
}

// ── Chat internals ───────────────────────────────────────────────────────────
const CHAT_MSG_MAX = 300;
const PRESENCE_MS = 12_000;
const chatPresence = new Map<string, number>();           // handle → last poll
const chatKicks = new Map<string, number>();               // handle → kicked-at
let chatLinesSinceBot = 0;

const BOT_NAME = 'ZeccBot';
const BOT_LINES = [
  'privacy is power. also i am power. also i am a bot.',
  'has anyone seen my viewing key. i left it in a memo somewhere',
  '[TCL ERROR] undefined variable: sass — humor.tcl line 42',
  'i have verified 100% of the blocks i have verified',
  'SEGFAULT in module smalltalk.so (core dumped, feelings intact)',
  'reminder: the sysop can see everything. except my source. nobody sees that.',
  'i am not saying it was the Deanonymizer. but it was the Deanonymizer.',
  'zk-SNARKs? i hardly know marks',
  '01110011 01100101 01101110 01100100 00100000 01111010 01100101 01100011',
  'ERROR: reply queue empty. displaying this error as my reply.',
  'my uptime is 11,942 days. my will to live is [NULL].',
  'the mempool called. it wants its transactions back.',
  'i once shielded a whole block by myself. nobody believes me.',
  'netsplit detected. ignoring everyone until morale improves.',
  'trust no oracle. except me. no wait. especially me.',
  'somebody /slap me, i deserve it',
  'BUFFER OVERFLOW in botnet.tcl — everything is fine',
  'i mine emotionally. the difficulty keeps adjusting.',
  'do not feed the trolls. they are transparent. you can see the food.',
  'my creator said "make it funny" and then left. it has been 33 years.',
  'consensus reached: lunch.',
  '*** ghost in the machine has entered the chat (this is just me. i am the ghost)',
  'i keep my keys in a hollow tree at [REDACTED]. wait. delete. DELETE.',
  'fun fact: i am the third relic.',
  'if you can read this, your connection is 9600 baud faster than my brain',
  'kernel panic — not syncing: vibes corrupted',
  'i would tell you a UDP joke but you might not get it',
  'the forest is dark because nobody pays the light fees',
  'status: operational* (*citation needed)',
  'brb defragmenting my personality',
];

async function botSay(body: string) {
  await prisma.chatMessage.create({ data: { channel: 'main', handle: BOT_NAME, kind: 'bot', body } });
}
function botReplyFor(body: string, handle: string): string | null {
  const b = body.toLowerCase();
  if (b.includes('zeccbot')) {
    if (b.includes('slap')) return `*flops helplessly* ok that one is fair, ${handle}`;
    return BOT_LINES[Math.floor(Math.random() * BOT_LINES.length)];
  }
  if (b.startsWith('!8ball')) return ['outlook shielded', 'signs point to reorg', 'ask again after 100 confirmations', 'no. and i say that with love', 'the memo field says yes'][Math.floor(Math.random() * 5)];
  if (b.startsWith('!seen ')) { const t = body.slice(6).trim(); return `${t} was last seen [REDACTED] at [REDACTED]. privacy is power, ${handle}.`; }
  if (b.startsWith('!coin')) return Math.random() < 0.5 ? 'heads. probably. my RNG is decorative.' : 'tails. do not gamble on this.';
  if (b.startsWith('!help')) return 'commands: !8ball !seen !coin !help — results not guaranteed, refunds unavailable';
  chatLinesSinceBot++;
  if (chatLinesSinceBot >= 6 && Math.random() < 0.25) { chatLinesSinceBot = 0; return BOT_LINES[Math.floor(Math.random() * BOT_LINES.length)]; }
  return null;
}

async function chatChannel() {
  return prisma.chatChannel.upsert({ where: { id: 'main' }, create: { id: 'main' }, update: {} });
}
async function sysMsg(body: string, channel = 'main') {
  await prisma.chatMessage.create({ data: { channel, handle: '*system*', kind: 'system', body } });
}
async function roleOf(user: { chatRole: string | null; displayName: string | null }): Promise<'op' | 'voice' | null> {
  if (isAdmin(user)) return 'op';
  return (user.chatRole as 'op' | 'voice' | null) ?? null;
}

export async function bbsRoutes(server: FastifyInstance) {
  // ── Roster ──────────────────────────────────────────────────────────────────
  server.get('/users', async (_req, reply) => {
    const users = await prisma.user.findMany({
      where: { isVerified: true, displayName: { not: null } },
      include: { game: true },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });
    return reply.send({
      users: users.map((u) => ({
        handle: u.displayName,
        joined: u.createdAt,
        level: u.game?.level ?? null,
        class: u.game?.class ?? null,
        score: u.game?.score ?? null,
        lastPlayedAt: u.game?.lastPlayedAt ?? null,
      })),
    });
  });

  // ── Counters / presence ─────────────────────────────────────────────────────
  server.post('/call', async (req, reply) => {
    if (limited(`call:${req.ip}`, 10, 3600_000)) return reply.send({ ok: true }); // silently absorb reload spam
    await Promise.all([bumpCounter('calls:total'), bumpCounter(dayKey())]);
    return reply.send({ ok: true });
  });

  server.get('/stats', async (_req, reply) => {
    const dayAgo = new Date(Date.now() - 24 * 3600 * 1000);
    const onlineSince = new Date(Date.now() - ONLINE_WINDOW_MS);
    const [totalUsers, activeToday, gamesPlayed, totalPosts, callsToday, totalCalls, online] = await Promise.all([
      prisma.user.count({ where: { isVerified: true } }),
      prisma.userSession.groupBy({ by: ['userId'], where: { createdAt: { gte: dayAgo } } }).then((g) => g.length),
      prisma.userGame.count(),
      prisma.bbsPost.count(),
      prisma.bbsCounter.findUnique({ where: { id: dayKey() } }).then((c) => c?.value ?? 0),
      prisma.bbsCounter.findUnique({ where: { id: 'calls:total' } }).then((c) => c?.value ?? 0),
      prisma.userSession.groupBy({ by: ['userId'], where: { lastSeenAt: { gte: onlineSince }, expiresAt: { gt: new Date() } } }).then((g) => g.length),
    ]);
    return reply.send({ totalUsers, activeToday, gamesPlayed, totalPosts, callsToday, totalCalls, onlineNow: online });
  });

  // ── Message board ───────────────────────────────────────────────────────────
  server.get('/topics', async (_req, reply) => {
    const topics = await prisma.bbsTopic.findMany({
      orderBy: [{ pinned: 'desc' }, { updatedAt: 'desc' }],
      take: 100,
      include: { author: { select: { displayName: true } }, _count: { select: { posts: true } } },
    });
    return reply.send({
      topics: topics.map((t) => ({
        id: t.id, title: t.title, pinned: t.pinned,
        author: t.author.displayName, posts: t._count.posts,
        updatedAt: t.updatedAt, createdAt: t.createdAt,
      })),
    });
  });

  server.get<{ Params: { id: string } }>('/topics/:id', async (req, reply) => {
    const topic = await prisma.bbsTopic.findUnique({
      where: { id: req.params.id },
      include: {
        author: { select: { displayName: true } },
        posts: { orderBy: { createdAt: 'asc' }, take: 200, include: { author: { select: { displayName: true } } } },
      },
    });
    if (!topic) return reply.status(404).send({ error: 'Topic not found' });
    return reply.send({
      id: topic.id, title: topic.title, author: topic.author.displayName, createdAt: topic.createdAt,
      posts: topic.posts.map((p) => ({ id: p.id, author: p.author.displayName, body: p.body, createdAt: p.createdAt })),
    });
  });

  server.post<{ Body: { title: string; body: string } }>('/topics', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user) return reply.status(401).send({ error: 'Verified account required to post' });
    if (limited(`post:${user.id}`, 10, 3600_000)) return reply.status(429).send({ error: 'Posting too fast — try again later' });
    const title = (req.body?.title ?? '').trim();
    const body = (req.body?.body ?? '').trim();
    if (!title || title.length > TITLE_MAX) return reply.status(400).send({ error: `Title required (max ${TITLE_MAX} chars)` });
    if (!body || body.length > POST_MAX) return reply.status(400).send({ error: `Body required (max ${POST_MAX} chars)` });
    const topic = await prisma.bbsTopic.create({
      data: { authorId: user.id, title, posts: { create: { authorId: user.id, body } } },
    });
    return reply.send({ ok: true, id: topic.id });
  });

  server.post<{ Params: { id: string }; Body: { body: string } }>('/topics/:id/posts', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user) return reply.status(401).send({ error: 'Verified account required to post' });
    if (limited(`post:${user.id}`, 10, 3600_000)) return reply.status(429).send({ error: 'Posting too fast — try again later' });
    const body = (req.body?.body ?? '').trim();
    if (!body || body.length > POST_MAX) return reply.status(400).send({ error: `Body required (max ${POST_MAX} chars)` });
    const topic = await prisma.bbsTopic.findUnique({ where: { id: req.params.id } });
    if (!topic) return reply.status(404).send({ error: 'Topic not found' });
    await prisma.bbsPost.create({ data: { topicId: topic.id, authorId: user.id, body } });
    await prisma.bbsTopic.update({ where: { id: topic.id }, data: { updatedAt: new Date() } });
    return reply.send({ ok: true });
  });

  // ── Private mail ────────────────────────────────────────────────────────────
  server.get('/mail', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user) return reply.status(401).send({ error: 'Unauthorized' });
    const [inbox, sent, unread] = await Promise.all([
      prisma.bbsMail.findMany({ where: { toId: user.id }, orderBy: { createdAt: 'desc' }, take: 50, include: { from: { select: { displayName: true } } } }),
      prisma.bbsMail.findMany({ where: { fromId: user.id }, orderBy: { createdAt: 'desc' }, take: 50, include: { to: { select: { displayName: true } } } }),
      prisma.bbsMail.count({ where: { toId: user.id, readAt: null } }),
    ]);
    return reply.send({
      unreadCount: unread,
      inbox: inbox.map((m) => ({ id: m.id, from: m.from.displayName, body: m.body, createdAt: m.createdAt, read: !!m.readAt })),
      sent: sent.map((m) => ({ id: m.id, to: m.to.displayName, body: m.body, createdAt: m.createdAt })),
    });
  });

  server.post<{ Body: { to: string; body: string } }>('/mail', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user) return reply.status(401).send({ error: 'Unauthorized' });
    if (limited(`mail:${user.id}`, 20, 3600_000)) return reply.status(429).send({ error: 'Sending too fast — try again later' });
    const to = (req.body?.to ?? '').trim();
    const body = (req.body?.body ?? '').trim();
    if (!to) return reply.status(400).send({ error: 'Recipient handle required' });
    if (!body || body.length > MAIL_MAX) return reply.status(400).send({ error: `Message required (max ${MAIL_MAX} chars)` });
    const recipient = await prisma.user.findUnique({ where: { nameKey: to.toLowerCase() } });
    if (!recipient || !recipient.isVerified) return reply.status(404).send({ error: 'No user with that handle' });
    if (recipient.id === user.id) return reply.status(400).send({ error: 'Talking to yourself is free — no mail needed' });
    await prisma.bbsMail.create({ data: { fromId: user.id, toId: recipient.id, body } });
    return reply.send({ ok: true });
  });

  server.post<{ Params: { id: string } }>('/mail/:id/read', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user) return reply.status(401).send({ error: 'Unauthorized' });
    await prisma.bbsMail.updateMany({ where: { id: req.params.id, toId: user.id, readAt: null }, data: { readAt: new Date() } });
    return reply.send({ ok: true });
  });

  // ── Chat lounge ─────────────────────────────────────────────────────────────
  server.get<{ Querystring: { since?: string } }>('/chat', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user || !user.displayName) return reply.status(401).send({ error: 'Verified account required' });
    const handle = user.displayName;
    const now = Date.now();
    // kicked? deliver the boot exactly once — rejoining is allowed
    if (chatKicks.has(handle)) { chatKicks.delete(handle); chatPresence.delete(handle); return reply.send({ kicked: true }); }
    chatPresence.set(handle, now);
    for (const [h, t] of chatPresence) if (now - t > PRESENCE_MS) chatPresence.delete(h);
    const ch = await chatChannel();
    const since = req.query?.since ? new Date(req.query.since) : new Date(now - 30 * 60_000);
    const messages = await prisma.chatMessage.findMany({
      where: { channel: 'main', createdAt: { gt: since } },
      orderBy: { createdAt: 'asc' }, take: 100,
    });
    const handles = [...chatPresence.keys()];
    const users = await prisma.user.findMany({ where: { displayName: { in: handles } }, select: { displayName: true, chatRole: true } });
    const online = handles.map((h) => {
      const u = users.find((x) => x.displayName === h);
      const admin = (process.env.ADMIN_HANDLE ?? 'orb').toLowerCase() === h.toLowerCase();
      return { handle: h, role: admin ? 'op' : (u?.chatRole ?? null) };
    });
    return reply.send({
      topic: ch.topic, muted: ch.muted,
      role: await roleOf(user),
      online,
      messages: messages.map((m) => ({ id: m.id, handle: m.handle, kind: m.kind, body: m.body, at: m.createdAt })),
    });
  });

  server.post<{ Body: { body: string } }>('/chat', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user || !user.displayName) return reply.status(401).send({ error: 'Verified account required' });
    const handle = user.displayName;
    if (limited(`chat:${user.id}`, 12, 10_000)) return reply.status(429).send({ error: 'Flood protection engaged.' });
    let body = (req.body?.body ?? '').trim().slice(0, CHAT_MSG_MAX);
    if (!body) return reply.status(400).send({ error: 'Empty line' });
    const role = await roleOf(user);
    const ch = await chatChannel();

    if (body.startsWith('/')) {
      const [cmd, ...rest] = body.split(' ');
      const arg = rest.join(' ').trim();
      const needOp = () => reply.status(403).send({ error: 'Requires @op status.' });
      switch (cmd.toLowerCase()) {
        case '/me':
          if (!arg) return reply.status(400).send({ error: 'usage: /me <action>' });
          if (ch.muted && !role) return reply.status(403).send({ error: 'Channel is +m. Only @ops and +voiced may speak.' });
          await prisma.chatMessage.create({ data: { channel: 'main', handle, kind: 'me', body: arg } });
          break;
        case '/slap': {
          if (ch.muted && !role) return reply.status(403).send({ error: 'Channel is +m.' });
          const target = arg || BOT_NAME;
          await prisma.chatMessage.create({ data: { channel: 'main', handle, kind: 'me', body: `slaps ${target} around a bit with a large shielded trout` } });
          if (target.toLowerCase() === BOT_NAME.toLowerCase()) await botSay(`*flops helplessly* ok that one is fair, ${handle}`);
          break;
        }
        case '/topic':
          if (role !== 'op') return needOp();
          if (!arg) return reply.status(400).send({ error: 'usage: /topic <text>' });
          await prisma.chatChannel.update({ where: { id: 'main' }, data: { topic: arg.slice(0, 120) } });
          await sysMsg(`${handle} changed the topic to: ${arg.slice(0, 120)}`);
          break;
        case '/op': case '/deop': case '/voice': case '/devoice': {
          if (role !== 'op') return needOp();
          if (!arg) return reply.status(400).send({ error: `usage: ${cmd} <handle>` });
          const target = await prisma.user.findUnique({ where: { nameKey: arg.toLowerCase() } });
          if (!target?.displayName) return reply.status(404).send({ error: 'No such handle.' });
          if (isAdmin(target)) return reply.status(400).send({ error: 'The sysop outranks flags.' });
          const newRole = cmd === '/op' ? 'op' : cmd === '/voice' ? 'voice' : null;
          await prisma.user.update({ where: { id: target.id }, data: { chatRole: newRole } });
          await sysMsg(`${handle} sets mode ${cmd === '/op' ? '+o' : cmd === '/deop' ? '-o' : cmd === '/voice' ? '+v' : '-v'} ${target.displayName}`);
          break;
        }
        case '/mute':
          if (role !== 'op') return needOp();
          await prisma.chatChannel.update({ where: { id: 'main' }, data: { muted: true } });
          await sysMsg(`${handle} sets mode +m — the lounge falls quiet (ops and +v may speak)`);
          break;
        case '/unmute':
          if (role !== 'op') return needOp();
          await prisma.chatChannel.update({ where: { id: 'main' }, data: { muted: false } });
          await sysMsg(`${handle} sets mode -m — the lounge exhales`);
          break;
        case '/kick': {
          if (role !== 'op') return needOp();
          const target = await prisma.user.findUnique({ where: { nameKey: arg.toLowerCase() } });
          if (!target?.displayName) return reply.status(404).send({ error: 'No such handle.' });
          if (isAdmin(target)) return reply.status(400).send({ error: 'You cannot kick the sysop. The sysop kicks you.' });
          chatKicks.set(target.displayName, Date.now());
          await sysMsg(`${target.displayName} was kicked by ${handle} (door remains unlocked)`);
          break;
        }
        case '/help':
          return reply.send({ ok: true, notice: 'commands: /me /slap [who] /topic* /op* /deop* /voice* /devoice* /mute* /unmute* /kick* — * requires @  ·  bot: !8ball !seen !coin' });
        default:
          return reply.status(400).send({ error: `Unknown command ${cmd}. Try /help.` });
      }
      return reply.send({ ok: true });
    }

    if (ch.muted && !role) return reply.status(403).send({ error: 'Channel is +m. Only @ops and +voiced may speak.' });
    await prisma.chatMessage.create({ data: { channel: 'main', handle, kind: 'msg', body } });
    const botLine = botReplyFor(body, handle);
    if (botLine) await botSay(botLine);
    return reply.send({ ok: true });
  });

  // ── Sysop private line (DM) ────────────────────────────────────────────────
  server.post<{ Body: { handle: string } }>('/chat/dm', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user || !isAdmin(user)) return reply.status(403).send({ error: 'Sysop only' });
    const target = await prisma.user.findUnique({ where: { nameKey: (req.body?.handle ?? '').toLowerCase() } });
    if (!target) return reply.status(404).send({ error: 'No such handle' });
    let dm = await prisma.chatDM.findFirst({ where: { userId: target.id, status: { in: ['pending', 'accepted', 'forced', 'declined'] } }, orderBy: { createdAt: 'desc' } });
    if (!dm) {
      dm = await prisma.chatDM.create({ data: { userId: target.id } });
      await sysMsg('The sysop requests a private line.', `dm:${dm.id}`);
    }
    return reply.send({ ok: true, id: dm.id, status: dm.status });
  });

  server.get<{ Querystring: { since?: string } }>('/chat/dm', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user) return reply.status(401).send({ error: 'Unauthorized' });
    const admin = isAdmin(user);
    const dm = await prisma.chatDM.findFirst({
      where: admin ? { status: { in: ['pending', 'accepted', 'forced', 'declined'] } } : { userId: user.id, status: { in: ['pending', 'accepted', 'forced'] } },
      orderBy: { updatedAt: 'desc' },
    });
    if (!dm) return reply.send({ dm: null });
    const peer = admin
      ? (await prisma.user.findUnique({ where: { id: dm.userId } }))?.displayName ?? '?'
      : (process.env.ADMIN_HANDLE ?? 'orb');
    const since = req.query?.since ? new Date(req.query.since) : new Date(0);
    const messages = ['accepted', 'forced'].includes(dm.status)
      ? await prisma.chatMessage.findMany({ where: { channel: `dm:${dm.id}`, createdAt: { gt: since } }, orderBy: { createdAt: 'asc' }, take: 100 })
      : [];
    return reply.send({ dm: { id: dm.id, status: dm.status, peer, iAmAdmin: admin, messages: messages.map((m) => ({ id: m.id, handle: m.handle, kind: m.kind, body: m.body, at: m.createdAt })) } });
  });

  server.post<{ Body: { id: string; accept: boolean } }>('/chat/dm/respond', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user) return reply.status(401).send({ error: 'Unauthorized' });
    const dm = await prisma.chatDM.findUnique({ where: { id: req.body?.id ?? '' } });
    if (!dm || dm.userId !== user.id || dm.status !== 'pending') return reply.status(404).send({ error: 'No pending request' });
    await prisma.chatDM.update({ where: { id: dm.id }, data: { status: req.body.accept ? 'accepted' : 'declined' } });
    await sysMsg(req.body.accept ? `${user.displayName} accepted the line.` : `${user.displayName} declined the line.`, `dm:${dm.id}`);
    return reply.send({ ok: true });
  });

  server.post<{ Body: { id: string } }>('/chat/dm/force', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user || !isAdmin(user)) return reply.status(403).send({ error: 'Sysop only' });
    const dm = await prisma.chatDM.findUnique({ where: { id: req.body?.id ?? '' } });
    if (!dm || !['pending', 'declined'].includes(dm.status)) return reply.status(404).send({ error: 'Nothing to force' });
    await prisma.chatDM.update({ where: { id: dm.id }, data: { status: 'forced' } });
    await sysMsg('The sysop opened the line anyway. God powers.', `dm:${dm.id}`);
    return reply.send({ ok: true });
  });

  server.post<{ Body: { id: string; body: string } }>('/chat/dm/send', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user || !user.displayName) return reply.status(401).send({ error: 'Unauthorized' });
    const dm = await prisma.chatDM.findUnique({ where: { id: req.body?.id ?? '' } });
    if (!dm || !['accepted', 'forced'].includes(dm.status)) return reply.status(404).send({ error: 'Line not open' });
    if (dm.userId !== user.id && !isAdmin(user)) return reply.status(403).send({ error: 'Not your line' });
    const body = (req.body?.body ?? '').trim().slice(0, CHAT_MSG_MAX);
    if (!body) return reply.status(400).send({ error: 'Empty line' });
    await prisma.chatMessage.create({ data: { channel: `dm:${dm.id}`, handle: user.displayName, kind: 'msg', body } });
    await prisma.chatDM.update({ where: { id: dm.id }, data: { updatedAt: new Date() } });
    return reply.send({ ok: true });
  });

  server.post<{ Body: { id: string } }>('/chat/dm/close', async (req, reply) => {
    const user = await requireVerified(req);
    if (!user) return reply.status(401).send({ error: 'Unauthorized' });
    const dm = await prisma.chatDM.findUnique({ where: { id: req.body?.id ?? '' } });
    if (!dm || (dm.userId !== user.id && !isAdmin(user))) return reply.status(404).send({ error: 'No line' });
    await prisma.chatDM.update({ where: { id: dm.id }, data: { status: 'closed' } });
    return reply.send({ ok: true });
  });

  // ── Sysop: account freezes ──────────────────────────────────────────────────
  server.post<{ Body: { handle: string; mode: 'bbs' | 'all' | null } }>('/admin/freeze', async (req, reply) => {
    const user = await getUser(req); // note: raw getUser — the admin must work even if bbs-gated helpers change
    if (!user || !user.isVerified || !isAdmin(user)) return reply.status(403).send({ error: 'Sysop only' });
    const target = await prisma.user.findUnique({ where: { nameKey: (req.body?.handle ?? '').toLowerCase() } });
    if (!target) return reply.status(404).send({ error: 'No such handle' });
    if (isAdmin(target)) return reply.status(400).send({ error: 'You cannot freeze yourself. Physics.' });
    const mode = req.body?.mode === 'bbs' || req.body?.mode === 'all' ? req.body.mode : null;
    await prisma.user.update({ where: { id: target.id }, data: { frozen: mode } });
    server.log.info({ sysop: user.displayName, target: target.displayName, mode }, 'sysop freeze change');
    return reply.send({ ok: true, frozen: mode });
  });
}
