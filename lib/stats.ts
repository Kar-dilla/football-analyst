import type { Pick } from '@/lib/types';

type Rate = { n: number; rate: number };
export interface PnlGroup {
  n: number;
  won: number;
  lost: number;
  rate: number;
  priced: number;
  staked: number;
  units: number;
  roiPct: number;
}
export interface PnlPoint {
  date: string;
  cumUnits: number;
  delta: number;
  label: string;
}

const LABELS = ['50\u201360%', '60\u201370%', '70\u201380%', '80\u201390%', '90\u2013100%'];

export interface Stats {
  settled: number;
  won: number;
  lost: number;
  voided: number;
  streak: { type: 'W' | 'L' | null; count: number };
  early: boolean;
  hitRateByMarket: Record<string, Rate>;
  hitRateByTier: Record<string, Rate>;
  pnlByMarket: Record<string, PnlGroup>;
  pnlByLeague: Record<string, PnlGroup>;
  brier: number | null;
  buckets: { label: string; n: number; predicted: number; actual: number }[];
  gapFill: { with: Rate; without: Rate };
  avgPredicted: number | null;
  avgBase: number | null;
  brierBase: number | null;
  last20: Rate;
  roi: {
    n: number;
    totalStaked: number;
    units: number;
    pct: number;
    avgOdds: number;
    avgFairOdds: number;
    avgEdgePct: number | null;
    breakEven: number | null;
    maxDrawdown: number;
    curve: PnlPoint[];
  };
  clv: {
    n: number;
    avgPct: number | null;
    beatRate: number | null;
    avgClosingOdds: number | null;
    ready: boolean;
  };
  byKind: { prematch: Rate; live: Rate };
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const rateOf = (list: Pick[]): Rate => ({
  n: list.length,
  rate: list.length ? list.filter((p) => p.result === 'won').length / list.length : 0,
});
const stamp = (p: Pick) => p.settledAt ?? p.analysis.createdAt;
export const stakeOf = (p: Pick): number =>
  typeof p.stake === 'number' && Number.isFinite(p.stake) && p.stake > 0 ? p.stake : 1;

export function pnlOfPick(p: Pick): number | null {
  if (p.result === 'void') return 0;
  if (p.result !== 'won' && p.result !== 'lost') return null;
  if (p.odds === undefined || !Number.isFinite(p.odds) || p.odds < 1.01) return null;
  const s = stakeOf(p);
  return p.result === 'won' ? s * (p.odds - 1) : -s;
}

export function clvOfPick(p: Pick): number | null {
  if (
    p.odds === undefined || !Number.isFinite(p.odds) || p.odds < 1.01 ||
    p.closingOdds === undefined || !Number.isFinite(p.closingOdds) || p.closingOdds < 1.01
  ) {
    return null;
  }
  return p.odds / p.closingOdds - 1;
}

export function computeStats(picks: Pick[]): Stats {
  const settled = picks.filter((p) => p.result === 'won' || p.result === 'lost');
  const won = settled.filter((p) => p.result === 'won').length;
  const lost = settled.filter((p) => p.result === 'lost').length;
  const voided = picks.filter((p) => p.result === 'void').length;
  const prob = (p: Pick) => p.analysis.probability;
  const base = (p: Pick) => p.analysis.base.probability;
  const hit = (p: Pick) => (p.result === 'won' ? 1 : 0);

  const group = (key: (p: Pick) => string): Record<string, Rate> => {
    const groups: Record<string, Pick[]> = {};
    for (const p of settled) {
      const k = key(p);
      (groups[k] = groups[k] || []).push(p);
    }
    const out: Record<string, Rate> = {};
    for (const k of Object.keys(groups)) out[k] = rateOf(groups[k]);
    return out;
  };

  const groupPnl = (key: (p: Pick) => string): Record<string, PnlGroup> => {
    const groups: Record<string, Pick[]> = {};
    for (const p of settled) {
      const k = key(p) || 'Other';
      (groups[k] = groups[k] || []).push(p);
    }
    const out: Record<string, PnlGroup> = {};
    for (const k of Object.keys(groups)) {
      const list = groups[k];
      const w = list.filter((x) => x.result === 'won').length;
      const l = list.filter((x) => x.result === 'lost').length;
      const priced = list.filter((x) => x.odds !== undefined && x.odds >= 1.01);
      const staked = priced.reduce((sum, x) => sum + stakeOf(x), 0);
      const units = priced.reduce((sum, x) => sum + (pnlOfPick(x) ?? 0), 0);
      out[k] = {
        n: list.length,
        won: w,
        lost: l,
        rate: list.length ? w / list.length : 0,
        priced: priced.length,
        staked,
        units,
        roiPct: staked > 0 ? units / staked : 0,
      };
    }
    return out;
  };

  const brier = settled.length ? mean(settled.map((p) => (prob(p) - hit(p)) ** 2)) : null;
  const brierBase = settled.length ? mean(settled.map((p) => (base(p) - hit(p)) ** 2)) : null;
  const buckets = LABELS.map((label, i) => {
    const inB = settled.filter(
      (p) => Math.min(4, Math.max(0, Math.floor(Math.round(prob(p) * 100) / 10) - 5)) === i,
    );
    return { label, n: inB.length, predicted: mean(inB.map(prob)), actual: rateOf(inB).rate };
  });

  // Sort chronological for equity curve, drawdown, and streak
  const chrono = [...settled].sort((a, b) => stamp(a).localeCompare(stamp(b)));
  let streakType: 'W' | 'L' | null = null;
  let streakCount = 0;
  for (let i = chrono.length - 1; i >= 0; i--) {
    const t: 'W' | 'L' = chrono[i].result === 'won' ? 'W' : 'L';
    if (streakType === null) {
      streakType = t;
      streakCount = 1;
    } else if (streakType === t) {
      streakCount++;
    } else {
      break;
    }
  }

  const priced = chrono.filter((p) => p.odds !== undefined && p.odds >= 1.01);
  const totalStaked = priced.reduce((sum, p) => sum + stakeOf(p), 0);
  let cum = 0;
  let peak = 0;
  let maxDrawdown = 0;
  const curve: PnlPoint[] = [];
  for (const p of priced) {
    const delta = pnlOfPick(p) ?? 0;
    cum += delta;
    if (cum > peak) peak = cum;
    const dd = peak - cum;
    if (dd > maxDrawdown) maxDrawdown = dd;
    curve.push({
      date: stamp(p),
      cumUnits: cum,
      delta,
      label: `${p.analysis.query.home} vs ${p.analysis.query.away}`,
    });
  }

  const avgOdds = mean(priced.map((p) => p.odds ?? 0));
  const avgFairOdds = mean(priced.map((p) => (p.fairOdds && p.fairOdds > 0 ? p.fairOdds : 1 / Math.max(0.01, prob(p)))));
  const edgeVals = priced
    .map((p) => {
      const f = p.fairOdds && p.fairOdds > 0 ? p.fairOdds : 1 / Math.max(0.01, prob(p));
      return f > 0 && p.odds ? p.odds / f - 1 : null;
    })
    .filter((v): v is number => v !== null);
  const recent = [...chrono].reverse().slice(0, 20);

  const clvPairs = picks
    .map((p) => ({ val: clvOfPick(p), close: p.closingOdds }))
    .filter((x): x is { val: number; close: number } => x.val !== null && typeof x.close === 'number');

  return {
    settled: settled.length,
    won,
    lost,
    voided,
    streak: { type: streakType, count: streakCount },
    early: settled.length < 100,
    hitRateByMarket: group((p) => p.analysis.base.market),
    hitRateByTier: group((p) => p.analysis.tier),
    pnlByMarket: groupPnl((p) => p.analysis.base.market),
    pnlByLeague: groupPnl((p) => p.analysis.query.competitionId ?? 'unknown'),
    brier,
    buckets,
    gapFill: {
      with: rateOf(settled.filter((p) => p.usedGapFill)),
      without: rateOf(settled.filter((p) => !p.usedGapFill)),
    },
    avgPredicted: settled.length ? mean(settled.map(prob)) : null,
    avgBase: settled.length ? mean(settled.map(base)) : null,
    brierBase,
    last20: rateOf(recent),
    roi: {
      n: priced.length,
      totalStaked,
      units: cum,
      pct: totalStaked > 0 ? cum / totalStaked : 0,
      avgOdds,
      avgFairOdds,
      avgEdgePct: edgeVals.length ? mean(edgeVals) : null,
      breakEven: avgOdds > 0 ? 1 / avgOdds : null,
      maxDrawdown,
      curve,
    },
    clv: {
      n: clvPairs.length,
      avgPct: clvPairs.length ? mean(clvPairs.map((x) => x.val)) : null,
      beatRate: clvPairs.length ? clvPairs.filter((x) => x.val > 0).length / clvPairs.length : null,
      avgClosingOdds: clvPairs.length ? mean(clvPairs.map((x) => x.close)) : null,
      ready: clvPairs.length >= 30,
    },
    byKind: {
      prematch: rateOf(settled.filter((p) => !p.live)),
      live: rateOf(settled.filter((p) => !!p.live)),
    },
  };
}

export interface OriginStats {
  n: number;
  won: number;
  lost: number;
  rate: number;
  avgPredicted: number | null;
  brier: number | null;
}

const calcOrigin = (
  items: Array<{ probability: number; result: 'won' | 'lost' }>,
): OriginStats => {
  const n = items.length;
  if (n === 0) return { n: 0, won: 0, lost: 0, rate: 0, avgPredicted: null, brier: null };
  const won = items.filter((x) => x.result === 'won').length;
  const lost = n - won;
  return {
    n,
    won,
    lost,
    rate: won / n,
    avgPredicted: mean(items.map((x) => x.probability)),
    brier: mean(items.map((x) => (x.probability - (x.result === 'won' ? 1 : 0)) ** 2)),
  };
};

export function summarizeSharedOrigin(
  items: Array<{ probability: number; result: 'won' | 'lost'; origin?: 'prematch' | 'live' }>,
): { prematch: OriginStats; live: OriginStats; untagged: OriginStats } {
  const prematch: typeof items = [];
  const live: typeof items = [];
  const untagged: typeof items = [];
  for (const it of items) {
    if (it.origin === 'live') live.push(it);
    else if (it.origin === 'prematch') prematch.push(it);
    else untagged.push(it);
  }
  return {
    prematch: calcOrigin(prematch),
    live: calcOrigin(live),
    untagged: calcOrigin(untagged),
  };
}
