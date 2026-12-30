import assert from 'node:assert/strict';
import test from 'node:test';
import { isLiveDailyLeg, monitoredFromDailyLeg, pickFromMonitored, pickFromMonitoredTicket } from './monitor';
import { computeStats, summarizeSharedOrigin } from './stats';
import type { DailyLeg } from './dailySlips';

const baseLeg: DailyLeg = {
  match: 'Arsenal vs Chelsea',
  home: 'Arsenal',
  away: 'Chelsea',
  kickoff: '2026-12-30T15:00:00.000Z',
  competitionId: 'epl',
  competitionName: 'Premier League',
  label: 'Arsenal or draw',
  probability: 0.80,
  fairOdds: 1.25,
  market: 'double_chance',
  side: '1X',
};

test('monitoredFromDailyLeg marks live legs and leaves pre-match legs untagged', () => {
  const pre = monitoredFromDailyLeg(baseLeg);
  const live = monitoredFromDailyLeg({ ...baseLeg, minute: 38, score: '1-0' });
  assert.equal(isLiveDailyLeg(baseLeg), false);
  assert.equal(pre.isLive, undefined);
  assert.equal(isLiveDailyLeg({ ...baseLeg, minute: 38 }), true);
  assert.equal(live.isLive, true);
});

test('pickFromMonitored and pickFromMonitoredTicket attach live metadata so computeStats splits them', () => {
  const prePick = pickFromMonitored(monitoredFromDailyLeg(baseLeg), 'won')!;
  const livePick = pickFromMonitored(monitoredFromDailyLeg({ ...baseLeg, minute: 55, liveTempo: 1.04 }), 'lost')!;
  const liveTicket = pickFromMonitoredTicket('tk-live-1', 'Live 2x', [monitoredFromDailyLeg({ ...baseLeg, minute: 60 })], 'won')!;
  assert.equal(prePick.live, undefined);
  assert.ok(livePick.live);
  assert.ok(liveTicket.live);

  const s = computeStats([prePick, livePick, liveTicket]);
  assert.equal(s.byKind.prematch.n, 1);
  assert.equal(s.byKind.prematch.rate, 1);
  assert.equal(s.byKind.live.n, 2);
  assert.equal(s.byKind.live.rate, 0.5);
});

test('summarizeSharedOrigin separates prematch, live, and legacy untagged results with accurate Brier', () => {
  const out = summarizeSharedOrigin([
    { probability: 0.8, result: 'won', origin: 'prematch' },
    { probability: 0.7, result: 'won', origin: 'live' },
    { probability: 0.7, result: 'lost', origin: 'live' },
    { probability: 0.75, result: 'won' },
  ]);
  assert.equal(out.prematch.n, 1);
  assert.equal(out.prematch.won, 1);
  assert.ok(Math.abs((out.prematch.brier ?? 0) - 0.04) < 1e-9);

  assert.equal(out.live.n, 2);
  assert.equal(out.live.won, 1);
  assert.equal(out.live.lost, 1);
  assert.equal(out.live.rate, 0.5);
  assert.ok(Math.abs((out.live.avgPredicted ?? 0) - 0.7) < 1e-9);
  assert.ok(Math.abs((out.live.brier ?? 0) - 0.29) < 1e-9);

  assert.equal(out.untagged.n, 1);
  assert.equal(out.untagged.rate, 1);
});
