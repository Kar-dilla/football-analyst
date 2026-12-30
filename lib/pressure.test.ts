import assert from 'node:assert/strict';
import test from 'node:test';
import { matchTempo } from './pressure';
import { liveScoreGrid, mixOverP, mixUnderP } from './live';
import { scoreGrid } from './models/poisson';
import type { TeamLive } from './livefeed';

const team = (shots: number, sot: number, corners = 4, possession = 50): TeamLive => ({
  shots,
  shotsOnTarget: sot,
  corners,
  possession,
  fouls: 10,
  yellows: 1,
});

const sumGrid = (g: number[][]): number =>
  g.reduce((acc, row) => acc + row.reduce((a, v) => a + v, 0), 0);

const tailOver = (g: number[][], minGoals: number): number => {
  let s = 0;
  for (let h = 0; h < g.length; h++) {
    for (let a = 0; a < g[h].length; a++) {
      if (h + a >= minGoals) s += g[h][a];
    }
  }
  return s;
};

test('matchTempo treats an average 26-shot match near 1.0x instead of inflating remaining goals', () => {
  const avg = matchTempo(team(14, 5), team(12, 4), 90, 2.70);
  assert.ok(avg);
  assert.ok(
    avg.multiplier >= 0.93 && avg.multiplier <= 1.05,
    `expected average match tempo near 1.0x, got ${avg.multiplier}`,
  );
});

test('matchTempo caps shootouts at 1.22, floors dead games at 0.80, and shrinks minute-10 noise', () => {
  const wild = matchTempo(team(24, 12), team(22, 11), 60, 2.60);
  const dead = matchTempo(team(1, 0), team(1, 0), 75, 2.90);
  const earlyHot = matchTempo(team(4, 2), team(3, 2), 10, 2.60);
  assert.ok(wild && dead && earlyHot);
  assert.equal(wild.multiplier, 1.22);
  assert.equal(dead.multiplier, 0.80);
  assert.ok(earlyHot.multiplier < 1.22 && earlyHot.multiplier >= 1.0, `early burst should shrink toward 1.0, got ${earlyHot.multiplier}`);
});

test('liveScoreGrid normalizes to 1, handles tiny late-game lambdas, and trims overconfident tails', () => {
  const mix = liveScoreGrid(1.1, 0.9, 0.24, -0.10);
  const flat = scoreGrid(1.1, 0.9, 10);
  assert.ok(Math.abs(sumGrid(mix) - 1) < 1e-9);
  assert.ok(mix[0][0] + mix[1][1] > flat[0][0] + flat[1][1], 'Dixon-Coles should lift 0-0/1-1 share');
  assert.ok(tailOver(mix, 1) < tailOver(flat, 1), 'Overdispersion should trim overstated Over 0.5 remaining probability');

  // Tiny late-game remaining expectation (e.g. minute 88) stays normalized and non-negative
  const late = liveScoreGrid(0.04, 0.03, 0.24, -0.02);
  assert.ok(Math.abs(sumGrid(late) - 1) < 1e-9);
  for (const row of late) for (const v of row) assert.ok(v >= 0 && Number.isFinite(v));
});

test('mixOverP and mixUnderP widen tail uncertainty vs bare Poisson and handle covered lines', () => {
  const pace = { mean: 4.5, n: 3 };
  const overThin = mixOverP(pace, 4.5, 0);
  const overMix = mixOverP(pace, 4.5, 0.20);
  const underThin = mixUnderP(pace, 10.5, 0);
  const underMix = mixUnderP(pace, 10.5, 0.28);
  assert.ok(overMix < overThin, 'Mixture should lower overstated Over tail confidence');
  assert.ok(underMix < underThin, 'Mixture should lower overstated Under tail confidence');

  // Line already crossed (L < n)
  assert.equal(mixOverP({ mean: 2.0, n: 8 }, 6.5, 0.20), 1);
  assert.equal(mixUnderP({ mean: 2.0, n: 8 }, 6.5, 0.28), 0);
});
