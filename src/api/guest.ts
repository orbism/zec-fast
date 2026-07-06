import { FastifyInstance, FastifyRequest } from 'fastify';
import { getUser } from './user';

// Lightweight presence for GUEST instances (no account, no session). Each guest
// browser holds a persistent random id and heartbeats here; we track it in
// memory with its IP so the sysop can see, message, or boot it. Ephemeral by
// design — cleared on restart; single-instance (in-memory).

const ACTIVE_MS = 2 * 60 * 1000;   // seen within → "online"
const RECENT_MS = 15 * 60 * 1000;  // listed at all if seen within
const PRUNE_MS = 60 * 60 * 1000;   // drop from memory after this

interface Guest { id: string; ip: string; name: string | null; firstSeen: number; lastSeen: number; }
const guests = new Map<string, Guest>();
const guestMsgs = new Map<string, string[]>();   // sysop → guest, delivered on next ping
const booted = new Set<string>();                // guestIds told to leave
const bannedIps = new Set<string>();             // IPs blocked from guesting

function isAdmin(user: { displayName: string | null } | null): boolean {
  const h = (process.env.ADMIN_HANDLE ?? 'orb').trim().toLowerCase();
  return !!user && h !== '' && (user.displayName ?? '').toLowerCase() === h;
}
async function requireAdmin(req: FastifyRequest) {
  const u = await getUser(req);
  return u && u.isVerified && isAdmin(u) ? u : null;
}
function clientIp(req: FastifyRequest): string {
  // The Next.js proxy forwards the real client IP; fall back to the socket IP.
  const fwd = req.headers['x-guest-ip'];
  return (Array.isArray(fwd) ? fwd[0] : fwd)?.trim() || req.ip || 'unknown';
}
function prune() {
  const cutoff = Date.now() - PRUNE_MS;
  for (const [id, g] of guests) if (g.lastSeen < cutoff) { guests.delete(id); guestMsgs.delete(id); booted.delete(id); }
}

export async function guestRoutes(server: FastifyInstance) {
  // Guest heartbeat (public). Registers/refreshes presence, returns any pending
  // sysop message, and — if this guest/IP was booted/banned — tells it to leave.
  server.post<{ Body: { guestId?: string; name?: string } }>('/ping', async (req, reply) => {
    const guestId = (req.body?.guestId ?? '').trim().slice(0, 64);
    if (!guestId) return reply.status(400).send({ error: 'guestId required' });
    const ip = clientIp(req);
    if (bannedIps.has(ip) || booted.has(guestId)) {
      return reply.send({ ok: true, booted: true, reason: 'Removed by the sysop.' });
    }
    const now = Date.now();
    const g = guests.get(guestId);
    if (g) { g.lastSeen = now; g.ip = ip; if (req.body?.name) g.name = req.body.name.slice(0, 40); }
    else guests.set(guestId, { id: guestId, ip, name: req.body?.name?.slice(0, 40) ?? null, firstSeen: now, lastSeen: now });
    const msgs = guestMsgs.get(guestId) ?? [];
    if (msgs.length) guestMsgs.delete(guestId);
    return reply.send({ ok: true, booted: false, messages: msgs });
  });

  // ── Sysop ────────────────────────────────────────────────────────────────
  server.get('/admin/list', async (req, reply) => {
    if (!(await requireAdmin(req))) return reply.status(403).send({ error: 'Sysop only' });
    prune();
    const now = Date.now();
    const list = [...guests.values()]
      .filter((g) => now - g.lastSeen < RECENT_MS)
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .map((g) => ({
        guestId: g.id, ip: g.ip, name: g.name,
        online: now - g.lastSeen < ACTIVE_MS,
        firstSeen: g.firstSeen, lastSeen: g.lastSeen,
        queued: (guestMsgs.get(g.id) ?? []).length,
      }));
    return reply.send({ guests: list, bannedIps: [...bannedIps] });
  });

  server.post<{ Body: { guestId: string; body: string } }>('/admin/message', async (req, reply) => {
    if (!(await requireAdmin(req))) return reply.status(403).send({ error: 'Sysop only' });
    const { guestId, body } = req.body ?? {};
    if (!guestId || !body?.trim()) return reply.status(400).send({ error: 'guestId + body required' });
    const q = guestMsgs.get(guestId) ?? [];
    q.push(body.trim().slice(0, 500));
    guestMsgs.set(guestId, q);
    return reply.send({ ok: true });
  });

  server.post<{ Body: { guestId: string; banIp?: boolean } }>('/admin/boot', async (req, reply) => {
    if (!(await requireAdmin(req))) return reply.status(403).send({ error: 'Sysop only' });
    const { guestId, banIp } = req.body ?? {};
    if (!guestId) return reply.status(400).send({ error: 'guestId required' });
    booted.add(guestId);
    if (banIp) { const g = guests.get(guestId); if (g?.ip && g.ip !== 'unknown') bannedIps.add(g.ip); }
    return reply.send({ ok: true, bannedIp: banIp ? guests.get(guestId)?.ip ?? null : null });
  });

  server.post<{ Body: { ip: string } }>('/admin/unban', async (req, reply) => {
    if (!(await requireAdmin(req))) return reply.status(403).send({ error: 'Sysop only' });
    if (req.body?.ip) bannedIps.delete(req.body.ip);
    return reply.send({ ok: true });
  });
}
