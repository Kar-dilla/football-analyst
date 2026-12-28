import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluatePreMatchAnomaly } from './anomalyGuard.ts';
import type { LossLesson } from './lossLessons.ts';

function anomalyLesson(id: string, home: string, away: string, competitionId: string): LossLesson {
  return {
    id,
    outcome: 'lost',
    home,
    away,
    match: `${home} vs ${away}`,
    competitionId,
    market: '1x2',
    side: '1',
    label: `${home} win`,
    summary: 'Unusual swing.',
    causeType: 'anomalous_swing',
    hiddenFactors: ['2 own goals'],
    lesson: 'Flag volatility.',
    appliesTo: 'league_market',
    sources: [],
    checkedAt: '2026-12-27T10:00:00Z',
    active: true,
  };
}

test('flags severe model-vs-market disagreement and passes clean aligned quotes', () => {
  const clean = evaluatePreMatchAnomaly(
    { home: 'Arsenal', away: 'Chelsea', competitionId: 'epl', probability: 0.78 },
    { odd: 1.32, book: 'Bet365', books: 6, devigOdd: 1.34, marginPct: 4.5, dispersionPct: 8 },
  );
  assert.equal(clean.flagged, false);
  assert.equal(clean.severe, false);

  // Model 80%, book de-vigged fair odd 1.67 (~60% implied) -> 20 pts gap -> severe
  const gap = evaluatePreMatchAnomaly(
    { home: 'Team A', away: 'Team B', competitionId: 'epl', probability: 0.80 },
    { odd: 1.58, book: 'Pinnacle', books: 5, devigOdd: 1.67, marginPct: 4.8 },
  );
  assert.equal(gap.flagged, true);
  assert.equal(gap.severe, true);
  assert.match(gap.reasons[0], /Market disagrees sharply/i);
});

test('flags margin spikes, wide bookmaker spread, and unexplained odds steam (but not news-explained moves)', () => {
  const margin = evaluatePreMatchAnomaly(
    { home: 'A', away: 'B', competitionId: 'champ', probability: 0.7 },
    { odd: 1.4, book: 'BookX', books: 4, devigOdd: 1.45, marginPct: 12.6, dispersionPct: 44 },
  );
  assert.equal(margin.severe, true);
  assert.ok(margin.reasons.some((r) => /margin/i.test(r)));
  assert.ok(margin.reasons.some((r) => /disagree widely/i.test(r)));

  const steam = evaluatePreMatchAnomaly(
    { home: 'A', away: 'B', competitionId: 'champ', probability: 0.7 },
    { odd: 1.4, book: 'BookX', books: 4, devigOdd: 1.45, probShiftPts: -15 },
  );
  assert.equal(steam.severe, true);
  assert.ok(steam.reasons.some((r) => /Unexplained odds move/i.test(r)));

  const explainedSteam = evaluatePreMatchAnomaly(
    { home: 'A', away: 'B', competitionId: 'champ', probability: 0.7, injuriesCount: 2 },
    { odd: 1.4, book: 'BookX', books: 4, devigOdd: 1.45, probShiftPts: -15 },
  );
  assert.equal(explainedSteam.flagged, false);
});

test('flags repeat anomalous_swing team history (2+) and league cluster (3+)', () => {
  const lessons = [
    anomalyLesson('a1', 'Club Z', 'Opp 1', 'lower'),
    anomalyLesson('a2', 'Opp 2', 'Club Z', 'lower'),
    anomalyLesson('a3', 'Opp 3', 'Opp 4', 'lower'),
  ];
  const teamHit = evaluatePreMatchAnomaly(
    { home: 'Club Z', away: 'Opp 9', competitionId: 'lower', probability: 0.75 },
    null,
    lessons,
  );
  assert.equal(teamHit.severe, true);
  assert.match(teamHit.reasons[0], /Repeat anomalous swings/i);

  const leagueHit = evaluatePreMatchAnomaly(
    { home: 'Clean Home', away: 'Clean Away', competitionId: 'lower', probability: 0.75 },
    null,
    lessons,
  );
  assert.equal(leagueHit.flagged, true);
  assert.equal(leagueHit.severe, false);
  assert.match(leagueHit.reasons[0], /League anomaly cluster/i);
});
