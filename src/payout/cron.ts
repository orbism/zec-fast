import cron from 'node-cron';
import { createHash } from 'crypto';
import { prisma } from '../lib/prisma';
import { currentWeekId } from '../lib/week';
import { walletConfigured, backendZaddr, zSendMany } from '../wallet/rpc';

// Weekly close-out for the RPG tournament (RpgEntry — keyed to verified Users).
// Writes ranks, commits the leaderboard hash, and (live mode) broadcasts the
// commitment memo from the system wallet. Prize payouts are computed and
// logged, but NOT sent until PAYOUT_SPLIT is explicitly configured — money
// leaves the wallet only on deliberate operator opt-in.

const COMMITMENT_DUST_ZEC = 0.0001;

function payoutSplit(): number[] | null {
  const raw = process.env.PAYOUT_SPLIT; // e.g. "50,30,20" — % of prize pool by rank
  if (!raw) return null;
  const parts = raw.split(',').map((s) => parseFloat(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
  if (!parts.length || parts.reduce((a, b) => a + b, 0) > 100) return null;
  return parts;
}

async function closeWeek(weekId: string) {
  console.log('[payout] closing week', weekId);

  const entries = await prisma.rpgEntry.findMany({
    where: { weekId, status: 'paid' },
    orderBy: { score: 'desc' },
    take: 10,
    include: { user: { select: { displayName: true, address: true } } },
  });
  if (entries.length === 0) {
    console.log('[payout] no paid entries for week', weekId);
    return;
  }

  const leaderboard = entries.map((e, i) => ({ rank: i + 1, username: e.user.displayName, score: e.score, weekId }));
  const leaderboardHash = createHash('sha256').update(JSON.stringify(leaderboard) + weekId).digest('hex');

  const commitment = await prisma.weeklyCommitment.upsert({
    where: { weekId },
    create: { weekId, leaderboardHash },
    update: { leaderboardHash },
  });

  for (let i = 0; i < entries.length; i++) {
    await prisma.rpgEntry.update({ where: { id: entries[i].id }, data: { rank: i + 1 } });
  }

  if (process.env.GAMBLING_MODE !== 'live') {
    console.log('[payout] TEST MODE — commitment hash:', leaderboardHash, '· entries:', entries.length);
    return;
  }

  // Live: broadcast the leaderboard hash as an on-chain memo (dust to self).
  if (walletConfigured()) {
    try {
      const txid = await zSendMany(backendZaddr(), [
        { address: backendZaddr(), amount: COMMITMENT_DUST_ZEC, memo: `ZEC-OS-RPG-COMMIT:${weekId}:${leaderboardHash}` },
      ]);
      await prisma.weeklyCommitment.update({ where: { id: commitment.id }, data: { txid } });
      console.log('[payout] commitment broadcast:', txid);
    } catch (err) {
      console.error('[payout] commitment broadcast failed:', err);
    }
  } else {
    console.warn('[payout] wallet not configured — commitment not broadcast');
  }

  // Prize distribution — verified payout target is each winner's verified address.
  const split = payoutSplit();
  const poolZat = entries.reduce((sum, e) => sum + e.valueZat, 0);
  if (!split) {
    console.log('[payout] PAYOUT_SPLIT not set — pool of', poolZat, 'zat computed, no payouts sent. Set PAYOUT_SPLIT (e.g. "50,30,20") to enable.');
    return;
  }
  for (let i = 0; i < Math.min(split.length, entries.length); i++) {
    const zat = Math.floor((poolZat * split[i]) / 100);
    const winner = entries[i];
    try {
      const txid = await zSendMany(backendZaddr(), [
        { address: winner.user.address, amount: zat / 100_000_000, memo: `ZEC-OS RPG ${weekId} — rank #${i + 1} prize. GG, ${winner.user.displayName ?? 'player'}!` },
      ]);
      await prisma.rpgEntry.update({ where: { id: winner.id }, data: { payoutZat: BigInt(zat), payoutTxid: txid } });
      console.log(`[payout] rank ${i + 1} → ${winner.user.displayName}: ${zat} zat (${txid})`);
    } catch (err) {
      console.error(`[payout] rank ${i + 1} payout FAILED (${winner.user.displayName}):`, err);
    }
  }
}

export function startPayoutCron() {
  // Run at midnight Sunday (end of week)
  cron.schedule('0 0 * * 0', async () => {
    const lastWeek = currentWeekId(); // close the week that just ended
    await closeWeek(lastWeek);
  });

  console.log('[payout] cron scheduled — runs Sundays at midnight');
}
