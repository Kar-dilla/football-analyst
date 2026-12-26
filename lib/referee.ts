import type { RefereeStats } from '@/lib/types';

export type CsvRow = Record<string, string>;

const numOrUndef = (v: string | undefined): number | undefined => {
  const s = (v ?? '').trim();
  if (!s) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
};

/** Normalizes a referee name for matching (lowercase, no accents, no punctuation). */
export function normRefName(s: string): string {
  return (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function splitName(norm: string): { first: string; initial: string; surname: string } | null {
  const parts = norm.split(' ').filter(Boolean);
  if (parts.length < 2) return null;
  const first = parts[0];
  const surname = parts.slice(1).join(' ');
  return { first, initial: first[0], surname };
}

function hasValidCards(r: CsvRow): boolean {
  return numOrUndef(r.HY) !== undefined && numOrUndef(r.AY) !== undefined;
}

/**
 * Matches CSV rows for a referee name supporting:
 * 1. Exact normalized match ("M. Oliver" <-> "M Oliver")
 * 2. Initial + surname match ("Michael Oliver" <-> "M Oliver")
 * 3. Unambiguous surname-only match (only when exactly one distinct referee shares that surname)
 */
export function matchRefereeRows(rows: CsvRow[], queryName: string): CsvRow[] {
  const q = normRefName(queryName);
  if (!q) return [];

  const withRef = rows.filter((r) => !!normRefName(r.Referee || ''));
  if (!withRef.length) return [];

  // 1. Exact normalized match
  const exact = withRef.filter((r) => normRefName(r.Referee || '') === q);
  if (exact.length) return exact;

  // 2. Initial + surname match (handles "Michael Oliver" <-> "M Oliver" and vice versa)
  const qParts = splitName(q);
  if (qParts) {
    const matchedNorms = new Set<string>();
    const byInitial = withRef.filter((r) => {
      const rn = normRefName(r.Referee || '');
      const rParts = splitName(rn);
      if (!rParts) return false;
      const sameSurname = rParts.surname === qParts.surname;
      if (!sameSurname) return false;
      const initialOk = rParts.initial === qParts.initial && (rParts.first.length === 1 || qParts.first.length === 1 || rParts.first === qParts.first);
      if (initialOk) matchedNorms.add(rn);
      return initialOk;
    });
    if (byInitial.length && matchedNorms.size === 1) return byInitial;
  }

  // 3. Unambiguous surname-only match (e.g. "Kavanagh" -> "C Kavanagh", never "Smith" when J & L Smith exist)
  const surnameMatches = new Map<string, CsvRow[]>();
  for (const r of withRef) {
    const rn = normRefName(r.Referee || '');
    const rParts = splitName(rn);
    const refSurname = rParts ? rParts.surname : rn;
    const qSurname = qParts ? qParts.surname : q;
    if (refSurname === qSurname && (!qParts || qParts.first.length === 0)) {
      const arr = surnameMatches.get(rn) ?? [];
      arr.push(r);
      surnameMatches.set(rn, arr);
    }
  }
  if (surnameMatches.size === 1) {
    return Array.from(surnameMatches.values())[0];
  }

  return [];
}

/**
 * Computes referee averages using valid current-season rows first (falling back to
 * prior season only when the referee has zero valid current-season games).
 * Rows with missing/blank HY or AY are ignored so blanks never pull averages toward zero.
 */
export function computeRefereeStats(
  curRows: CsvRow[],
  priorRows: CsvRow[],
  queryName: string,
): RefereeStats | null {
  const curValid = matchRefereeRows(curRows, queryName).filter(hasValidCards);
  const usingCurrent = curValid.length > 0;
  const mine = usingCurrent ? curValid : matchRefereeRows(priorRows, queryName).filter(hasValidCards);
  if (!mine.length) return null;

  let ySum = 0;
  let rSum = 0;
  let fSum = 0;
  let fCount = 0;

  for (const r of mine) {
    ySum += (numOrUndef(r.HY) ?? 0) + (numOrUndef(r.AY) ?? 0);
    rSum += (numOrUndef(r.HR) ?? 0) + (numOrUndef(r.AR) ?? 0);
    const hf = numOrUndef(r.HF);
    const af = numOrUndef(r.AF);
    if (hf !== undefined && af !== undefined) {
      fSum += hf + af;
      fCount++;
    }
  }

  const games = mine.length;
  const yellowsPerGame = ySum / games;
  const redsPerGame = rSum / games;

  return {
    name: (mine[0].Referee || '').trim(),
    games,
    cardsPerGame: yellowsPerGame + redsPerGame,
    yellowsPerGame,
    redsPerGame,
    ...(fCount > 0 ? { foulsPerGame: fSum / fCount } : {}),
    season: usingCurrent ? 'current' : 'prior',
  };
}

/**
 * Formats a concise referee display label showing yellows/g, game count,
 * and a season tag when falling back to last season.
 */
export function formatRefereeLabel(r: RefereeStats): string {
  const suffix = r.season === 'prior' ? ' last season' : '';
  if (typeof r.yellowsPerGame === 'number' && Number.isFinite(r.yellowsPerGame)) {
    return `${r.name} (${r.yellowsPerGame.toFixed(1)}y/g · ${r.games}g${suffix})`;
  }
  return `${r.name} (${r.cardsPerGame.toFixed(1)} cards/g · ${r.games}g${suffix})`;
}

/**
 * Shrinks a referee's cards/g toward the league average based on sample size
 * so a 1–2 game sample cannot disproportionately skew live yellow-card pricing.
 */
export function effectiveRefereeCardsPerGame(r: RefereeStats, leagueAvgCards: number): number {
  if (!Number.isFinite(r.cardsPerGame) || r.cardsPerGame <= 0) return leagueAvgCards;
  if (!Number.isFinite(leagueAvgCards) || leagueAvgCards <= 0) return r.cardsPerGame;
  const w = Math.max(0, r.games) / (Math.max(0, r.games) + 10);
  return leagueAvgCards + w * (r.cardsPerGame - leagueAvgCards);
}
