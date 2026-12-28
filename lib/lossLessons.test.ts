import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectLessonPatterns, extractAuditableLegsFromPicks, extractLostLegsFromPicks, mergeLesson, mergeLessonLists, selectRelevantLessons } from './lossLessons.ts';
import type { LossLesson } from './lossLessons.ts';
import type { Pick as PickRecord } from './types.ts';

function ticketPick(): PickRecord {
  return {
    id: 'tk_1',
    result: 'lost',
    settledAt: '2026-12-26T20:00:00Z',
    analysis: {
      query: { home: 'Ticket A', away: '2 legs', market: '1x2', raw: 'Ticket A' },
      tier: 'A',
      base: { market: '1x2', probability: 0.56, method: 'monitor-ticket', sampleSize: 2 },
      probability: 0.56,
      probLow: 0.56,
      probHigh: 0.56,
      confidence: 'medium',
      drivers: [],
      tailRisks: [],
      evidence: [
        'LEG|lost|epl|cards_ou|over|2.5|0.7410|Ipswich|Brentford|Over 2.5 cards',
        'LEG|won|epl|goals_ou|over|1.5|0.8100|Arsenal|Chelsea|Over 1.5 goals',
      ],
      gaps: [],
      createdAt: '2026-12-26T15:00:00Z',
    },
  };
}

function singleLostPick(): PickRecord {
  return {
    id: 'sg_1',
    result: 'lost',
    settledAt: '2026-12-27T10:00:00Z',
    analysis: {
      query: { home: 'Leeds', away: 'Burnley', competitionId: 'champ', market: 'double_chance', side: '12', raw: 'Leeds vs Burnley 12' },
      tier: 'A',
      base: { market: 'double_chance', probability: 0.76, method: 'goals-dixon-coles', sampleSize: 18 },
      probability: 0.76,
      probLow: 0.71,
      probHigh: 0.81,
      confidence: 'high',
      drivers: [],
      tailRisks: [],
      evidence: [],
      gaps: [],
      createdAt: '2026-12-27T08:00:00Z',
    },
  };
}

test('extractLostLegsFromPicks pulls lost legs from tickets and singles while ignoring won legs', () => {
  const lost = extractLostLegsFromPicks([ticketPick(), singleLostPick()]);
  assert.equal(lost.length, 2);
  assert.equal(lost[0].home, 'Leeds'); // newer settledAt first
  assert.equal(lost[1].home, 'Ipswich');
  assert.equal(lost[1].market, 'cards_ou');
  assert.equal(lost[1].line, 2.5);
});

test('selectRelevantLessons prioritizes matching teams and league+market over unrelated lessons, and ignores paused lessons', () => {
  const lessons: LossLesson[] = [
    {
      id: 'l1',
      home: 'Ipswich',
      away: 'Brentford',
      match: 'Ipswich vs Brentford',
      competitionId: 'epl',
      market: 'cards_ou',
      side: 'over',
      line: 2.5,
      label: 'Over 2.5 cards',
      summary: 'Only 11 total fouls.',
      causeType: 'tactical_tempo',
      hiddenFactors: ['Low-tempo game with only 11 fouls'],
      lesson: 'Lower Over cards when both sides keep foul counts low.',
      appliesTo: 'team',
      sources: [],
      checkedAt: '2026-12-26T21:00:00Z',
      active: true,
    },
    {
      id: 'l2',
      home: 'Roma',
      away: 'Lazio',
      match: 'Roma vs Lazio',
      competitionId: 'seriea',
      market: 'goals_ou',
      side: 'over',
      line: 2.5,
      label: 'Over 2.5 goals',
      summary: 'Heavy rain slowed pitch.',
      causeType: 'weather_pitch',
      hiddenFactors: ['Waterlogged pitch'],
      lesson: 'Check pitch/weather before backing Over goals.',
      appliesTo: 'market',
      sources: [],
      checkedAt: '2026-12-25T21:00:00Z',
      active: true,
    },
    {
      id: 'l3',
      home: 'Ipswich',
      away: 'Fulham',
      match: 'Ipswich vs Fulham',
      competitionId: 'epl',
      market: 'cards_ou',
      side: 'over',
      label: 'Over 3.5 cards',
      summary: 'Paused lesson.',
      causeType: 'variance',
      hiddenFactors: [],
      lesson: 'Should not be returned.',
      appliesTo: 'team',
      sources: [],
      checkedAt: '2026-12-27T01:00:00Z',
      active: false,
    },
  ];

  const picked = selectRelevantLessons(lessons, { home: 'Ipswich', away: 'Everton', competitionId: 'epl', market: 'cards_ou' }, 5);
  assert.equal(picked.length, 1);
  assert.match(picked[0], /Ipswich|foul/i);
  assert.doesNotMatch(picked[0], /Should not be returned/);

  const merged = mergeLesson(lessons, { ...lessons[0], lesson: 'Updated lesson' });
  assert.equal(merged.length, 3);
  assert.equal(merged[0].lesson, 'Updated lesson');
});

test('extractAuditableLegsFromPicks extracts both won and lost legs, emits WIN/LOSS tags, and preserves local pause state on merge', () => {
  const all = extractAuditableLegsFromPicks([ticketPick(), singleLostPick()]);
  assert.equal(all.length, 3);
  assert.equal(all.filter((x) => x.outcome === 'won').length, 1);
  assert.equal(all.filter((x) => x.outcome === 'lost').length, 2);

  const winLesson: LossLesson = {
    id: 'w1',
    outcome: 'won',
    home: 'Arsenal',
    away: 'Chelsea',
    match: 'Arsenal vs Chelsea',
    competitionId: 'epl',
    market: 'goals_ou',
    side: 'over',
    line: 1.5,
    label: 'Over 1.5 goals',
    summary: 'High xG derby.',
    causeType: 'repeatable_edge',
    hiddenFactors: ['Both full-backs pushed high'],
    lesson: 'Keep backing Over 1.5 goals in high-pressing EPL derbies.',
    appliesTo: 'league_market',
    sources: [],
    checkedAt: '2026-12-27T11:00:00Z',
    active: true,
  };
  const tags = selectRelevantLessons([winLesson], { home: 'Arsenal', away: 'Spurs', competitionId: 'epl', market: 'goals_ou' }, 5);
  assert.equal(tags.length, 1);
  assert.match(tags[0], /^\[WIN · goals_ou · Repeatable edge\]/);

  const localPaused = { ...winLesson, active: false };
  const merged = mergeLessonLists([localPaused], [winLesson]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].active, false);
  assert.equal(merged[0].shared, true);
});

test('detectLessonPatterns surfaces early (3-4x) and strong (5+x) patterns while holding variance until 5+', () => {
  const mk = (id: string, over: Partial<LossLesson>): LossLesson => ({
    id,
    outcome: 'lost',
    home: 'Home ' + id,
    away: 'Away ' + id,
    match: `Home ${id} vs Away ${id}`,
    competitionId: 'epl',
    market: 'cards_ou',
    side: 'over',
    line: 2.5,
    label: 'Over 2.5 cards',
    summary: 'Low foul count.',
    causeType: 'tactical_tempo',
    hiddenFactors: ['Low fouls'],
    lesson: 'Skip Over cards when fouls project low.',
    appliesTo: 'league_market',
    sources: [],
    checkedAt: '2026-12-27T12:00:00Z',
    active: true,
    ...over,
  });

  const threeLosses = [mk('a1', {}), mk('a2', {}), mk('a3', {})];
  const threeVariance = [
    mk('v1', { causeType: 'variance', market: 'goals_ou' }),
    mk('v2', { causeType: 'variance', market: 'goals_ou' }),
    mk('v3', { causeType: 'variance', market: 'goals_ou' }),
  ];
  const fiveWins = [
    mk('w1', { outcome: 'won', causeType: 'repeatable_edge', market: 'double_chance', lesson: 'Back strong SOT favorites on 1X.' }),
    mk('w2', { outcome: 'won', causeType: 'repeatable_edge', market: 'double_chance', lesson: 'Back strong SOT favorites on 1X.' }),
    mk('w3', { outcome: 'won', causeType: 'repeatable_edge', market: 'double_chance', lesson: 'Back strong SOT favorites on 1X.' }),
    mk('w4', { outcome: 'won', causeType: 'repeatable_edge', market: 'double_chance', lesson: 'Back strong SOT favorites on 1X.' }),
    mk('w5', { outcome: 'won', causeType: 'repeatable_edge', market: 'double_chance', lesson: 'Back strong SOT favorites on 1X.' }),
  ];

  const patterns = detectLessonPatterns([...threeLosses, ...threeVariance, ...fiveWins]);
  assert.equal(patterns.length, 2);
  assert.equal(patterns[0].severity, 'strong');
  assert.equal(patterns[0].outcome, 'won');
  assert.equal(patterns[0].count, 5);
  assert.equal(patterns[1].severity, 'early');
  assert.equal(patterns[1].outcome, 'lost');
  assert.equal(patterns[1].count, 3);

  const selected = selectRelevantLessons([...threeLosses, ...fiveWins], { home: 'Ipswich', away: 'Brentford', competitionId: 'epl', market: 'cards_ou' }, 4);
  assert.match(selected[0], /^\[LOSS PATTERN · 3x · Tactical \/ tempo\]/);
  assert.doesNotMatch(selected[0], /WIN PATTERN/);
});


