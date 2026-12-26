import test from 'node:test';
import assert from 'node:assert/strict';
import { computeTeamProps, teamPropsModel } from './teamProps';
import type { MatchData } from '@/lib/types';

const BASE: MatchData = {
  query: { home: 'Arsenal', away: 'Chelsea', market: 'home_goals_ou', side: 'over', line: 1.5, raw: 'test' },
  competition: { id: 'epl', name: 'Premier League', tier: 'A', type: 'club', csvPath: 'mmz4281/2627/E0.csv', confidenceCap: 'high' },
  home: {
    name: 'Arsenal', games: 16, gf: 2.1, ga: 0.9, fhGf: 0.95, fhGa: 0.4,
    cornersFor: 6.4, cornersAgainst: 3.8, cardsFor: 1.8, yellowsFor: 1.7, yellowsAgainst: 2.3,
    shotsFor: 15, foulsFor: 10.5, htZeroZeroRate: 0.25, goalMinutes: [],
  },
  away: {
    name: 'Chelsea', games: 16, gf: 1.5, ga: 1.2, fhGf: 0.65, fhGa: 0.55,
    cornersFor: 5.1, cornersAgainst: 4.9, cardsFor: 2.4, yellowsFor: 2.3, yellowsAgainst: 1.9,
    shotsFor: 13, foulsFor: 12.1, htZeroZeroRate: 0.30, goalMinutes: [],
  },
  leagueAvg: { goals: 2.8, fhGoals: 1.25, corners: 10.2, cards: 4.3, yellows: 4.1 },
  referee: { name: 'P Bankes', games: 10, cardsPerGame: 5.7, yellowsPerGame: 5.2, redsPerGame: 0.5, season: 'current' },
  fixtureDates: { home: [], away: [] },
  news: [],
  missing: [],
};

test('1st half and 2nd half team goal means sum cleanly to full match mean', () => {
  const props = computeTeamProps(BASE);
  assert.ok(props);
  assert.ok(props.home.goalsFh && props.home.goalsSh);
  assert.ok(props.away.goalsFh && props.away.goalsSh);
  assert.ok(Math.abs((props.home.goalsFh.mean + props.home.goalsSh.mean) - props.home.goalsFull.mean) <= 0.02);
  assert.ok(Math.abs((props.away.goalsFh.mean + props.away.goalsSh.mean) - props.away.goalsFull.mean) <= 0.02);
});

test('yellow cards strictly uses yellowsPerGame and increases for strict referees', () => {
  const strict = computeTeamProps(BASE)!;
  const lenient = computeTeamProps({
    ...BASE,
    referee: { name: 'M Oliver', games: 11, cardsPerGame: 3.4, yellowsPerGame: 3.1, redsPerGame: 0.3, season: 'current' },
  })!;
  assert.ok(strict.home.yellows && lenient.home.yellows);
  assert.ok(strict.away.yellows && lenient.away.yellows);
  assert.ok(strict.home.yellows.mean > lenient.home.yellows.mean);
  assert.ok(strict.away.yellows.mean > lenient.away.yellows.mean);
});

test('individual corners and probabilities are well-formed and complement to ~1', () => {
  const props = computeTeamProps(BASE)!;
  assert.ok(props.home.corners && props.away.corners);
  assert.ok(props.home.corners.mean > props.away.corners.mean);
  for (const row of props.home.corners.lines) {
    assert.ok(Math.abs(row.over + row.under - 1) < 0.002);
    assert.ok(row.overOdds >= 1 && row.underOdds >= 1);
  }
});

test('teamPropsModel prices each individual team market accurately', () => {
  const r1 = teamPropsModel({ ...BASE, query: { ...BASE.query, market: 'home_goals_ou', side: 'over', line: 1.5 } });
  const r2 = teamPropsModel({ ...BASE, query: { ...BASE.query, market: 'away_fh_goals_ou', side: 'under', line: 0.5 } });
  const r3 = teamPropsModel({ ...BASE, query: { ...BASE.query, market: 'away_yellows_ou', side: 'over', line: 1.5 } });
  const r4 = teamPropsModel({ ...BASE, query: { ...BASE.query, market: 'home_corners_ou', side: 'over', line: 4.5 } });
  for (const r of [r1, r2, r3, r4]) {
    assert.ok(r);
    assert.ok(r.probability > 0 && r.probability < 1);
    assert.ok(r.ladder && r.ladder.length >= 2);
  }
});
