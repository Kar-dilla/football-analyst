import type { DailyLeg } from '@/lib/dailySlips';
import { parseLiveLabel } from '@/lib/liveLabel';
import { getCompetition } from '@/lib/registry';
import type { MarketKind, ParsedQuery, Pick as PickRecord } from '@/lib/types';

export const MONITOR_KEY = 'fa_monitor_v1';
export const MAX_MONITORED = 100;

const VALID_MARKETS = new Set<MarketKind>([
  'goals_ou', 'btts', '1x2', 'double_chance', 'fh_goals_ou', 'sh_goals_ou',
  'corners_ou', 'cards_ou', 'window_goals', 'fh_subs', 'handicap',
  'fh_double_chance', 'sh_double_chance',
]);
const VALID_SIDES = new Set<NonNullable<ParsedQuery['side']>>([
  'over', 'under', 'yes', 'no', '1', 'X', '2', '1X', 'X2', '12',
]);

export interface MonitoredGame {
  id: string;
  competitionId: string;
  competitionName?: string;
  home: string;
  away: string;
  match: string;
  kickoff: string;
  label: string;
  probability: number;
  fairOdds?: number;
  bookOdds?: number;
  market?: string;
  side?: string;
  line?: number;
  ticketId?: string;
  ticketTitle?: string;
  ticketOdds?: number;
  ticketProb?: number;
  addedAt: number;
}

function fnv1a(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

// Deterministic, Firestore-safe ID (matches ^[a-zA-Z0-9_-]{1,128}$).
export function monitorIdOf(
  leg: Pick<MonitoredGame, 'competitionId' | 'home' | 'away' | 'label'>,
): string {
  const raw = `${leg.competitionId}|${leg.home}|${leg.away}|${leg.label}`.trim().toLowerCase();
  const slug = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'game';
  return `m-${slug}-${fnv1a(raw)}`;
}

// Deterministic ID for a full ticket (order-independent across legs).
export function ticketIdOf(title: string, legs: Array<Pick<MonitoredGame, 'competitionId' | 'home' | 'away' | 'label'>>): string {
  const sig = legs
    .map((l) => `${l.competitionId}|${l.home}|${l.away}|${l.label}`.trim().toLowerCase())
    .sort()
    .join('||');
  const raw = `${title.trim().toLowerCase()}::${sig}`;
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'ticket';
  return `tk-${slug}-${fnv1a(raw)}`;
}

export function ticketLegMonitorId(ticketId: string, leg: Pick<MonitoredGame, 'competitionId' | 'home' | 'away' | 'label'>): string {
  const legSig = `${leg.competitionId}|${leg.home}|${leg.away}|${leg.label}`.trim().toLowerCase();
  const safeT = ticketId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || 'tk';
  return `${safeT}-${fnv1a(legSig)}`;
}

export function monitoredFromTicket(
  title: string,
  legs: DailyLeg[],
  ticketOdds: number,
  ticketProb: number,
): { ticketId: string; games: MonitoredGame[] } {
  const cleanTitle = title.trim().slice(0, 80) || 'Ticket';
  const ticketId = ticketIdOf(cleanTitle, legs);
  const now = Date.now();
  const safeOdds = Number.isFinite(ticketOdds) && ticketOdds >= 1.01 ? Math.min(100000, Math.round(ticketOdds * 100) / 100) : undefined;
  const safeProb = Number.isFinite(ticketProb) ? Math.min(1, Math.max(0, ticketProb)) : undefined;
  const games = legs.map((leg, i) => ({
    ...monitoredFromDailyLeg(leg),
    id: ticketLegMonitorId(ticketId, leg),
    ticketId,
    ticketTitle: cleanTitle,
    ...(safeOdds !== undefined ? { ticketOdds: safeOdds } : {}),
    ...(safeProb !== undefined ? { ticketProb: safeProb } : {}),
    // Keep leg ordering stable when sorted by addedAt descending
    addedAt: now - i,
  }));
  return { ticketId, games };
}

export function monitoredLogIdOf(g: Pick<MonitoredGame, 'id'>): string {
  return `mon-log-${g.id}`;
}

export function monitoredLiveHref(g: Pick<MonitoredGame, 'competitionId' | 'match'>): string {
  const params = new URLSearchParams({ comp: g.competitionId, match: g.match });
  return `/live?${params.toString()}`;
}

export function pickFromMonitored(
  g: MonitoredGame,
  result: 'won' | 'lost' | 'void',
): PickRecord | null {
  let market: MarketKind | undefined =
    g.market && VALID_MARKETS.has(g.market as MarketKind) ? (g.market as MarketKind) : undefined;
  let side: ParsedQuery['side'] =
    g.side && VALID_SIDES.has(g.side as NonNullable<ParsedQuery['side']>)
      ? (g.side as NonNullable<ParsedQuery['side']>)
      : undefined;
  let line: number | undefined =
    typeof g.line === 'number' && Number.isFinite(g.line) ? g.line : undefined;

  if (!market || !side) {
    const parsed = parseLiveLabel(g.label, g.home, g.away);
    if (!parsed) return null;
    market = parsed.market;
    side = parsed.side;
    line = parsed.line;
  }

  const p = Math.min(0.99, Math.max(0.01, g.probability));
  const fairOdds =
    typeof g.fairOdds === 'number' && Number.isFinite(g.fairOdds) && g.fairOdds >= 1.01
      ? g.fairOdds
      : Math.round((1 / p) * 100) / 100;
  const bookOdds =
    typeof g.bookOdds === 'number' && Number.isFinite(g.bookOdds) && g.bookOdds >= 1.01
      ? g.bookOdds
      : undefined;
  const now = new Date().toISOString();

  return {
    id: monitoredLogIdOf(g),
    threshold: 0.7,
    usedGapFill: false,
    fairOdds,
    ...(bookOdds !== undefined ? { odds: bookOdds } : {}),
    result,
    settledAt: now,
    analysis: {
      query: {
        home: g.home,
        away: g.away,
        market,
        side,
        ...(line !== undefined ? { line } : {}),
        competitionId: g.competitionId,
        raw: `${g.match} — ${g.label}`,
      },
      tier: getCompetition(g.competitionId)?.tier ?? 'C',
      base: { market, probability: p, method: 'monitor', sampleSize: 0 },
      probability: p,
      probLow: p,
      probHigh: p,
      confidence: 'medium',
      safe: p >= 0.7,
      drivers: ['Logged from Monitor after full-time verification'],
      tailRisks: [],
      flags: [],
      evidence: [],
      gaps: [],
      needs: [],
      sources: [],
      createdAt: g.kickoff || now,
    },
  };
}

export function monitoredFromDailyLeg(leg: DailyLeg): MonitoredGame {
  const id = monitorIdOf(leg);
  return {
    id,
    competitionId: leg.competitionId,
    ...(leg.competitionName ? { competitionName: leg.competitionName } : {}),
    home: leg.home,
    away: leg.away,
    match: leg.match,
    kickoff: leg.kickoff || new Date().toISOString(),
    label: leg.label,
    probability: leg.probability,
    ...(typeof leg.fairOdds === 'number' && Number.isFinite(leg.fairOdds) ? { fairOdds: leg.fairOdds } : {}),
    ...(typeof leg.bookOdds === 'number' && Number.isFinite(leg.bookOdds) ? { bookOdds: leg.bookOdds } : {}),
    ...(leg.market ? { market: leg.market } : {}),
    ...(leg.side ? { side: leg.side } : {}),
    ...(typeof leg.line === 'number' && Number.isFinite(leg.line) ? { line: leg.line } : {}),
    addedAt: Date.now(),
  };
}

export function monitoredToResultLeg(g: MonitoredGame): DailyLeg {
  return {
    match: g.match,
    home: g.home,
    away: g.away,
    kickoff: g.kickoff,
    competitionId: g.competitionId,
    competitionName: g.competitionName ?? '',
    label: g.label,
    probability: g.probability,
    ...(g.market ? { market: g.market } : {}),
    ...(g.side ? { side: g.side } : {}),
    ...(typeof g.line === 'number' ? { line: g.line } : {}),
    ...(typeof g.fairOdds === 'number' ? { fairOdds: g.fairOdds } : {}),
    ...(typeof g.bookOdds === 'number' ? { bookOdds: g.bookOdds } : {}),
  };
}

function isValidItem(x: unknown): x is MonitoredGame {
  if (!x || typeof x !== 'object') return false;
  const g = x as Partial<MonitoredGame>;
  return (
    typeof g.id === 'string' &&
    g.id.length > 0 &&
    typeof g.competitionId === 'string' &&
    typeof g.home === 'string' &&
    typeof g.away === 'string' &&
    typeof g.match === 'string' &&
    typeof g.label === 'string' &&
    typeof g.probability === 'number' &&
    Number.isFinite(g.probability)
  );
}

export function loadMonitored(): MonitoredGame[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(MONITOR_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidItem).slice(0, MAX_MONITORED);
  } catch {
    return [];
  }
}

export function saveMonitored(items: MonitoredGame[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MONITOR_KEY, JSON.stringify(items.slice(0, MAX_MONITORED)));
  } catch {
    // storage unavailable or quota exceeded
  }
}
