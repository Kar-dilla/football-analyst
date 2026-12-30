import type { DailyLeg } from '@/lib/dailySlips';
import type { MonitoredGame } from '@/lib/monitor';
import type { Pick as PickRecord } from '@/lib/types';

export const LOSS_GUARD_KEY = 'fa_loss_guard_v1';

export interface GuardPrefs {
  autoSkipStrong: boolean;
  skipMonitoredMatches: boolean;
  blockedKeys: string[];
  mutedKeys: string[];
}

export const DEFAULT_GUARD_PREFS: GuardPrefs = {
  autoSkipStrong: true,
  skipMonitoredMatches: true,
  blockedKeys: [],
  mutedKeys: [],
};

export interface SettledLegFact {
  matchKey: string;
  matchLabel: string;
  competitionId: string;
  market: string;
  side: string;
  line?: number;
  probability: number;
  result: 'won' | 'lost';
  source: 'single' | 'ticket';
  origin?: 'prematch' | 'live';
  ticketId?: string;
}

export interface GuardWarning {
  key: string;
  kind: 'market_side' | 'league_market' | 'double_exposure';
  severity: 'strong' | 'early' | 'note';
  title: string;
  detail: string;
  n: number;
  won: number;
  lost: number;
  predicted?: number;
  actual?: number;
  gap?: number;
  actionable: boolean;
}

export interface RepeatedMatchInfo {
  matchKey: string;
  matchLabel: string;
  count: number;
  lostCount: number;
  wonCount: number;
  sameScript: boolean;
  options: string[];
}

export interface LossGuardReport {
  totalLegs: number;
  warnings: GuardWarning[];
  strongKeys: string[];
  earlyKeys: string[];
  repeatedMatches: RepeatedMatchInfo[];
}

const MARKET_NAMES: Record<string, string> = {
  goals_ou: 'Goals O/U',
  fh_goals_ou: '1H goals',
  sh_goals_ou: '2H goals',
  corners_ou: 'Corners',
  cards_ou: 'Cards',
  btts: 'BTTS',
  '1x2': 'Result (1X2)',
  double_chance: 'Double chance',
  handicap: 'Handicap',
  fh_double_chance: '1H double chance',
  sh_double_chance: '2H double chance',
  home_goals_ou: 'Home goals',
  away_goals_ou: 'Away goals',
  home_fh_goals_ou: 'Home 1H goals',
  away_fh_goals_ou: 'Away 1H goals',
  home_sh_goals_ou: 'Home 2H goals',
  away_sh_goals_ou: 'Away 2H goals',
  home_yellows_ou: 'Home yellows',
  away_yellows_ou: 'Away yellows',
  home_corners_ou: 'Home corners',
  away_corners_ou: 'Away corners',
};

const SIDE_NAMES: Record<string, string> = {
  over: 'Over',
  under: 'Under',
  yes: 'Yes',
  no: 'No',
  '1': 'Home',
  X: 'Draw',
  '2': 'Away',
  '1X': 'Home/Draw (1X)',
  X2: 'Away/Draw (X2)',
  '12': 'No draw (12)',
};

export function matchKeyOf(home: string, away: string): string {
  const norm = (s: string) =>
    (s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  const a = norm(home);
  const b = norm(away);
  if (!a || !b) return '';
  return a <= b ? `${a}|${b}` : `${b}|${a}`;
}

function marketSideLabel(market: string, side: string): string {
  const m = MARKET_NAMES[market] ?? market;
  const s = SIDE_NAMES[side] ?? side;
  return s ? `${m} · ${s}` : m;
}

// Structured line written inside ticket pick.analysis.evidence by pickFromMonitoredTicket:
// LEG|won|epl|cards_ou|over|2.5|0.7410|Ipswich|Brentford|Over 2.5 cards
export function formatTicketLegEvidence(
  g: MonitoredGame,
  status: 'won' | 'lost' | 'void',
): string {
  const safe = (v: string) => v.replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
  const p = Number.isFinite(g.probability) ? Math.min(0.999, Math.max(0.001, g.probability)) : 0.5;
  const line = typeof g.line === 'number' && Number.isFinite(g.line) ? String(g.line) : '';
  return [
    'LEG',
    status,
    safe(g.competitionId || ''),
    safe(g.market || ''),
    safe(g.side || ''),
    line,
    p.toFixed(4),
    safe(g.home || ''),
    safe(g.away || ''),
    safe(g.label || ''),
  ].join('|');
}

function parseTicketLegEvidence(line: string, ticketId: string): SettledLegFact | null {
  if (!line.startsWith('LEG|')) return null;
  const parts = line.split('|');
  if (parts.length < 9) return null;
  const [, status, compId, market, side, rawLine, rawProb, home, away] = parts;
  if (status !== 'won' && status !== 'lost') return null;
  if (!market || !side || !home || !away) return null;
  const prob = Number(rawProb);
  if (!Number.isFinite(prob) || prob <= 0 || prob >= 1) return null;
  const lineNum = rawLine === '' ? undefined : Number(rawLine);
  return {
    matchKey: matchKeyOf(home, away),
    matchLabel: `${home} vs ${away}`,
    competitionId: compId || 'unknown',
    market,
    side,
    ...(lineNum !== undefined && Number.isFinite(lineNum) ? { line: lineNum } : {}),
    probability: prob,
    result: status,
    source: 'ticket',
    ticketId,
  };
}

export function extractFacts(picks: PickRecord[]): SettledLegFact[] {
  const facts: SettledLegFact[] = [];
  for (const p of picks) {
    if (p.analysis.base.method === 'monitor-ticket') {
      const ev = p.analysis.evidence ?? [];
      for (const line of ev) {
        const parsed = parseTicketLegEvidence(line, p.id);
        if (parsed) facts.push(parsed);
      }
      continue;
    }
    if (p.result !== 'won' && p.result !== 'lost') continue;
    const q = p.analysis.query;
    if (!q.market || !q.side || !q.home || !q.away) continue;
    const prob = p.analysis.probability;
    if (!Number.isFinite(prob) || prob <= 0 || prob >= 1) continue;
    facts.push({
      matchKey: matchKeyOf(q.home, q.away),
      matchLabel: `${q.home} vs ${q.away}`,
      competitionId: q.competitionId || 'unknown',
      market: q.market,
      side: q.side,
      ...(typeof q.line === 'number' ? { line: q.line } : {}),
      probability: prob,
      result: p.result,
      source: 'single',
    });
  }
  return facts;
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

export function analyzeLossGuard(
  picks: PickRecord[],
  monitored: MonitoredGame[] = [],
  leagueName?: (id: string) => string,
  extraFacts?: SettledLegFact[],
): LossGuardReport {
  const ownFacts = extractFacts(picks);
  const facts = extraFacts && extraFacts.length > 0 ? [...ownFacts, ...extraFacts] : ownFacts;
  const warnings: GuardWarning[] = [];

  // 1. Market + Side calibration gaps
  const byMs = new Map<string, SettledLegFact[]>();
  for (const f of facts) {
    const k = `ms:${f.market}:${f.side}`;
    const arr = byMs.get(k) ?? [];
    arr.push(f);
    byMs.set(k, arr);
  }
  for (const [key, list] of byMs.entries()) {
    const n = list.length;
    const won = list.filter((x) => x.result === 'won').length;
    const lost = n - won;
    if (lost === 0) continue;
    const actual = won / n;
    const predicted = list.reduce((a, b) => a + b.probability, 0) / n;
    const gap = actual - predicted;
    const sample = list[0];
    const isStrong = n >= 8 && gap <= -0.15;
    const isEarly = !isStrong && ((n >= 2 && gap <= -0.20) || (n >= 2 && won === 0));
    if (!isStrong && !isEarly) continue;
    const label = marketSideLabel(sample.market, sample.side);
    const extraNote = sample.market === 'double_chance' && sample.side === '12'
      ? ' No draw protection (draws kill this bet).'
      : '';
    warnings.push({
      key,
      kind: 'market_side',
      severity: isStrong ? 'strong' : 'early',
      title: `${label} underperforming`,
      detail: `${won}-${lost} (${pct(actual)} actual vs ${pct(predicted)} predicted, ${Math.round(gap * 100)} pts).${extraNote}`,
      n,
      won,
      lost,
      predicted,
      actual,
      gap,
      actionable: true,
    });
  }

  // 2. League + Market calibration gaps
  const byLm = new Map<string, SettledLegFact[]>();
  for (const f of facts) {
    if (!f.competitionId || f.competitionId === 'unknown') continue;
    const k = `lm:${f.competitionId}:${f.market}`;
    const arr = byLm.get(k) ?? [];
    arr.push(f);
    byLm.set(k, arr);
  }
  for (const [key, list] of byLm.entries()) {
    const n = list.length;
    const won = list.filter((x) => x.result === 'won').length;
    const lost = n - won;
    if (lost === 0) continue;
    const actual = won / n;
    const predicted = list.reduce((a, b) => a + b.probability, 0) / n;
    const gap = actual - predicted;
    const sample = list[0];
    const isStrong = n >= 8 && gap <= -0.15;
    const isEarly = !isStrong && n >= 3 && gap <= -0.25;
    if (!isStrong && !isEarly) continue;
    const lg = leagueName ? leagueName(sample.competitionId) : sample.competitionId.toUpperCase();
    const mk = MARKET_NAMES[sample.market] ?? sample.market;
    warnings.push({
      key,
      kind: 'league_market',
      severity: isStrong ? 'strong' : 'early',
      title: `${mk} in ${lg}`,
      detail: `${won}-${lost} (${pct(actual)} actual vs ${pct(predicted)} predicted, ${Math.round(gap * 100)} pts).`,
      n,
      won,
      lost,
      predicted,
      actual,
      gap,
      actionable: true,
    });
  }

  // 3. Same-match multi-ticket exposure (classified by option overlap, never falsely labeled a Strong leak)
  const exposure = new Map<
    string,
    { label: string; sources: Set<string>; lostCount: number; wonCount: number; opts: Array<{ market: string; side: string; line?: number; text: string }> }
  >();
  const formatOpt = (market: string, side: string, line?: number): string => {
    const m = MARKET_NAMES[market] ?? market;
    const s = SIDE_NAMES[side] ?? side;
    if (!market) return '';
    return line !== undefined ? `${s} ${line} ${m.toLowerCase()}` : `${m} · ${s}`;
  };
  const isSameScriptPair = (
    a: { market: string; side: string; line?: number },
    b: { market: string; side: string; line?: number },
  ): boolean => {
    if (!a.market || !b.market) return false;
    if (a.market === b.market && a.side === b.side) return true;
    const resultFamily = new Set(['1x2', 'double_chance', 'handicap', 'fh_double_chance', 'sh_double_chance']);
    const goalFamily = new Set(['goals_ou', 'btts', 'home_goals_ou', 'away_goals_ou', 'fh_goals_ou', 'sh_goals_ou']);
    // Under high total (e.g. Under 5.5) + Home win are low-overlap, NOT tightly same-script.
    if (
      (a.market === 'goals_ou' && a.side === 'under' && (a.line ?? 0) >= 4.5 && resultFamily.has(b.market)) ||
      (b.market === 'goals_ou' && b.side === 'under' && (b.line ?? 0) >= 4.5 && resultFamily.has(a.market))
    ) {
      return false;
    }
    if (a.market === 'btts' && b.market === 'goals_ou' && a.side === 'yes' && b.side === 'over') return true;
    if (b.market === 'btts' && a.market === 'goals_ou' && b.side === 'yes' && a.side === 'over') return true;
    if (a.market === 'btts' && b.market === 'goals_ou' && a.side === 'no' && b.side === 'under') return true;
    if (b.market === 'btts' && a.market === 'goals_ou' && b.side === 'no' && a.side === 'under') return true;
    if (resultFamily.has(a.market) && resultFamily.has(b.market)) return true;
    if (goalFamily.has(a.market) && goalFamily.has(b.market) && a.side === b.side) return true;
    return false;
  };
  const addExp = (
    matchKey: string,
    label: string,
    sourceId: string,
    status: 'won' | 'lost' | 'pending',
    opt?: { market: string; side: string; line?: number },
  ) => {
    if (!matchKey) return;
    const cur = exposure.get(matchKey) ?? { label, sources: new Set<string>(), lostCount: 0, wonCount: 0, opts: [] };
    if (!cur.sources.has(sourceId)) {
      cur.sources.add(sourceId);
      if (status === 'lost') cur.lostCount++;
      else if (status === 'won') cur.wonCount++;
      if (opt && opt.market) {
        cur.opts.push({ ...opt, text: formatOpt(opt.market, opt.side, opt.line) });
      }
    }
    exposure.set(matchKey, cur);
  };
  for (const g of monitored) {
    const src = g.ticketId ? `mon-tk:${g.ticketId}` : `mon:${g.id}`;
    addExp(matchKeyOf(g.home, g.away), g.match || `${g.home} vs ${g.away}`, src, 'pending', {
      market: g.market || '',
      side: g.side || '',
      ...(typeof g.line === 'number' ? { line: g.line } : {}),
    });
  }
  for (const p of picks) {
    if (p.analysis.base.method !== 'monitor-ticket') continue;
    const status: 'won' | 'lost' | 'pending' = p.result === 'lost' ? 'lost' : p.result === 'won' ? 'won' : 'pending';
    const ev = p.analysis.evidence ?? [];
    let foundStructured = false;
    for (const line of ev) {
      const parsed = parseTicketLegEvidence(line, p.id);
      if (parsed) {
        foundStructured = true;
        addExp(parsed.matchKey, parsed.matchLabel, `log-tk:${p.id}`, parsed.result, {
          market: parsed.market,
          side: parsed.side,
          ...(typeof parsed.line === 'number' ? { line: parsed.line } : {}),
        });
      }
    }
    if (!foundStructured) {
      for (const drv of p.analysis.drivers ?? []) {
        const matchPart = drv.split(':')[0]?.trim() ?? '';
        const pair = matchPart.split(/\s+vs\.?\s+/i);
        if (pair.length === 2) {
          addExp(matchKeyOf(pair[0], pair[1]), matchPart, `log-tk:${p.id}`, status);
        }
      }
    }
  }

  const repeatedMatches: RepeatedMatchInfo[] = [];
  for (const [mk, info] of exposure.entries()) {
    if (info.sources.size >= 2) {
      let sameScript = false;
      for (let i = 0; i < info.opts.length && !sameScript; i++) {
        for (let j = i + 1; j < info.opts.length; j++) {
          if (isSameScriptPair(info.opts[i], info.opts[j])) {
            sameScript = true;
            break;
          }
        }
      }
      const uniqueOpts = Array.from(new Set(info.opts.map((o) => o.text).filter(Boolean))).slice(0, 4);
      repeatedMatches.push({
        matchKey: mk,
        matchLabel: info.label,
        count: info.sources.size,
        lostCount: info.lostCount,
        wonCount: info.wonCount,
        sameScript,
        options: uniqueOpts,
      });
    }
  }
  repeatedMatches.sort((a, b) => Number(b.sameScript) - Number(a.sameScript) || b.lostCount - a.lostCount || b.count - a.count);
  if (repeatedMatches.length > 0) {
    const top = repeatedMatches[0];
    const sameScriptMatches = repeatedMatches.filter((x) => x.sameScript).length;
    const isMultiMatchRisk = sameScriptMatches >= 2 || repeatedMatches.length >= 3;
    const recordText = top.wonCount + top.lostCount > 0 ? ` (${top.wonCount}W-${top.lostCount}L)` : '';
    const optText = top.options.length > 0 ? ` Options: ${top.options.join(', ')}.` : '';
    const overlapNote = top.sameScript
      ? ' Same-script options share the same game outcome — one upset can sink both.'
      : ' Different options lower direct overlap, though stake is still concentrated on one match.';
    warnings.push({
      key: 'exposure:multi-ticket',
      kind: 'double_exposure',
      severity: isMultiMatchRisk ? 'early' : 'note',
      title: top.sameScript ? 'Same-script match overlap' : 'Ticket exposure note',
      detail: `${top.matchLabel} appeared in ${top.count} tickets${recordText}.${optText}${overlapNote}`,
      n: top.count,
      won: top.wonCount,
      lost: top.lostCount,
      actionable: false,
    });
  }

  const sevRank: Record<GuardWarning['severity'], number> = { strong: 0, early: 1, note: 2 };
  warnings.sort((a, b) => {
    if (a.severity !== b.severity) return sevRank[a.severity] - sevRank[b.severity];
    return (a.gap ?? 0) - (b.gap ?? 0) || b.lost - a.lost;
  });

  const strongKeys = warnings.filter((w) => w.actionable && w.severity === 'strong').map((w) => w.key);
  const earlyKeys = warnings.filter((w) => w.actionable && w.severity === 'early').map((w) => w.key);
  return { totalLegs: facts.length, warnings, strongKeys, earlyKeys, repeatedMatches };
}

export function legMatchesRule(
  leg: Pick<DailyLeg, 'market' | 'side' | 'competitionId'>,
  ruleKey: string,
): boolean {
  if (ruleKey.startsWith('ms:')) {
    const [, market, side] = ruleKey.split(':');
    return leg.market === market && leg.side === side;
  }
  if (ruleKey.startsWith('lm:')) {
    const [, compId, market] = ruleKey.split(':');
    return leg.competitionId === compId && leg.market === market;
  }
  return false;
}

export function activeMonitoredMatchKeys(monitored: MonitoredGame[], now = Date.now()): Set<string> {
  const keys = new Set<string>();
  const cutoff = now - 4 * 3_600_000;
  for (const g of monitored) {
    const ko = Date.parse(g.kickoff);
    // Treat upcoming and recently kicked-off games (last 4h) as active; ignore stale finished games sitting in Monitor.
    if (Number.isFinite(ko) && ko < cutoff) continue;
    const mk = matchKeyOf(g.home, g.away);
    if (mk) keys.add(mk);
  }
  return keys;
}

export function evaluateLegGuard(
  leg: Pick<DailyLeg, 'market' | 'side' | 'competitionId' | 'home' | 'away'>,
  report: LossGuardReport,
  prefs: GuardPrefs,
  monitoredKeys: Set<string>,
): { blocked: boolean; reason?: string; warnings: string[] } {
  const mk = matchKeyOf(leg.home, leg.away);
  if (prefs.skipMonitoredMatches && mk && monitoredKeys.has(mk)) {
    return { blocked: true, reason: 'Already in Monitor', warnings: ['Already in Monitor'] };
  }
  const muted = new Set(prefs.mutedKeys);
  const blocked = new Set(prefs.blockedKeys);
  const warnings: string[] = [];

  for (const w of report.warnings) {
    if (!w.actionable || muted.has(w.key)) continue;
    if (!legMatchesRule(leg, w.key)) continue;
    if (blocked.has(w.key)) {
      return { blocked: true, reason: w.title, warnings: [w.title] };
    }
    if (prefs.autoSkipStrong && w.severity === 'strong') {
      return { blocked: true, reason: `${w.title} (auto-guard)`, warnings: [w.title] };
    }
    warnings.push(`${w.severity === 'strong' ? 'Strong' : 'Early'} flag: ${w.title}`);
  }
  if (mk && monitoredKeys.has(mk)) {
    warnings.push('Already in another monitored ticket');
  }
  return { blocked: false, warnings };
}

export function loadGuardPrefs(): GuardPrefs {
  if (typeof window === 'undefined') return DEFAULT_GUARD_PREFS;
  try {
    const raw = window.localStorage.getItem(LOSS_GUARD_KEY);
    if (!raw) return DEFAULT_GUARD_PREFS;
    const p = JSON.parse(raw) as Partial<GuardPrefs>;
    const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    return {
      autoSkipStrong: p.autoSkipStrong !== false,
      skipMonitoredMatches: p.skipMonitoredMatches !== false,
      blockedKeys: strs(p.blockedKeys),
      mutedKeys: strs(p.mutedKeys),
    };
  } catch {
    return DEFAULT_GUARD_PREFS;
  }
}

export function saveGuardPrefs(prefs: GuardPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOSS_GUARD_KEY, JSON.stringify(prefs));
  } catch {
    // storage unavailable
  }
}
