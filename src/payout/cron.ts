import cron from 'node-cron';
import { PrismaClient } from '@prisma/client';
import { createHash } from 'crypto';

const prisma = new PrismaClient();

function currentWeekId(): string {
  const now = new Date();
  const jan1 = new Date(now.getFullYear(), 0, 1);
  const week = Math.ceil(((now.getTime() - jan1.getTime()) / 86400000 + jan1.getDay() + 1) / 7);
  return `${now.getFullYear()}-W${String(week).padStart(2, '0')}`;
}

async function closeWeek(weekId: string) {
  console.log('[payout] closing week', weekId);

  const entries = await prisma.weeklyEntry.findMany({
    where: { weekId, entryFeePaid: true },
    orderBy: { score: 'desc' },
    take: 10,
    include: { character: { select: { username: true, level: true, payoutAddress: true } } },
  });

  if (entries.length === 0) {
    console.log('[payout] no entries for week', weekId);
    return;
  }

  // Build leaderboard JSON for on-chain commitment
  const leaderboard = entries.map((e, i) => ({
    rank: i + 1,
    username: e.character.username,
    score: e.score,
    weekId,
  }));

  const leaderboardHash = createHash('sha256')
    .update(JSON.stringify(leaderboard) + weekId)
    .digest('hex');

  // Persist commitment (txid filled in after broadcast)
  const commitment = await prisma.weeklyCommitment.upsert({
    where: { weekId },
    create: { weekId, leaderboardHash },
    update: { leaderboardHash },
  });

  // Write leaderboard rows
  for (let i = 0; i < entries.length; i++) {
    await prisma.leaderboard.upsert({
      where: { weekId_characterId: { weekId, characterId: entries[i].characterId } },
      create: { weekId, characterId: entries[i].characterId, rank: i + 1, score: entries[i].score },
      update: { rank: i + 1, score: entries[i].score },
    });
  }

  if (process.env.GAMBLING_MODE === 'test') {
    console.log('[payout] TEST MODE — simulated commitment hash:', leaderboardHash);
    console.log('[payout] TEST MODE — would pay out to top', entries.length, 'players');
    return;
  }

  // live mode
  // TODO: use Zingolib wrapper to:
  //   1. Send commitment tx with memo = leaderboardHash from GAME_SERVER_ADDRESS
  //   2. Distribute prize pool to top players' payoutAddress
  //   3. Update WeeklyCommitment.txid and Leaderboard.payout
  console.log('[payout] LIVE — Zingolib integration pending, hash:', leaderboardHash, 'commitment id:', commitment.id);
}

export function startPayoutCron() {
  // Run at midnight Sunday (end of week)
  cron.schedule('0 0 * * 0', async () => {
    const lastWeek = currentWeekId(); // close the week that just ended
    await closeWeek(lastWeek);
  });

  console.log('[payout] cron scheduled — runs Sundays at midnight');
}
