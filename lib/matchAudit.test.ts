import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeMatchFactsDeterministically, formatAuditFactsForPrompt } from './matchAudit.ts';
import type { MatchAuditFacts } from './matchAudit.ts';

function baseFacts(over: Partial<MatchAuditFacts> = {}): MatchAuditFacts {
  return {
    eventId: '401878737',
    espnUrl: 'https://www.espn.com/soccer/match/_/gameId/401878737',
    date: '2026-12-26',
    home: {
      name: 'Aston Villa', goals: 2, shots: 19, shotsOnTarget: 6, possession: 58.9,
      fouls: 9, corners: 5, yellows: 3, reds: 0, saves: 4, offsides: 1, penGoals: 0, penShots: 0,
    },
    away: {
      name: 'Leeds United', goals: 0, shots: 9, shotsOnTarget: 4, possession: 41.1,
      fouls: 13, corners: 5, yellows: 2, reds: 0, saves: 5, offsides: 2, penGoals: 0, penShots: 0,
    },
    htHome: 2,
    htAway: 0,
    venue: 'Villa Park',
    attendance: 36701,
    referee: null,
    redEvents: [],
    lateGoals: [],
    lateCards: [],
    earlySubs: [],
    ownGoals: [],
    penEvents: [],
    headline: null,
    ...over,
  };
}

test('flags red card swings accurately and keeps fields within Firestore limits', () => {
  const out = analyzeMatchFactsDeterministically(
    {
      home: 'Ipswich', away: 'Brentford', competitionName: 'Premier League',
      market: 'double_chance', side: '12', label: 'Ipswich or Brentford',
      outcome: 'lost', modelProb: 0.76,
    },
    baseFacts({ redEvents: ["18' Ipswich: Red Card"], home: { ...baseFacts().home, reds: 1 } }),
  );
  assert.equal(out.causeType, 'red_card');
  assert.equal(out.outcome, 'lost');
  assert.ok(out.summary.length <= 260);
  assert.ok(out.lesson.length <= 200);
  assert.ok(out.hiddenFactors.length <= 4);
  assert.ok(out.sources.length <= 3);
});

test('flags low-foul booking games on lost Over cards bets and referee_match on won Over cards bets', () => {
  const lowFouls = analyzeMatchFactsDeterministically(
    {
      home: 'Ipswich', away: 'Brentford', competitionName: 'Premier League',
      market: 'cards_ou', side: 'over', line: 2.5, label: 'Over 2.5 cards',
      outcome: 'lost', modelProb: 0.74,
    },
    baseFacts({
      home: { ...baseFacts().home, fouls: 6, yellows: 1, reds: 0 },
      away: { ...baseFacts().away, fouls: 7, yellows: 0, reds: 0 },
    }),
  );
  assert.equal(lowFouls.causeType, 'tactical_tempo');
  assert.match(lowFouls.summary, /1 card|13 fouls/i);

  const wonCards = analyzeMatchFactsDeterministically(
    {
      home: 'Aston Villa', away: 'Leeds United', competitionName: 'Premier League',
      market: 'cards_ou', side: 'over', line: 3.5, label: 'Over 3.5 cards',
      outcome: 'won', modelProb: 0.68,
    },
    baseFacts(),
  );
  assert.equal(wonCards.causeType, 'referee_match');
  assert.equal(wonCards.outcome, 'won');
});

test('distinguishes repeatable edge from late-goal lucky wins and formats prompt block cleanly', () => {
  const facts = baseFacts();
  const solidWin = analyzeMatchFactsDeterministically(
    {
      home: 'Aston Villa', away: 'Leeds United', competitionName: 'Premier League',
      market: 'double_chance', side: '1X', label: 'Aston Villa or draw',
      outcome: 'won', modelProb: 0.79,
    },
    facts,
  );
  assert.equal(solidWin.causeType, 'repeatable_edge');

  const luckyWin = analyzeMatchFactsDeterministically(
    {
      home: 'Aston Villa', away: 'Leeds United', competitionName: 'Premier League',
      market: 'goals_ou', side: 'over', line: 1.5, label: 'Over 1.5 goals',
      outcome: 'won', modelProb: 0.72,
    },
    baseFacts({ lateGoals: ["90'+2 Aston Villa"] }),
  );
  assert.equal(luckyWin.causeType, 'lucky_variance');

  const block = formatAuditFactsForPrompt(facts);
  assert.match(block, /Aston Villa 2-0 Leeds United \(HT 2-0\)/);
  assert.match(block, /Shots: 19-9/);
  assert.match(block, /Yellows: 3-2/);
});

test('returns honest calibration fallback when ESPN has no box score', () => {
  const miss = analyzeMatchFactsDeterministically(
    {
      home: 'Unknown A', away: 'Unknown B', competitionName: 'Cup',
      market: 'cards_ou', side: 'over', line: 2.5, label: 'Over 2.5 cards',
      outcome: 'lost', modelProb: 0.75,
    },
    null,
  );
  assert.equal(miss.causeType, 'variance');
  assert.equal(miss.sources.length, 0);
  assert.match(miss.summary, /No post-match ESPN box score/i);
});

test('flags anomalous_swing factually on extreme own goals, red+pen+late combo, or big SOT inversion', () => {
  const ownGoalsOut = analyzeMatchFactsDeterministically(
    {
      home: 'Team A', away: 'Team B', competitionName: 'Cup',
      market: '1x2', side: '1', label: 'Team A win',
      outcome: 'lost', modelProb: 0.72,
    },
    baseFacts({ ownGoals: ["14' Team A: own goal", "68' Team A: own goal"] }),
  );
  assert.equal(ownGoalsOut.causeType, 'anomalous_swing');
  assert.match(ownGoalsOut.summary, /2 own goals/i);
  assert.doesNotMatch(ownGoalsOut.summary + ' ' + ownGoalsOut.lesson, /fixed|bribe|corrupt|sold/i);

  const inversionOut = analyzeMatchFactsDeterministically(
    {
      home: 'Team A', away: 'Team B', competitionName: 'League',
      market: 'double_chance', side: '1X', label: 'Team A or draw',
      outcome: 'lost', modelProb: 0.8,
    },
    baseFacts({
      home: { ...baseFacts().home, goals: 0, shotsOnTarget: 8 },
      away: { ...baseFacts().away, goals: 2, shotsOnTarget: 3 },
    }),
  );
  assert.equal(inversionOut.causeType, 'anomalous_swing');
  assert.match(inversionOut.summary, /SOT \(8-3\)/i);

  const comboOut = analyzeMatchFactsDeterministically(
    {
      home: 'Team A', away: 'Team B', competitionName: 'League',
      market: 'goals_ou', side: 'over', line: 2.5, label: 'Over 2.5 goals',
      outcome: 'won', modelProb: 0.61,
    },
    baseFacts({
      home: { ...baseFacts().home, reds: 1 },
      redEvents: ["55' Team A: Red Card"],
      penEvents: ["78' Team B: Penalty"],
      lateGoals: ["90'+1 Team B"],
    }),
  );
  assert.equal(comboOut.causeType, 'anomalous_swing');
  assert.match(comboOut.lesson, /don't raise confidence/i);
});

