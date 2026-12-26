import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRefereeStats,
  effectiveRefereeCardsPerGame,
  formatRefereeLabel,
  matchRefereeRows,
} from './referee';
import type { CsvRow } from './referee';

const row = (ref: string, hy: string, ay: string, hr = '0', ar = '0', hf = '10', af = '11'): CsvRow => ({
  Referee: ref,
  HY: hy,
  AY: ay,
  HR: hr,
  AR: ar,
  HF: hf,
  AF: af,
});

test('uses current season instead of blending equally with prior season', () => {
  const cur = [row('P Bankes', '3', '2', '0', '1'), row('P Bankes', '2', '3', '0', '0')];
  const prior = [
    row('P Bankes', '1', '1'),
    row('P Bankes', '2', '1'),
    row('P Bankes', '1', '2'),
    row('P Bankes', '2', '0'),
  ];
  const stats = computeRefereeStats(cur, prior, 'P Bankes');
  assert.ok(stats);
  assert.equal(stats.name, 'P Bankes');
  assert.equal(stats.games, 2);
  assert.equal(stats.season, 'current');
  assert.equal(stats.yellowsPerGame, 5);
  assert.equal(stats.redsPerGame, 0.5);
  assert.equal(stats.cardsPerGame, 5.5);
});

test('falls back to prior season when referee has no current-season games', () => {
  const cur = [row('M Oliver', '2', '1')];
  const prior = [row('A Taylor', '3', '2'), row('A Taylor', '2', '1')];
  const stats = computeRefereeStats(cur, prior, 'A Taylor');
  assert.ok(stats);
  assert.equal(stats.name, 'A Taylor');
  assert.equal(stats.games, 2);
  assert.equal(stats.season, 'prior');
  assert.equal(stats.cardsPerGame, 4);
});

test('ignores rows with missing HY or AY so blanks do not pull averages down', () => {
  const cur = [
    row('S Barrott', '2', '2', '0', '0', '12', '10'),
    row('S Barrott', '', '', '', '', '', ''),
    row('S Barrott', '1', '3', '0', '0', '', ''),
  ];
  const stats = computeRefereeStats(cur, [], 'S Barrott');
  assert.ok(stats);
  assert.equal(stats.games, 2);
  assert.equal(stats.cardsPerGame, 4);
  assert.equal(stats.yellowsPerGame, 4);
  assert.equal(stats.foulsPerGame, 22);
});

test('matches full name against initial + surname format and handles accents/periods', () => {
  const cur = [row('M Oliver', '2', '1'), row('A Taylor', '3', '2')];
  assert.equal(matchRefereeRows(cur, 'Michael Oliver').length, 1);
  assert.equal(matchRefereeRows(cur, 'M. Oliver').length, 1);
  assert.equal(matchRefereeRows(cur, 'Anthony Taylor').length, 1);
  assert.equal(matchRefereeRows(cur, 'Taylor').length, 1);
});

test('refuses ambiguous surname-only matches', () => {
  const cur = [row('J Smith', '3', '2'), row('L Smith', '2', '2')];
  assert.equal(matchRefereeRows(cur, 'Smith').length, 0);
  assert.equal(matchRefereeRows(cur, 'John Smith').length, 1);
  assert.equal(matchRefereeRows(cur, 'J Smith')[0].Referee, 'J Smith');
});

test('formatRefereeLabel shows yellows per game, game count, and prior season tag', () => {
  assert.equal(
    formatRefereeLabel({ name: 'P Bankes', games: 10, cardsPerGame: 5.7, yellowsPerGame: 5.2, redsPerGame: 0.5, season: 'current' }),
    'P Bankes (5.2y/g · 10g)',
  );
  assert.equal(
    formatRefereeLabel({ name: 'A Taylor', games: 22, cardsPerGame: 4.0, yellowsPerGame: 3.8, redsPerGame: 0.2, season: 'prior' }),
    'A Taylor (3.8y/g · 22g last season)',
  );
  assert.equal(
    formatRefereeLabel({ name: 'Ref One', games: 25, cardsPerGame: 5.0 }),
    'Ref One (5.0 cards/g · 25g)',
  );
});

test('effectiveRefereeCardsPerGame shrinks small samples toward league average', () => {
  const tiny = effectiveRefereeCardsPerGame({ name: 'T Kirk', games: 2, cardsPerGame: 5.5 }, 4.2);
  const full = effectiveRefereeCardsPerGame({ name: 'P Bankes', games: 10, cardsPerGame: 5.7 }, 4.2);
  assert.ok(tiny > 4.2 && tiny < 4.5, `expected gentle nudge for 2g sample, got ${tiny}`);
  assert.ok(Math.abs(full - 4.95) < 0.01, `expected 50/50 blend at 10g, got ${full}`);
});
