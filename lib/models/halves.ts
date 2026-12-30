import type { BaseResult, MatchData } from '@/lib/types';
import { expectedGoals } from '@/lib/models/goals';
import { poissonOver } from '@/lib/models/poisson';

const r4 = (x: number) => Math.round(x * 10000) / 10000;
const clamp = (p: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, p));
const valid = (nums: number[]) => nums.every((n) => Number.isFinite(n) && n >= 0);

export function halvesModel(data: MatchData): BaseResult | null {
  const { home, away, leagueAvg: lg, query } = data;
  const { market, side, line } = query;
  const fh = market === 'fh_goals_ou';
  if (!fh && market !== 'sh_goals_ou') return null;
  if (!home || !away || !(lg.fhGoals > 0)) return null;
  if (typeof line !== 'number' || !Number.isFinite(line) || line < 0) return null;
  if (side !== 'over' && side !== 'under') return null;
  const nums = fh
    ? [home.fhGf, home.fhGa, away.fhGf, away.fhGa, lg.fhGoals, home.htZeroZeroRate, away.htZeroZeroRate]
    : [home.gf, home.ga, home.fhGf, home.fhGa, away.gf, away.ga, away.fhGf, away.fhGa, lg.goals, lg.fhGoals];
  if (!valid(nums)) return null;

  let mean: number;
  if (fh) {
    // Out-of-sample backtest showed scaling full-match expectedGoals by league 1H share beats raw 1H averages.
    const xg = expectedGoals(data);
    if (xg && lg.goals > 0) {
      const share = clamp(lg.fhGoals / lg.goals, 0.35, 0.55);
      mean = (xg.lh + xg.la) * share;
    } else {
      const lamH = (home.fhGf + away.fhGa) / 2;
      const lamA = (away.fhGf + home.fhGa) / 2;
      mean = 0.75 * (Math.max(0, lamH) + Math.max(0, lamA)) + 0.25 * lg.fhGoals;
    }
  } else {
    // Keep existing 2H formula: backtest proved it beats scaling full-match expectedGoals.
    const lamH = (home.gf - home.fhGf + (away.ga - away.fhGa)) / 2;
    const lamA = (away.gf - away.fhGf + (home.ga - home.fhGa)) / 2;
    const leagueHalf = Math.max(0, lg.goals - lg.fhGoals);
    mean = 0.75 * (Math.max(0, lamH) + Math.max(0, lamA)) + 0.25 * leagueHalf;
  }

  const minGames = Math.min(home.games, away.games);
  const volatile = data.competition.tier !== 'A' || data.competition.type === 'national';
  const spread = Math.min(0.28, (volatile ? 0.22 : 0.16) + (minGames < 12 ? 0.05 : 0));
  const mixOver = (l: number) =>
    0.25 * poissonOver(mean * (1 - spread), l) +
    0.5 * poissonOver(mean, l) +
    0.25 * poissonOver(mean * (1 + spread), l);
  const noGoalRate = (home.htZeroZeroRate + away.htZeroZeroRate) / 2;
  const overAt = (l: number) =>
    clamp(fh && l === 0.5 ? 0.75 * mixOver(l) + 0.25 * (1 - noGoalRate) : mixOver(l));
  const ladder = [0.5, 1.5, 2.5].map((l) => {
    const over = r4(overAt(l));
    return { line: l, over, under: r4(1 - over) };
  });
  const pOver = overAt(line);
  return {
    market,
    probability: side === 'over' ? pOver : clamp(1 - pOver),
    ladder,
    method: 'poisson-halves-mix',
    sampleSize: minGames,
  };
}
