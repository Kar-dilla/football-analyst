import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activeMonitoredMatchKeys,
  analyzeLossGuard,
  DEFAULT_GUARD_PREFS,
  evaluateLegGuard,
  formatTicketLegEvidence,
} from './lossGuard';
import { pickFromMonitoredTicket } from './monitor';
import type { MonitoredGame } from './monitor';
import type { Pick } from './types';

function makeMon(over: Partial<MonitoredGame>): MonitoredGame {
  return {
    id: 'm1',
    competitionId: 'epl',
    home: 'Ipswich',
    away: 'Brentford',
    match: 'Ipswich vs Brentford',
    kickoff: new Date().toISOString(),
    label: 'Over 2.5 cards',
    probability: 0.741,
    market: 'cards_ou',
    side: 'over',
    line: 2.5,
    addedAt: Date.now(),
    ...over,
  };
}

function makeSinglePick(id: string, market: string, side: string, comp: string, prob: number, result: 'won' | 'lost'): Pick {
  return {
    id,
    threshold: 0.7,
    usedGapFill: false,
    result,
    analysis: {
      query: { home: `H${id}`, away: `A${id}`, market: market as any, side: side as any, competitionId: comp, raw: id },
      tier: 'A',
      base: { market: market as any, probability: prob, method: 'monitor', sampleSize: 10 },
      probability: prob,
      probLow: prob,
      probHigh: prob,
      confidence: 'medium',
      safe: true,
      drivers: [],
      tailRisks: [],
      flags: [],
      evidence: [],
      gaps: [],
      needs: [],
      sources: [],
      createdAt: new Date().toISOString(),
    },
  };
}

test('pickFromMonitoredTicket encodes per-leg evidence and analyzeLossGuard detects double exposure + no-draw 12', () => {
  const g1 = makeMon({ id: 'g1', label: 'Over 2.5 cards', market: 'cards_ou', side: 'over', line: 2.5, probability: 0.741 });
  const g2 = makeMon({ id: 'g2', label: 'Ipswich or Brentford (no draw)', market: 'double_chance', side: '12', line: undefined, probability: 0.763 });

  const t1 = pickFromMonitoredTicket('tk1', 'Target ~2 (Cards)', [g1], 'lost', 2.0, 0.5, [formatTicketLegEvidence(g1, 'lost')])!;
  const t2 = pickFromMonitoredTicket('tk2', 'Target ~2 (DC)', [g2], 'lost', 2.0, 0.5, [formatTicketLegEvidence(g2, 'lost')])!;
  assert.ok(t1.analysis.evidence[0].startsWith('LEG|lost|epl|cards_ou|over|2.5|0.7410|'));

  const report = analyzeLossGuard([t1, t2]);
  assert.equal(report.totalLegs, 2);
  assert.equal(report.repeatedMatches.length, 1);
  assert.equal(report.repeatedMatches[0].count, 2);
  assert.equal(report.repeatedMatches[0].lostCount, 2);
  assert.equal(report.repeatedMatches[0].sameScript, false);
  assert.ok(report.warnings.some((w) => w.kind === 'double_exposure' && w.severity === 'note'));
  assert.ok(!report.warnings.some((w) => w.kind === 'double_exposure' && w.severity === 'strong'));

  // Low-overlap example: Under 5.5 goals + Home win should NOT be flagged same-script
  const u55 = makeMon({ id: 'u55', home: 'Tamworth', away: 'Kidderminster', label: 'Under 5.5 goals', market: 'goals_ou', side: 'under', line: 5.5, probability: 0.91 });
  const hw = makeMon({ id: 'hw', home: 'Tamworth', away: 'Kidderminster', label: 'Tamworth win', market: '1x2', side: '1', line: undefined, probability: 0.58 });
  const tu = pickFromMonitoredTicket('tkU', 'Under', [u55], 'won', 1.1, 0.91, [formatTicketLegEvidence(u55, 'won')])!;
  const th = pickFromMonitoredTicket('tkH', 'Home', [hw], 'lost', 1.7, 0.58, [formatTicketLegEvidence(hw, 'lost')])!;
  const repLow = analyzeLossGuard([tu, th]);
  assert.equal(repLow.repeatedMatches[0].sameScript, false);
  assert.equal(repLow.warnings[0].severity, 'note');
  assert.match(repLow.warnings[0].title, /Exposure note/i);

  // Same-script example: BTTS Yes + Over 2.5 goals shares game script
  const btts = makeMon({ id: 'bt', home: 'Team X', away: 'Team Y', label: 'BTTS Yes', market: 'btts', side: 'yes', line: undefined, probability: 0.65 });
  const ov25 = makeMon({ id: 'ov', home: 'Team X', away: 'Team Y', label: 'Over 2.5 goals', market: 'goals_ou', side: 'over', line: 2.5, probability: 0.62 });
  const tb = pickFromMonitoredTicket('tkB', 'BTTS', [btts], 'lost', 1.5, 0.65, [formatTicketLegEvidence(btts, 'lost')])!;
  const to = pickFromMonitoredTicket('tkO', 'Over', [ov25], 'lost', 1.6, 0.62, [formatTicketLegEvidence(ov25, 'lost')])!;
  const repSame = analyzeLossGuard([tb, to]);
  assert.equal(repSame.repeatedMatches[0].sameScript, true);
  assert.equal(repSame.warnings[0].severity, 'note');
  assert.match(repSame.warnings[0].title, /Same-script/i);
});

test('analyzeLossGuard flags strong pattern (n>=8, gap<=-15pts) and early signal (n>=2, 0 wins)', () => {
  const picks: Pick[] = [];
  // 8 bets on cards_ou over in EPL: predicted 75%, only 4 won (50%, gap -25 pts) -> strong
  for (let i = 0; i < 8; i++) {
    picks.push(makeSinglePick(`c${i}`, 'cards_ou', 'over', 'epl', 0.75, i < 4 ? 'won' : 'lost'));
  }
  // 2 bets on double_chance 12: 0 won -> early signal with no-draw hint
  picks.push(makeSinglePick('d1', 'double_chance', '12', 'eng2', 0.76, 'lost'));
  picks.push(makeSinglePick('d2', 'double_chance', '12', 'eng2', 0.74, 'lost'));

  const report = analyzeLossGuard(picks, [], (id) => (id === 'epl' ? 'Premier League' : id));
  const strongMs = report.warnings.find((w) => w.key === 'ms:cards_ou:over');
  const strongLm = report.warnings.find((w) => w.key === 'lm:epl:cards_ou');
  const earlyDc = report.warnings.find((w) => w.key === 'ms:double_chance:12');

  assert.equal(strongMs?.severity, 'strong');
  assert.equal(strongLm?.severity, 'strong');
  assert.equal(earlyDc?.severity, 'early');
  assert.ok(earlyDc?.detail.includes('No draw protection'));
});

test('evaluateLegGuard blocks strong leaks, manual blocks, and active Monitor matches, while respecting mute', () => {
  const picks: Pick[] = Array.from({ length: 8 }, (_, i) =>
    makeSinglePick(`s${i}`, 'cards_ou', 'over', 'epl', 0.8, i < 4 ? 'won' : 'lost'),
  );
  const report = analyzeLossGuard(picks);
  const leg = { home: 'Arsenal', away: 'Chelsea', competitionId: 'epl', market: 'cards_ou', side: 'over' };

  // Strong leak auto-blocked by default
  const r1 = evaluateLegGuard(leg, report, DEFAULT_GUARD_PREFS, new Set());
  assert.equal(r1.blocked, true);

  // Muted strong leak is allowed through
  const r2 = evaluateLegGuard(leg, report, { ...DEFAULT_GUARD_PREFS, mutedKeys: ['ms:cards_ou:over', 'lm:epl:cards_ou'] }, new Set());
  assert.equal(r2.blocked, false);

  // Active monitor match blocks even a clean market when skipMonitoredMatches=true
  const monSet = activeMonitoredMatchKeys([makeMon({ home: 'Arsenal', away: 'Chelsea', kickoff: new Date(Date.now() + 3600_000).toISOString() })]);
  const cleanLeg = { home: 'Chelsea', away: 'Arsenal', competitionId: 'epl', market: 'goals_ou', side: 'over' };
  const r3 = evaluateLegGuard(cleanLeg, report, DEFAULT_GUARD_PREFS, monSet);
  assert.equal(r3.blocked, true);
  assert.equal(r3.reason, 'Already in Monitor');

  // Stale finished game (>4h ago) does not block
  const staleSet = activeMonitoredMatchKeys([makeMon({ home: 'Arsenal', away: 'Chelsea', kickoff: new Date(Date.now() - 6 * 3600_000).toISOString() })]);
  assert.equal(staleSet.size, 0);
});
