import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gradeLeg } from './settleLeg.ts';
import type { DailyLeg } from './dailySlips.ts';
import type { ScoreboardResult } from './livefeed.ts';

function baseMatch(over: Partial<ScoreboardResult> = {}): ScoreboardResult {
  return {
    competitionId: 'bel',
    home: 'Racing Genk',
    away: 'Lommel SK',
    state: 'post',
    statusDetail: 'FT',
    minute: 90,
    homeGoals: 0,
    awayGoals: 1,
    htHome: null,
    htAway: null,
    totalCorners: null,
    totalCards: null,
    ...over,
  };
}

function baseLeg(over: Partial<DailyLeg> = {}): DailyLeg {
  return {
    competitionId: 'bel',
    competitionName: 'Belgian Pro League',
    home: 'Racing Genk',
    away: 'Lommel SK',
    kickoff: '2026-12-27T15:00:00Z',
    label: 'Racing Genk or draw (1st half)',
    probability: 0.78,
    fairOdds: 1.28,
    ...over,
  };
}

test('grades Racing Genk or draw (1st half) from label even without market/side metadata when HT is available', () => {
  const won = gradeLeg(baseLeg(), baseMatch({ htHome: 0, htAway: 0, homeGoals: 0, awayGoals: 1 }));
  assert.equal(won.status, 'won');
  assert.equal(won.badge, 'Won');

  const lost = gradeLeg(baseLeg(), baseMatch({ htHome: 0, htAway: 1, homeGoals: 0, awayGoals: 1 }));
  assert.equal(lost.status, 'lost');
  assert.equal(lost.badge, 'Lost');
});

test('deduces 1H/2H double chance and O/U mathematically when HT score is missing', () => {
  // 0-0 FT implies HT 0-0
  const zeroZero = gradeLeg(baseLeg(), baseMatch({ homeGoals: 0, awayGoals: 0, htHome: null, htAway: null }));
  assert.equal(zeroZero.status, 'won');

  // Away scored 0 implies 1X won both halves
  const homeClean = gradeLeg(baseLeg(), baseMatch({ homeGoals: 2, awayGoals: 0, htHome: null, htAway: null }));
  assert.equal(homeClean.status, 'won');

  // Home scored 0 implies X2 won both halves
  const awayClean = gradeLeg(
    baseLeg({ label: 'Lommel SK or draw (1st half)' }),
    baseMatch({ homeGoals: 0, awayGoals: 1, htHome: null, htAway: null }),
  );
  assert.equal(awayClean.status, 'won');

  // Missing HT when away scored and home scored 0 for 1X stays unknown (cannot assume)
  const unk = gradeLeg(baseLeg(), baseMatch({ homeGoals: 0, awayGoals: 1, htHome: null, htAway: null }));
  assert.equal(unk.status, 'unknown');
  assert.match(unk.detail ?? '', /no HT score/i);

  // Under 1.5 1H goals wins if FT only has 1 goal
  const u15 = gradeLeg(
    baseLeg({ label: '1st half under 1.5 goals' }),
    baseMatch({ homeGoals: 0, awayGoals: 1, htHome: null, htAway: null }),
  );
  assert.equal(u15.status, 'won');

  // Over 1.5 1H goals loses if FT only has 1 goal
  const o15 = gradeLeg(
    baseLeg({ label: '1st half over 1.5 goals' }),
    baseMatch({ homeGoals: 0, awayGoals: 1, htHome: null, htAway: null }),
  );
  assert.equal(o15.status, 'lost');
});

test('infers 1x2, double_chance, handicap, and team props from labels', () => {
  const win1x2 = gradeLeg(
    baseLeg({ label: 'Lommel SK to win' }),
    baseMatch({ homeGoals: 0, awayGoals: 1 }),
  );
  assert.equal(win1x2.status, 'won');

  const dcNoDraw = gradeLeg(
    baseLeg({ label: 'Racing Genk or Lommel SK' }),
    baseMatch({ homeGoals: 1, awayGoals: 1 }),
  );
  assert.equal(dcNoDraw.status, 'lost');

  const hcap = gradeLeg(
    baseLeg({ label: 'Lommel SK +0.5' }),
    baseMatch({ homeGoals: 1, awayGoals: 1 }),
  );
  assert.equal(hcap.status, 'won');

  const teamY = gradeLeg(
    baseLeg({ label: 'Racing Genk over 1.5 yellow cards' }),
    baseMatch({ homeYellows: 2, awayYellows: 1 }),
  );
  assert.equal(teamY.status, 'won');

  const teamC = gradeLeg(
    baseLeg({ label: 'Lommel SK under 4.5 corners' }),
    baseMatch({ homeCorners: 6, awayCorners: 3 }),
  );
  assert.equal(teamC.status, 'won');
});
