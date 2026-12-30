import type { TeamLive } from '@/lib/livefeed';

const SHOT_W_SOT = 1;
const SHOT_W_OFF = 0.35;
const CORNER_W = 0.25;
const PRIOR = 2;
const POSS_W = 0.15;
const FULL_MINUTE = 60;
const FULL_EVIDENCE = 6;

// Empirical shot-to-xG approximations (free ESPN feed has shots/SoT but no xG feed).
// Calibrated so an average ~26-shot match (~9 SoT, ~17 off) yields ~2.7 xG (tempo ≈ 1.0x).
const XG_PER_SOT = 0.21;
const XG_PER_OFF = 0.048;
const PRIOR_TIME_SHARE = 0.50; // equivalent full-match weight of pre-match expectation
const TEMPO_MIN = 0.80;
const TEMPO_MAX = 1.22;

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const hasShots = (t: TeamLive): boolean => t.shots !== null || t.shotsOnTarget !== null;

function score(t: TeamLive): number {
  const sot = t.shotsOnTarget ?? 0;
  const off = Math.max((t.shots ?? sot) - sot, 0);
  return SHOT_W_SOT * sot + SHOT_W_OFF * off + CORNER_W * (t.corners ?? 0);
}

export type LiveDataQuality = 'full' | 'partial' | 'none';

export interface LiveTempo {
  multiplier: number;       // scales remaining total expected goals [0.80..1.22]
  sotTotal: number;
  shotsTotal: number;
  liveXgSoFar: number;
  expectedXgSoFar: number;
  weight: number;           // 0..1 confidence based on elapsed time
  dataQuality: LiveDataQuality;
}

export function liveDataQualityOf(stats: { home: TeamLive; away: TeamLive } | undefined | null): LiveDataQuality {
  if (!stats) return 'none';
  const hShots = hasShots(stats.home);
  const aShots = hasShots(stats.away);
  const hCorners = stats.home.corners !== null;
  const aCorners = stats.away.corners !== null;
  const hSot = stats.home.shotsOnTarget !== null;
  const aSot = stats.away.shotsOnTarget !== null;
  if (hShots && aShots && hSot && aSot && hCorners && aCorners) return 'full';
  if (hShots && aShots) return 'partial';
  return 'none';
}

// Estimates how hot or cold the total match tempo is compared with the pre-match goal expectation.
export function matchTempo(
  home: TeamLive,
  away: TeamLive,
  minute: number,
  preMatchGoals: number,
): LiveTempo | null {
  if (!hasShots(home) || !hasShots(away)) return null;
  if (!Number.isFinite(preMatchGoals) || preMatchGoals <= 0.2) return null;

  const hSot = home.shotsOnTarget ?? 0;
  const aSot = away.shotsOnTarget ?? 0;
  const hTotal = Math.max(home.shots ?? hSot, hSot);
  const aTotal = Math.max(away.shots ?? aSot, aSot);
  const sotTotal = hSot + aSot;
  const shotsTotal = hTotal + aTotal;
  const offTotal = Math.max(shotsTotal - sotTotal, 0);

  // Use fraction of normal match elapsed (clamped safely so minute 1-5 noise doesn't swing wildly).
  const m = clamp(Number.isFinite(minute) ? minute : 0, 1, 95);
  const timeShare = clamp(m <= 45 ? (0.45 * m) / 45 : 0.45 + (0.55 * Math.min(m - 45, 50)) / 50, 0.04, 1);

  const liveXgSoFar = sotTotal * XG_PER_SOT + offTotal * XG_PER_OFF;
  const expectedXgSoFar = preMatchGoals * timeShare;

  // Bayesian shrinkage + elapsed-time confidence weight so early-minute bursts stay stable.
  const priorXg = preMatchGoals * PRIOR_TIME_SHARE;
  const rawMult = (liveXgSoFar + priorXg) / (expectedXgSoFar + priorXg);
  const weight = Math.round(clamp(timeShare / 0.75, 0.1, 1) * 100) / 100;
  const weightedMult = 1 + (rawMult - 1) * weight;
  const multiplier = Math.round(clamp(weightedMult, TEMPO_MIN, TEMPO_MAX) * 1000) / 1000;

  return {
    multiplier,
    sotTotal,
    shotsTotal,
    liveXgSoFar: Math.round(liveXgSoFar * 100) / 100,
    expectedXgSoFar: Math.round(expectedXgSoFar * 100) / 100,
    weight,
    dataQuality: liveDataQualityOf({ home, away }),
  };
}

export function pressure(home: TeamLive, away: TeamLive, minute: number): { tilt: number; weight: number; shareHome: number } | null {
  if (!hasShots(home) || !hasShots(away)) return null;
  const sH = score(home);
  const sA = score(away);
  const shareHome = (sH + PRIOR) / (sH + sA + 2 * PRIOR);
  const tShots = 2 * (shareHome - 0.5);
  const tPoss = home.possession !== null && away.possession !== null ? (home.possession - away.possession) / 100 : 0;
  const tilt = clamp((1 - POSS_W) * tShots + POSS_W * tPoss, -1, 1);
  const min = Number.isFinite(minute) ? minute : 0;
  const weight = Math.min(1, Math.max(min, 0) / FULL_MINUTE) * Math.min(1, (sH + sA) / FULL_EVIDENCE);
  return { tilt, weight, shareHome };
}
