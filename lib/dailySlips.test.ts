import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSlips, DEFAULT_FILTERS } from './dailySlips.ts';
import type { DailyLeg } from './dailySlips.ts';

function leg(home: string, away: string, probability: number, label = 'Over 1.5 goals'): DailyLeg {
  return {
    match: `${home} vs ${away}`,
    home,
    away,
    kickoff: '2026-12-27T15:00:00Z',
    competitionId: 'epl',
    competitionName: 'Premier League',
    group: 'goals',
    market: 'goals_ou',
    side: 'over',
    line: 1.5,
    fairOdds: 1 / probability,
    label,
    probability,
  };
}

test('buildSlips finds a 3-leg Target ~2 slip using mid-range legs instead of failing on short 80% legs', () => {
  const pool: DailyLeg[] = [
    leg('Team A', 'Team B', 0.81), // est 1.16
    leg('Team C', 'Team D', 0.80), // est 1.18
    leg('Team E', 'Team F', 0.78), // est 1.21
    leg('Team G', 'Team H', 0.74), // est 1.27
    leg('Team I', 'Team J', 0.72), // est 1.31
    leg('Team K', 'Team L', 0.70), // est 1.34
  ];

  const slips = buildSlips(pool, {
    ...DEFAULT_FILTERS,
    minP: 0.65,
    maxP: 0.82,
    maxLegs: 3,
    targetOdds: 2,
    onlyTarget: true,
    strictTarget: true,
    estMargin: 0.06,
  });

  assert.equal(slips.length, 1);
  const s = slips[0];
  assert.equal(s.legs.length, 3);
  assert.ok((s.bookOdds ?? 0) >= 2.0 && (s.bookOdds ?? 0) <= 2.7, `expected bookOdds in [2.0, 2.7], got ${s.bookOdds}`);
  assert.deepEqual(
    s.legs.map((l) => l.home),
    ['Team G', 'Team I', 'Team K'],
  );
});

test('buildSlips uses highest-odds hybrid combination when only 1-2 legs exceed minAvg', () => {
  const pool: DailyLeg[] = [
    leg('A', 'B', 0.80), // est 1.18
    leg('C', 'D', 0.76), // est 1.24
    leg('E', 'F', 0.65), // est 1.45
  ];

  const slips = buildSlips(pool, {
    ...DEFAULT_FILTERS,
    minP: 0.65,
    maxP: 0.82,
    maxLegs: 3,
    targetOdds: 2,
    onlyTarget: true,
    strictTarget: true,
    estMargin: 0.06,
  });

  assert.equal(slips.length, 1);
  const s = slips[0];
  assert.equal(s.legs.length, 3);
  assert.ok((s.bookOdds ?? 0) >= 2.0, `expected >= 2.0, got ${s.bookOdds}`);
});

test('buildSlips still reports no qualifying combination when even highest-odds legs cannot reach target in maxLegs', () => {
  const pool: DailyLeg[] = [
    leg('A', 'B', 0.81),
    leg('C', 'D', 0.80),
    leg('E', 'F', 0.79),
    leg('G', 'H', 0.79),
    leg('I', 'J', 0.79),
    leg('K', 'L', 0.79),
  ];

  const slips = buildSlips(pool, {
    ...DEFAULT_FILTERS,
    minP: 0.65,
    maxP: 0.82,
    maxLegs: 3,
    targetOdds: 2,
    onlyTarget: true,
    strictTarget: true,
    estMargin: 0.06,
  });

  assert.equal(slips.length, 1);
  assert.equal(slips[0].legs.length, 0);
  assert.match(slips[0].note, /Max legs is too low/);
});
