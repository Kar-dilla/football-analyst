import type { Pick as PickRecord } from '@/lib/types';
import type { LossCauseType, LossPostMortem } from '@/lib/gemini';

export const LOSS_LESSONS_KEY = 'fa_loss_lessons_v1';
const MAX_LESSONS = 40;

export interface LostLegCandidate {
  id: string;
  home: string;
  away: string;
  match: string;
  competitionId: string;
  market: string;
  side: string;
  line?: number;
  label: string;
  probability: number;
  settledAt?: string;
}

export interface LossLesson {
  id: string;
  home: string;
  away: string;
  match: string;
  competitionId: string;
  market: string;
  side: string;
  line?: number;
  label: string;
  summary: string;
  causeType: LossCauseType;
  hiddenFactors: string[];
  lesson: string;
  appliesTo: LossPostMortem['appliesTo'];
  sources: string[];
  checkedAt: string;
  active: boolean;
}

export const CAUSE_LABELS: Record<LossCauseType, string> = {
  variance: 'Variance',
  red_card: 'Red card',
  lineup_rotation: 'Lineup rotation',
  injury_in_game: 'In-game injury',
  referee_lenient: 'Lenient ref',
  referee_strict: 'Strict ref',
  tactical_tempo: 'Tactical / tempo',
  weather_pitch: 'Weather / pitch',
  late_swing: 'Late swing',
  model_blindspot: 'Model blind spot',
};

function safeId(parts: Array<string | number | undefined>): string {
  return parts
    .map((p) => String(p ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, ''))
    .filter(Boolean)
    .join(':')
    .slice(0, 120);
}

const normTeam = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

export function extractLostLegsFromPicks(picks: PickRecord[]): LostLegCandidate[] {
  const out: LostLegCandidate[] = [];
  const seen = new Set<string>();
  const push = (item: LostLegCandidate) => {
    if (!item.home || !item.away || !item.market || !item.side || seen.has(item.id)) return;
    seen.add(item.id);
    out.push(item);
  };

  for (const p of picks) {
    if (p.analysis.base.method === 'monitor-ticket') {
      const ev = p.analysis.evidence ?? [];
      for (const line of ev) {
        if (!line.startsWith('LEG|lost|')) continue;
        const parts = line.split('|');
        if (parts.length < 10) continue;
        const [, , compId, market, side, rawLine, rawProb, home, away, ...rest] = parts;
        const label = rest.join('|').trim() || `${market} ${side}`;
        const prob = Number(rawProb);
        const lineNum = rawLine === '' ? undefined : Number(rawLine);
        push({
          id: safeId([p.id, home, away, market, side, rawLine]),
          home,
          away,
          match: `${home} vs ${away}`,
          competitionId: compId || 'unknown',
          market,
          side,
          ...(lineNum !== undefined && Number.isFinite(lineNum) ? { line: lineNum } : {}),
          label,
          probability: Number.isFinite(prob) ? prob : 0.5,
          settledAt: p.settledAt,
        });
      }
      continue;
    }

    if (p.result !== 'lost') continue;
    const q = p.analysis.query;
    if (!q.home || !q.away || !q.market || !q.side) continue;
    push({
      id: safeId([p.id, q.home, q.away, q.market, q.side, q.line]),
      home: q.home,
      away: q.away,
      match: `${q.home} vs ${q.away}`,
      competitionId: q.competitionId || 'unknown',
      market: q.market,
      side: q.side,
      ...(typeof q.line === 'number' ? { line: q.line } : {}),
      label: q.raw || `${q.market} ${q.side}${q.line !== undefined ? ` ${q.line}` : ''}`,
      probability: p.analysis.probability,
      settledAt: p.settledAt,
    });
  }

  out.sort((a, b) => (b.settledAt ?? '').localeCompare(a.settledAt ?? ''));
  return out;
}

export function selectRelevantLessons(
  lessons: LossLesson[],
  target: { home?: string; away?: string; competitionId?: string; market?: string; markets?: string[] },
  max = 5,
): string[] {
  const active = lessons.filter((l) => l.active && l.lesson.trim() !== '');
  if (active.length === 0) return [];
  const teams = new Set([target.home, target.away].filter((x): x is string => !!x && x.trim() !== '').map(normTeam));
  const marketSet = new Set<string>([
    ...(target.market ? [target.market] : []),
    ...(target.markets ?? []),
  ]);

  const scored: Array<{ score: number; checkedAt: string; text: string }> = [];
  for (const l of active) {
    const lHome = normTeam(l.home);
    const lAway = normTeam(l.away);
    const teamMatch = teams.size > 0 && (teams.has(lHome) || teams.has(lAway));
    const leagueMatch = !!target.competitionId && l.competitionId === target.competitionId;
    const marketMatch = marketSet.size > 0 && (marketSet.has(l.market) || marketSet.has(groupForMarket(l.market)));

    let score = 0;
    if (teamMatch) score += 6;
    if (leagueMatch && marketMatch) score += 4;
    else if (marketMatch) score += 2;
    else if (l.appliesTo === 'general') score += 1;
    else if (leagueMatch) score += 1;

    if (score === 0) continue;
    if (l.causeType !== 'variance') score += 1;

    const factorHint = l.hiddenFactors[0] ? ` (${l.hiddenFactors[0].slice(0, 80)})` : '';
    const text = `[${l.market} · ${CAUSE_LABELS[l.causeType] ?? l.causeType}] ${l.lesson}${factorHint}`.slice(0, 210);
    scored.push({ score, checkedAt: l.checkedAt, text });
  }

  scored.sort((a, b) => b.score - a.score || b.checkedAt.localeCompare(a.checkedAt));
  return scored.slice(0, max).map((s) => s.text);
}

function groupForMarket(market: string): string {
  switch (market) {
    case 'goals_ou': case 'home_goals_ou': case 'away_goals_ou': return 'goals';
    case 'fh_goals_ou': case 'home_fh_goals_ou': case 'away_fh_goals_ou': return 'firsthalf';
    case 'sh_goals_ou': case 'home_sh_goals_ou': case 'away_sh_goals_ou': return 'secondhalf';
    case 'corners_ou': case 'home_corners_ou': case 'away_corners_ou': return 'corners';
    case 'cards_ou': case 'home_yellows_ou': case 'away_yellows_ou': return 'cards';
    case 'btts': return 'btts';
    case '1x2': return 'result';
    case 'double_chance': return 'doublechance';
    case 'fh_double_chance': return 'fhdc';
    case 'sh_double_chance': return 'shdc';
    case 'handicap': return 'handicap';
    default: return market;
  }
}

export function mergeLesson(existing: LossLesson[], incoming: LossLesson): LossLesson[] {
  const rest = existing.filter((x) => x.id !== incoming.id);
  return [incoming, ...rest].slice(0, MAX_LESSONS);
}

export function loadLossLessons(): LossLesson[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(LOSS_LESSONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is LossLesson => !!x && typeof x === 'object' && typeof (x as LossLesson).id === 'string' && typeof (x as LossLesson).lesson === 'string')
      .slice(0, MAX_LESSONS);
  } catch {
    return [];
  }
}

export function saveLossLessons(lessons: LossLesson[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOSS_LESSONS_KEY, JSON.stringify(lessons.slice(0, MAX_LESSONS)));
  } catch {
    // storage unavailable
  }
}
