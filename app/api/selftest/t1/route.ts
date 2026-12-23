import { requireInternalAccess } from '@/lib/internalGuard';
import { allCompetitions, getCompetition } from '@/lib/registry';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const denied = await requireInternalAccess(req);
  if (denied) return denied;
  const premierLeagueTier = getCompetition('epl')?.tier;
  const worldCupCap = getCompetition('worldcup')?.confidenceCap;
  const uclCap = getCompetition('ucl')?.confidenceCap;
  const count = allCompetitions().length;
  const ok =
    premierLeagueTier === 'A' &&
    worldCupCap === 'medium' &&
    uclCap === 'low' &&
    count === 38;
  return Response.json({ premierLeagueTier, worldCupCap, uclCap, count, ok });
}
