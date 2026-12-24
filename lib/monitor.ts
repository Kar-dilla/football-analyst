import type { DailyLeg } from '@/lib/dailySlips';

export const MONITOR_KEY = 'fa_monitor_v1';
export const MAX_MONITORED = 50;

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
