import type { FastifyInstance } from 'fastify';
import { PrismaClient } from '@prisma/client';
import type { ScoreSubmitRequest } from '@zec-os/shared';

const prisma = new PrismaClient();

function currentWeekId(): string {
  const now = new Date();
  const jan1 = new Date(now.getFullYear(), 0, 1);
  const week = Math.ceil(((now.getTime() - jan1.getTime()) / 86400000 + jan1.getDay() + 1) / 7);
  return `${now.getFullYear()}-W${String(week).padStart(2, '0')}`;
}

export async function leaderboardRoutes(server: FastifyInstance) {
  // Submit score for current week
  server.post<{ Body: ScoreSubmitRequest }>('/score', async (req, reply) => {
    const { sessionToken, score, weekId } = req.body;

    const session = await prisma.session.findUnique({ where: { token: sessionToken } });
    if (!session || session.expiresAt < new Date()) return reply.status(401).send({ error: 'unauthorized' });

    const wid = weekId || currentWeekId();

    // Check weekly entry fee paid (only required in live mode)
    if (process.env.GAMBLING_MODE === 'live') {
      const entry = await prisma.weeklyEntry.findUnique({
        where: { characterId_weekId: { characterId: session.characterId, weekId: wid } },
      });
      if (!entry?.entryFeePaid) return reply.status(403).send({ error: 'weekly entry fee not paid' });
    }

    await prisma.weeklyEntry.upsert({
      where: { characterId_weekId: { characterId: session.characterId, weekId: wid } },
      create: { characterId: session.characterId, weekId: wid, score, entryFeePaid: process.env.GAMBLING_MODE !== 'live' },
      update: { score: { set: score } }, // only update if higher (handled below)
    });

    // Only keep personal best
    const existing = await prisma.weeklyEntry.findUnique({
      where: { characterId_weekId: { characterId: session.characterId, weekId: wid } },
    });
    if (existing && score > existing.score) {
      await prisma.weeklyEntry.update({
        where: { id: existing.id },
        data: { score },
      });
    }

    return { ok: true, weekId: wid };
  });

  // Get current week leaderboard
  server.get<{ Querystring: { weekId?: string } }>('/current', async (req) => {
    const weekId = req.query.weekId || currentWeekId();
    const entries = await prisma.weeklyEntry.findMany({
      where: { weekId },
      orderBy: { score: 'desc' },
      take: 50,
      include: { character: { select: { username: true, level: true } } },
    });

    const commitment = await prisma.weeklyCommitment.findUnique({ where: { weekId } });

    return {
      weekId,
      entries: entries.map((e, i) => ({
        rank: i + 1,
        username: e.character.username,
        level: e.character.level,
        score: e.score,
      })),
      commitmentTxid: commitment?.txid ?? null,
    };
  });
}
