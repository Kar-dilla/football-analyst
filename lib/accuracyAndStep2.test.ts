import assert from 'node:assert/strict';
import test from 'node:test';
import { goalsModel, goalsRhoFor, goalsSpreadFor, expectedGoals } from './models/goals';
import { halvesModel } from './models/halves';
import { sanitizeCauseForOutcome } from './gemini';
import { extraModel } from './models/extra';
import { cornersCardsModel } from './models/cornersCards';
import { poissonOver } from './models/poisson';
import { formatInjuries, formatLineups, pickMatchingFixture } from './sources/apifootball';
import { formatTavilySnippet } from './sources/tavily';
import type { MarketKind, MatchData, ParsedQuery } from './types';

const sample: MatchData = {
  query: { home: 'Arsenal', away: 'Chelsea', market: 'goals_ou', side: 'over', line: 2.5, raw: 'Arsenal v Chelsea' },
  competition: { id: 'epl', name: 'Premier League', tier: 'A', type: 'club', confidenceCap: 'high' },
  home: {
    name: 'Arsenal', games: 20, gf: 1.9, ga: 0.8, fhGf: 0.9, fhGa: 0.35,
    cornersFor: 6.5, cornersAgainst: 3.8, cardsFor: 1.6, shotsFor: 16, foulsFor: 10.5,
    htZeroZeroRate: 0.3, goalMinutes: [],
  },
  away: {
    name: 'Chelsea', games: 20, gf: 1.6, ga: 1.2, fhGf: 0.7, fhGa: 0.5,
    cornersFor: 5.5, cornersAgainst: 4.5, cardsFor: 2.0, shotsFor: 13, foulsFor: 13.5,
    htZeroZeroRate: 0.32, goalMinutes: [],
  },
  leagueAvg: { goals: 2.8, fhGoals: 1.2, corners: 10.2, cards: 4.1, fouls: 22.0 },
  referee: null,
  fixtureDates: { home: [], away: [] },
  news: [],
  missing: [],
};

const ask = (market: MarketKind, side: ParsedQuery['side'], line?: number, extra?: Partial<MatchData>): MatchData => ({
  ...sample,
  ...extra,
  query: { ...sample.query, market, side, line },
});

test('goalsModel defaults to volatility-aware overdispersion mixture and lifts draws over flat Poisson', () => {
  const def = goalsModel(ask('1x2', 'X'));
  const explicit = goalsModel(ask('1x2', 'X'), { rho: goalsRhoFor(sample), spread: goalsSpreadFor(sample) });
  const flat = goalsModel(ask('1x2', 'X'), { rho: 0, spread: 0 });
  assert.ok(def && explicit && flat);
  assert.equal(def.probability, explicit.probability);
  assert.ok(def.probability > flat.probability, 'Dixon-Coles should lift draws over flat Poisson');

  // Volatile / lower-tier leagues widen spread and tighten rho for honest tails
  const efl: MatchData = {
    ...sample,
    competition: { id: 'championship', name: 'Championship', tier: 'A', type: 'club', confidenceCap: 'high' },
  };
  assert.equal(goalsSpreadFor(sample), 0.16);
  assert.equal(goalsSpreadFor(efl), 0.24);
  assert.equal(goalsRhoFor(sample), -0.08);
  assert.equal(goalsRhoFor(efl), -0.10);

  // Overdispersion lowers overstated Over 1.5 and Under 4.5 tails compared to spread=0
  const o15Thin = goalsModel(ask('goals_ou', 'over', 1.5), { spread: 0, rho: -0.08 })!.probability;
  const o15Mix = goalsModel(ask('goals_ou', 'over', 1.5, { competition: efl.competition }))!.probability;
  const u45Thin = goalsModel(ask('goals_ou', 'under', 4.5), { spread: 0, rho: -0.08 })!.probability;
  const u45Mix = goalsModel(ask('goals_ou', 'under', 4.5, { competition: efl.competition }))!.probability;
  assert.ok(o15Mix < o15Thin, 'Mixture should trim overstated Over 1.5 probability');
  assert.ok(u45Mix < u45Thin, 'Mixture should trim overstated Under 4.5 probability');

  const h = goalsModel(ask('1x2', '1'))!.probability;
  const a = goalsModel(ask('1x2', '2'))!.probability;
  assert.ok(Math.abs(h + def.probability + a - 1) < 1e-6);
});

test('halvesModel scales 1H from expectedGoals x league share with mixture overdispersion', () => {
  const xg = expectedGoals(sample)!;
  const share = sample.leagueAvg.fhGoals / sample.leagueAvg.goals;
  const mean = (xg.lh + xg.la) * share;
  const sp = 0.16;
  const mixO05 = 0.25 * poissonOver(mean * (1 - sp), 0.5) + 0.5 * poissonOver(mean, 0.5) + 0.25 * poissonOver(mean * (1 + sp), 0.5);
  const noGoalRate = (sample.home!.htZeroZeroRate + sample.away!.htZeroZeroRate) / 2;
  const expectedO05 = 0.75 * mixO05 + 0.25 * (1 - noGoalRate);

  const got = halvesModel(ask('fh_goals_ou', 'over', 0.5));
  assert.ok(got);
  assert.ok(Math.abs(got.probability - expectedO05) < 1e-6);

  // 2H keeps its original team-half formula with gentle mixture overdispersion
  const shLamH = (sample.home!.gf - sample.home!.fhGf + (sample.away!.ga - sample.away!.fhGa)) / 2;
  const shLamA = (sample.away!.gf - sample.away!.fhGf + (sample.home!.ga - sample.home!.fhGa)) / 2;
  const shLeague = sample.leagueAvg.goals - sample.leagueAvg.fhGoals;
  const shMean = 0.75 * (shLamH + shLamA) + 0.25 * shLeague;
  const expectedSh = 0.25 * poissonOver(shMean * (1 - sp), 1.5) + 0.5 * poissonOver(shMean, 1.5) + 0.25 * poissonOver(shMean * (1 + sp), 1.5);
  const shGot = halvesModel(ask('sh_goals_ou', 'over', 1.5));
  assert.ok(shGot);
  assert.ok(Math.abs(shGot.probability - expectedSh) < 1e-6);
});

test('sanitizeCauseForOutcome prevents win-only causes on losses and loss-only causes on wins', () => {
  assert.equal(sanitizeCauseForOutcome('tactical_edge', 'lost'), 'model_blindspot');
  assert.equal(sanitizeCauseForOutcome('repeatable_edge', 'lost'), 'model_blindspot');
  assert.equal(sanitizeCauseForOutcome('model_blindspot', 'won'), 'repeatable_edge');
  assert.equal(sanitizeCauseForOutcome('red_card', 'lost'), 'red_card');
  assert.equal(sanitizeCauseForOutcome('red_card', 'won'), 'red_card');
  assert.equal(sanitizeCauseForOutcome('tactical_edge', 'won'), 'tactical_edge');
});

test('extraModel half double chance responds to league actual 1H share', () => {
  const lowFh = extraModel(ask('fh_double_chance', '1X', undefined, {
    leagueAvg: { ...sample.leagueAvg, goals: 2.8, fhGoals: 1.0 },
  }));
  const highFh = extraModel(ask('fh_double_chance', '1X', undefined, {
    leagueAvg: { ...sample.leagueAvg, goals: 2.8, fhGoals: 1.5 },
  }));
  assert.ok(lowFh && highFh);
  assert.notEqual(lowFh.probability, highFh.probability);
  // Higher 1H goal share lowers the draw chance, so Arsenal 1X should be slightly lower/different from low-scoring half
  assert.ok(lowFh.probability !== highFh.probability);
});

test('cornersCardsModel blends fouls signal for cards_ou and falls back without league fouls', () => {
  const highFouls = cornersCardsModel(ask('cards_ou', 'over', 3.5, {
    home: { ...sample.home!, foulsFor: 15.0 },
    away: { ...sample.away!, foulsFor: 15.0 },
  }));
  const lowFouls = cornersCardsModel(ask('cards_ou', 'over', 3.5, {
    home: { ...sample.home!, foulsFor: 7.0 },
    away: { ...sample.away!, foulsFor: 7.0 },
  }));
  assert.ok(highFouls && lowFouls);
  assert.ok(highFouls.probability > lowFouls.probability, 'Higher fouls should raise expected match cards');

  const noLgFouls = cornersCardsModel(ask('cards_ou', 'over', 3.5, {
    leagueAvg: { ...sample.leagueAvg, fouls: undefined },
  }));
  assert.ok(noLgFouls && noLgFouls.probability > 0 && noLgFouls.probability < 1);

  // Referee shrinkage uses k=15
  const withStrictRef = cornersCardsModel(ask('cards_ou', 'over', 3.5, {
    referee: { name: 'A Ref', games: 15, cardsPerGame: 5.1 },
  }));
  assert.ok(withStrictRef && withStrictRef.probability > (noLgFouls?.probability ?? 0));
});

test('API-Football pickMatchingFixture finds the actual opponent instead of blindly taking next=1', () => {
  const fixtures = [
    { fixture: { id: 101 }, teams: { home: { name: 'Arsenal' }, away: { name: 'Bayern Munich' } } },
    { fixture: { id: 202 }, teams: { home: { name: 'Arsenal' }, away: { name: 'Chelsea FC' } } },
  ];
  assert.equal(pickMatchingFixture(fixtures, 'Arsenal', 'Chelsea'), 202);
  assert.equal(pickMatchingFixture(fixtures, 'Chelsea', 'Arsenal'), 202);
  assert.equal(pickMatchingFixture(fixtures, 'Arsenal', 'Liverpool'), null);
});

test('API-Football formatInjuries includes reason/type and deduplicates', () => {
  const inj = [
    { player: { name: 'Bukayo Saka', type: 'Missing Fixture', reason: 'Hamstring' }, team: { name: 'Arsenal' } },
    { player: { name: 'Bukayo Saka', type: 'Missing Fixture', reason: 'Hamstring' }, team: { name: 'Arsenal' } },
    { player: { name: 'Cole Palmer' }, team: { name: 'Chelsea' } },
  ];
  assert.deepEqual(formatInjuries(inj), [
    'Bukayo Saka (Arsenal) - Missing Fixture: Hamstring',
    'Cole Palmer (Chelsea)',
  ]);
});

test('API-Football formatLineups groups starting XI by team name', () => {
  const lineups = [
    { team: { name: 'Arsenal' }, startXI: [{ player: { name: 'Raya' } }, { player: { name: 'Saliba' } }] },
    { team: { name: 'Chelsea' }, startXI: [{ player: { name: 'Sanchez' } }, { player: { name: 'Palmer' } }] },
  ];
  assert.deepEqual(formatLineups(lineups), [
    'Arsenal XI: Raya, Saliba',
    'Chelsea XI: Sanchez, Palmer',
  ]);
});

test('Tavily snippet formatter strips full URL path down to hostname and preserves content up to 360 chars', () => {
  const snippet = formatTavilySnippet({
    title: 'Arsenal vs Chelsea team news',
    url: 'https://www.bbc.co.uk/sport/football/articles/c1234567890abcdef?utm_source=feed&utm_medium=referral',
    content: 'Bukayo Saka is a major doubt after missing training on Friday while Martin Odegaard returns to the matchday squad ahead of kickoff. '.repeat(3),
  });
  assert.ok(snippet.includes('(bbc.co.uk):'));
  assert.ok(!snippet.includes('utm_source'));
  assert.ok(snippet.length <= 360);
  assert.ok(snippet.includes('Martin Odegaard returns'));
});
