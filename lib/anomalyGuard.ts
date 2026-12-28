import type { DailyLeg } from '@/lib/dailySlips';
import type { LossLesson } from '@/lib/lossLessons';
import type { Price } from '@/lib/pricesClient';

export const ANOMALY_GUARD_KEY = 'fa_anomaly_guard_v1';

export interface AnomalyPrefs {
  enabled: boolean;
}

export const DEFAULT_ANOMALY_PREFS: AnomalyPrefs = {
  enabled: true,
};

export interface AnomalyCheckResult {
  flagged: boolean;
  severe: boolean;
  reasons: string[];
  tags: string[];
}

const normTeam = (s: string) =>
  (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\b(fc|cf|sc|ac|afc|club|united|utd|city|town)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

export function teamMatchesKey(a: string, b: string): boolean {
  const x = normTeam(a);
  const y = normTeam(b);
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
}

/**
 * Evaluates factual pre-match market & statistical anomaly signals for a single leg.
 * Never claims or proves match-fixing — strictly flags abnormal market disagreement,
 * margin/dispersion spikes, unexplained odds moves, or repeat anomalous post-match swings.
 */
export function evaluatePreMatchAnomaly(
  leg: Pick<DailyLeg, 'home' | 'away' | 'competitionId' | 'probability' | 'devigOdd' | 'injuriesCount' | 'newsNote'>,
  price: Price | null | undefined,
  lessons: LossLesson[] = [],
): AnomalyCheckResult {
  const reasons: string[] = [];
  const tags: string[] = [];
  let severe = false;

  const devigOdd =
    price && typeof price.devigOdd === 'number' && price.devigOdd > 1
      ? price.devigOdd
      : typeof leg.devigOdd === 'number' && leg.devigOdd > 1
        ? leg.devigOdd
        : null;
  const books = price && typeof price.books === 'number' ? price.books : 0;

  // 1) Sharp model-vs-market disagreement (bookmakers price outcome far lower than stats model)
  if (devigOdd !== null && (books === 0 || books >= 2)) {
    const marketProb = 1 / devigOdd;
    const diffPts = Math.round((leg.probability - marketProb) * 100);
    if (diffPts >= 18) {
      severe = true;
      reasons.push(`Market disagrees sharply (model ${Math.round(leg.probability * 100)}% vs book ${Math.round(marketProb * 100)}%)`);
      tags.push(`Market −${diffPts} pts`);
    } else if (diffPts >= 13) {
      reasons.push(`Market below model (${Math.round(leg.probability * 100)}% vs book ${Math.round(marketProb * 100)}%)`);
      tags.push(`Market −${diffPts} pts`);
    }
  }

  // 2) Bookmaker margin spike (overround well above typical 4–7%)
  if (price && typeof price.marginPct === 'number' && Number.isFinite(price.marginPct)) {
    if (price.marginPct >= 12) {
      severe = true;
      reasons.push(`High bookmaker margin (${price.marginPct.toFixed(1)}%)`);
      tags.push(`Margin ${price.marginPct.toFixed(0)}%`);
    } else if (price.marginPct >= 10) {
      reasons.push(`Elevated bookmaker margin (${price.marginPct.toFixed(1)}%)`);
      tags.push(`Margin ${price.marginPct.toFixed(0)}%`);
    }
  }

  // 3) Wide bookmaker disagreement / dispersion across quoting books
  if (price && typeof price.dispersionPct === 'number' && books >= 2) {
    if (price.dispersionPct >= 40) {
      severe = true;
      reasons.push(`Books disagree widely (${price.dispersionPct.toFixed(0)}% spread)`);
      tags.push(`Book spread ${price.dispersionPct.toFixed(0)}%`);
    } else if (price.dispersionPct >= 28) {
      reasons.push(`Noticeable book spread (${price.dispersionPct.toFixed(0)}%)`);
      tags.push(`Book spread ${price.dispersionPct.toFixed(0)}%`);
    }
  }

  // 4) Sudden sharp odds move ("steam") with no reported injury/lineup news
  if (
    price &&
    typeof price.probShiftPts === 'number' &&
    Number.isFinite(price.probShiftPts) &&
    Math.abs(price.probShiftPts) >= 12 &&
    !(typeof leg.injuriesCount === 'number' && leg.injuriesCount > 0) &&
    !(typeof leg.newsNote === 'string' && leg.newsNote.trim().length > 0)
  ) {
    const dir = price.probShiftPts > 0 ? '+' : '−';
    severe = true;
    reasons.push(`Unexplained odds move (${dir}${Math.abs(price.probShiftPts).toFixed(0)} pts)`);
    tags.push(`Steam ${dir}${Math.abs(price.probShiftPts).toFixed(0)} pts`);
  }

  // 5) Repeat anomalous_swing post-match history from local + shared memory
  const activeAnomalies = lessons.filter((l) => l.active && l.causeType === 'anomalous_swing');
  if (activeAnomalies.length > 0) {
    const homeHits = activeAnomalies.filter((l) => teamMatchesKey(l.home, leg.home) || teamMatchesKey(l.away, leg.home)).length;
    const awayHits = activeAnomalies.filter((l) => teamMatchesKey(l.home, leg.away) || teamMatchesKey(l.away, leg.away)).length;
    const worstTeamHits = Math.max(homeHits, awayHits);
    if (worstTeamHits >= 2) {
      severe = true;
      const who = homeHits >= awayHits ? leg.home : leg.away;
      reasons.push(`Repeat anomalous swings (${who}: ${worstTeamHits}x)`);
      tags.push(`Anomaly hist ${worstTeamHits}x`);
    } else if (leg.competitionId) {
      const leagueHits = activeAnomalies.filter((l) => l.competitionId === leg.competitionId).length;
      if (leagueHits >= 3) {
        reasons.push(`League anomaly cluster (${leagueHits}x)`);
        tags.push(`League swings ${leagueHits}x`);
      }
    }
  }

  return {
    flagged: reasons.length > 0,
    severe,
    reasons,
    tags,
  };
}

export function loadAnomalyPrefs(): AnomalyPrefs {
  if (typeof window === 'undefined') return DEFAULT_ANOMALY_PREFS;
  try {
    const raw = window.localStorage.getItem(ANOMALY_GUARD_KEY);
    if (!raw) return DEFAULT_ANOMALY_PREFS;
    const p = JSON.parse(raw) as Partial<AnomalyPrefs>;
    return { enabled: p.enabled !== false };
  } catch {
    return DEFAULT_ANOMALY_PREFS;
  }
}

export function saveAnomalyPrefs(prefs: AnomalyPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(ANOMALY_GUARD_KEY, JSON.stringify(prefs));
  } catch {
    // storage unavailable
  }
}
