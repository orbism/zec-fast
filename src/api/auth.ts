import { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { prisma } from '../lib/prisma';
import { getLightdInfo, getLatestBlock, getAddressUtxos } from '../zaino/client';

const ZEC_ADDR_RE = /^(t1|t3|u1|zs1)[a-zA-Z0-9]{30,}/;
function isValidZecAddress(a: string) { return ZEC_ADDR_RE.test(a.trim()); }
function generateNonce() { return crypto.randomBytes(16).toString('hex'); }
function uniqueValueZat() { return 10000 + Math.floor(Math.random() * 90000); }
function sessionExpiry() {
  const h = parseInt(process.env.SESSION_EXPIRY_HOURS || '72');
  return new Date(Date.now() + h * 3600 * 1000);
}

export async function authRoutes(server: FastifyInstance) {
  server.post<{ Body: { address: string; displayName?: string } }>('/address', async (req, reply) => {
    const { address, displayName } = req.body ?? {};
    if (!address || !isValidZecAddress(address))
      return reply.status(400).send({ error: 'Invalid Zcash address' });

    const user = await prisma.user.upsert({
      where: { address: address.trim() },
      create: { address: address.trim(), displayName: displayName?.trim() || null },
      update: displayName?.trim() ? { displayName: displayName.trim() } : {},
    });
    const session = await prisma.userSession.create({
      data: { userId: user.id, expiresAt: sessionExpiry() },
    });
    return reply.send({ ok: true, sessionId: session.token, address: user.address, displayName: user.displayName, verified: user.isVerified });
  });

  server.post<{ Body: { address: string } }>('/challenge', async (req, reply) => {
    const { address } = req.body ?? {};
    if (!address || !isValidZecAddress(address))
      return reply.status(400).send({ error: 'Invalid Zcash address' });

    const toAddress = process.env.BACKEND_TADDR;
    if (!toAddress) return reply.status(503).send({ error: 'Payment receiving address not configured' });

    const user = await prisma.user.upsert({
      where: { address: address.trim() },
      create: { address: address.trim() },
      update: {},
    });

    const nonce    = generateNonce();
    const valueZat = uniqueValueZat();
    const valueZEC = (valueZat / 100_000_000).toFixed(8);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    const zip321   = `zcash:${toAddress}?amount=${valueZEC}&memo=zec-os-auth-${nonce.slice(0, 8)}`;

    await prisma.authChallenge.create({ data: { nonce, userId: user.id, valueZat, toAddress, zip321, expiresAt } });
    return reply.send({ nonce, valueZat, valueZEC, toAddress, zip321, expiresAt: expiresAt.getTime() });
  });

  server.get<{ Params: { nonce: string } }>('/verify/:nonce', async (req, reply) => {
    const challenge = await prisma.authChallenge.findUnique({
      where: { nonce: req.params.nonce },
      include: { user: true },
    });
    if (!challenge) return reply.status(404).send({ error: 'Challenge not found' });
    if (new Date() > challenge.expiresAt) return reply.status(410).send({ error: 'Challenge expired' });

    if (challenge.verified && challenge.sessionId)
      return reply.send({ ok: true, verified: true, sessionId: challenge.sessionId, address: challenge.user.address });

    try {
      const utxos = await getAddressUtxos([challenge.toAddress]);
      const match = utxos.find(u => u.valueZat === challenge.valueZat);
      if (match) {
        const session = await prisma.userSession.create({ data: { userId: challenge.userId, expiresAt: sessionExpiry() } });
        await prisma.authChallenge.update({ where: { id: challenge.id }, data: { verified: true, sessionId: session.token } });
        await prisma.user.update({ where: { id: challenge.userId }, data: { isVerified: true } });
        return reply.send({ ok: true, verified: true, sessionId: session.token, address: challenge.user.address });
      }
    } catch (e) {
      server.log.warn({ err: e }, 'Zaino UTXO query failed');
    }
    return reply.send({ ok: true, verified: false, pending: true });
  });

  server.get('/zaino-status', async (_req, reply) => {
    try {
      const [info, block] = await Promise.all([getLightdInfo(), getLatestBlock()]);
      return reply.send({ ok: true, chain: info.chainName, blockHeight: block.height });
    } catch (e: any) {
      return reply.status(503).send({ ok: false, error: e?.message ?? 'Zaino unreachable' });
    }
  });
}
