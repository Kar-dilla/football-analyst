// minute / score / pricedAt are set only on live legs (minute of play, score like '1-0', ISO time the leg was priced).
// group / fairOdds are set by the daily route from the chosen candidate (group = market group, fairOdds = model fair odds); the recorder stores them.
export interface DailyLeg {
  match: string;
  home: string;
  away: string;
  kickoff: string;
  competitionId: string;
  competitionName: string;
  group?: string;
  market?: string;
  side?: string;
  line?: number;
  fairOdds?: number;
  bookOdds?: number;
  bookName?: string;
  devigOdd?: number;
  sampleSize?: number;
  tier?: string;
  hasStrengths?: boolean;
  referee?: string;
  newsNote?: string;
  shift?: number;
  newsChecked?: boolean;
  injuriesCount?: number;
  lineupsCount?: number;
  label: string;
  probability: number;
  minute?: number;
  score?: string;
  pricedAt?: string;
  liveTempo?: number;
  liveQuality?: 'full' | 'partial' | 'none';
}
// day = local date key 'YYYY-MM-DD' (set only when slips are built per day); from/to = first and last kickoff (ISO); custom = the 'My target odds' card.
// sharedWith = earlier slips (same day group) that use some of the same legs; empty when nothing is shared.
// bookOdds = combined bookable odds (real where available, estMargin haircut elsewhere); pricedCount = legs with real quotes.
export interface DailySlip { target: number; legs: DailyLeg[]; odds: number; bookOdds?: number; pricedCount?: number; probability: number; note: string; day?: string; from?: string; to?: string; custom?: boolean; sharedWith?: { target: number; count: number }[] }

// User filters. Probabilities are fractions 0..1. leagues: [] means all leagues.
export interface DailyFilters {
  minP: number;
  maxP: number;
  markets: string[];
  leagues: string[];
  day: 'today' | 'tomorrow';
  maxLegs: number;       // 1 to 50, default 20 (used by the fixed 2, 5, 10, 15 slips)
  minLegOdds: number;
  fullStatsOnly: boolean;
  targetOdds: number;    // 0 = no custom target, otherwise 1.5 to 100
  onlyTarget: boolean;   // hide the fixed 2, 5, 10, 15 cards (needs targetOdds)
  dayOffsets: number[];  // 0 = today, 1 = tomorrow, ... up to 6
  mixDays: boolean;      // true: legs from different days may share a slip
  customMaxLegs?: number; // max legs for the 'My target odds' card (1 to 50); defaults to maxLegs, or 40 when the target is above 15 and maxLegs was not given
  from?: string;         // custom window start, ISO UTC. Set only when from and to are both valid (from < to, at most 7 days)
  to?: string;           // custom window end (exclusive), ISO UTC
  includeDraws?: boolean; // draw slips on or off (default false). Draw legs never mix with normal legs
  drawMinP?: number;      // draw leg minimum probability, fraction, clamped to 0.20 to 0.50 (default 0.25)
  drawMaxP?: number;      // draw leg maximum probability, fraction, clamped to 0.20 to 0.50 (default 0.45)
  maxShared?: number;     // legs a later slip may reuse from earlier slips, 0 to 10 (default 0 = every slip uses different legs)
  ouSide?: OuSide;        // 'all' = overs & unders, 'over' = overs only, 'under' = unders only (applies to O/U markets)
  estMargin?: number;     // estimated bookmaker margin per leg (0..0.15, default 0.06) used when no real quote is attached
  strictTarget?: boolean; // true = never accept bookable odds below target (1.00x..1.35x target); false = legacy 0.85x..1.25x
  rankMode?: RankMode;    // 'safe' = highest probability first, 'value' = highest EV / edge first
  skipLowSample?: boolean; // true = exclude legs where min(home.games, away.games) < 6
}

export type RankMode = 'safe' | 'value';
export type OuSide = 'all' | 'over' | 'under';
export const OU_MARKETS: string[] = ['goals', 'firsthalf', 'secondhalf', 'corners', 'cards'];
// handicap, fhdc (1st half double chance) and shdc (2nd half double chance) are the extra markets.
export const ALL_MARKETS: string[] = ['goals', 'btts', 'result', 'doublechance', 'firsthalf', 'secondhalf', 'corners', 'cards', 'handicap', 'fhdc', 'shdc'];

// True when a candidate/leg satisfies the Over/Under direction filter. Non-O/U markets always pass.
export function matchesOuSide(group: string | undefined, side: string | undefined, ouSide: OuSide = 'all'): boolean {
  if (ouSide === 'all') return true;
  if (!group || !OU_MARKETS.includes(group)) return true;
  return side === ouSide;
}
// Draw legs live in their own range. Hard limits the user can never override: 0.20 to 0.50.
export const HARD_DRAW_MIN = 0.2;
export const HARD_DRAW_MAX = 0.5;
export const DEFAULT_DRAW_MIN = 0.25;
export const DEFAULT_DRAW_MAX = 0.45;
const DRAW_NOTE = 'Draws are hard to predict. Low confidence.';
export const DEFAULT_EST_MARGIN = 0.06;
// The default range is now 0.80 to 0.88 (it used to be 0.55 to 0.88).
export const DEFAULT_FILTERS: DailyFilters = {
  minP: 0.8,
  maxP: 0.88,
  markets: ALL_MARKETS,
  leagues: [],
  day: 'today',
  maxLegs: 20,
  minLegOdds: 1.1,
  fullStatsOnly: false,
  targetOdds: 0,
  onlyTarget: false,
  dayOffsets: [0],
  mixDays: false,
  includeDraws: false,
  drawMinP: DEFAULT_DRAW_MIN,
  drawMaxP: DEFAULT_DRAW_MAX,
  maxShared: 0,
  ouSide: 'all',
  estMargin: DEFAULT_EST_MARGIN,
  strictTarget: true,
  rankMode: 'safe',
  skipLowSample: false,
};
// Hard limit the user can never override: a leg must be >= HARD_MIN_P and < HARD_MAX_P.
export const HARD_MIN_P = 0.55;
export const HARD_MAX_P = 1;

const TARGETS = [2, 5, 10, 15];
const TARGET_MIN = 1.5;
const TARGET_MAX = 100;
export const MAX_LEGS_LIMIT = 50; // highest max legs a user can set
export const MAX_WINDOW_MS = 7 * 86400000; // longest custom window
const CUSTOM_BIG_LEGS = 40; // max legs for a custom target above 15 when max legs was left alone
const MAX_SHARED_LIMIT = 10; // highest max shared legs a user can set
const NONE = 'No qualifying combination today';
const NOTES: Record<number, string> = {
  2: 'About a coin flip.',
  5: 'Risky.',
  10: 'Long shot. Expect this to lose most days.',
  15: 'Long shot. Expect this to lose most days.',
};

const r2 = (x: number) => Math.round(x * 100) / 100;
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const oddsOf = (ls: DailyLeg[]) => ls.reduce((a, l) => a * (1 / l.probability), 1);
const probOf = (ls: DailyLeg[]) => ls.reduce((a, l) => a * l.probability, 1);
// Bookable odd for one leg: uses real quote if attached, otherwise fairOdds discounted by estMargin.
export function bookOddOf(l: DailyLeg, estMargin: number = DEFAULT_EST_MARGIN): { odd: number; real: boolean } {
  if (typeof l.bookOdds === 'number' && Number.isFinite(l.bookOdds) && l.bookOdds >= 1.02 && l.bookOdds <= 100) {
    return { odd: l.bookOdds, real: true };
  }
  const fair = l.probability > 0 ? 1 / l.probability : 1;
  const m = clamp(Number.isFinite(estMargin) ? estMargin : DEFAULT_EST_MARGIN, 0, 0.2);
  return { odd: Math.max(1.01, fair * (1 - m)), real: false };
}
const bookOddsOf = (ls: DailyLeg[], estMargin: number = DEFAULT_EST_MARGIN) => ls.reduce((a, l) => a * bookOddOf(l, estMargin).odd, 1);
const pricedCountOf = (ls: DailyLeg[]) => ls.filter((l) => typeof l.bookOdds === 'number' && Number.isFinite(l.bookOdds) && l.bookOdds >= 1.02).length;
export function confidenceOf(l: Pick<DailyLeg, 'sampleSize' | 'tier' | 'hasStrengths'>): { level: 'high' | 'medium' | 'low'; score: number; label: string } {
  const n = typeof l.sampleSize === 'number' && Number.isFinite(l.sampleSize) ? l.sampleSize : 10;
  const tierBonus = l.tier === 'A' ? 1 : l.tier === 'B' ? 0.82 : 0.65;
  const strBonus = l.hasStrengths ? 1 : 0.82;
  const sizeFactor = clamp(n / 18, 0.3, 1);
  const score = r2(sizeFactor * tierBonus * strBonus);
  if (n >= 12 && l.tier === 'A' && l.hasStrengths !== false) return { level: 'high', score, label: `High · ${n}g` };
  if (n >= 6 && l.tier !== 'C') return { level: 'medium', score, label: `Med · ${n}g` };
  return { level: 'low', score, label: typeof l.sampleSize === 'number' ? `Low · ${n}g` : 'Low' };
}
export function evOf(l: DailyLeg, estMargin: number = DEFAULT_EST_MARGIN): { ev: number; edgeVsDevig: number | null; real: boolean; odd: number } {
  const b = bookOddOf(l, estMargin);
  const ev = l.probability * b.odd - 1;
  const edgeVsDevig = typeof l.devigOdd === 'number' && l.devigOdd > 1 ? l.probability * l.devigOdd - 1 : null;
  return { ev, edgeVsDevig, real: b.real, odd: b.odd };
}
export function topSinglesOf(legs: DailyLeg[], rankMode: RankMode = 'safe', estMargin: number = DEFAULT_EST_MARGIN, limit = 5): DailyLeg[] {
  const sorted = [...legs].sort((a, b) => {
    if (rankMode === 'value') {
      const ea = evOf(a, estMargin);
      const eb = evOf(b, estMargin);
      // Real-priced quotes always outrank unpriced estimates in Value mode
      if (ea.real !== eb.real) return ea.real ? -1 : 1;
      const sa = (ea.edgeVsDevig ?? ea.ev) * (0.5 + 0.5 * confidenceOf(a).score);
      const sb = (eb.edgeVsDevig ?? eb.ev) * (0.5 + 0.5 * confidenceOf(b).score);
      return sb - sa || b.probability - a.probability;
    }
    return b.probability - a.probability || confidenceOf(b).score - confidenceOf(a).score || a.match.localeCompare(b.match);
  });
  return sorted.slice(0, limit);
}
const noteFor = (t: number) => NOTES[t] ?? (t <= 3 ? NOTES[2] : t <= 7 ? NOTES[5] : NOTES[10]);
// Identity of a leg across slips: home|away|label.
const legKey = (l: DailyLeg) => (l.home + '|' + l.away + '|' + l.label).trim().toLowerCase();

// Validates unknown input; every bad field falls back to its default.
export function normalizeFilters(raw?: unknown): DailyFilters {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const D = DEFAULT_FILTERS;
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  const strs = (v: unknown, ok: string[] | null, d: string[]) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && (!ok || ok.includes(x))) : d;
  let minP = clamp(num(r.minP, D.minP), HARD_MIN_P, 0.99);
  let maxP = clamp(num(r.maxP, D.maxP), HARD_MIN_P, 0.99);
  if (minP > maxP) [minP, maxP] = [maxP, minP];
  let drawMinP = clamp(num(r.drawMinP, DEFAULT_DRAW_MIN), HARD_DRAW_MIN, HARD_DRAW_MAX);
  let drawMaxP = clamp(num(r.drawMaxP, DEFAULT_DRAW_MAX), HARD_DRAW_MIN, HARD_DRAW_MAX);
  if (drawMinP > drawMaxP) [drawMinP, drawMaxP] = [drawMaxP, drawMinP];
  let dayOffsets = Array.isArray(r.dayOffsets)
    ? Array.from(new Set((r.dayOffsets as unknown[]).filter((x): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 6))).sort((a, b) => a - b)
    : [];
  if (dayOffsets.length === 0) dayOffsets = [r.day === 'tomorrow' ? 1 : 0];
  const t = num(r.targetOdds, 0);
  const target = t >= TARGET_MIN && t <= TARGET_MAX ? r2(t) : 0;
  const maxLegs = Math.round(clamp(num(r.maxLegs, D.maxLegs), 1, MAX_LEGS_LIMIT));
  // A custom target above 15 with no max legs given gets 40 legs; an explicit customMaxLegs (e.g. from an earlier pass) always wins.
  const customMaxLegs = Math.round(clamp(num(r.customMaxLegs, target > 15 && typeof r.maxLegs !== 'number' ? CUSTOM_BIG_LEGS : maxLegs), 1, MAX_LEGS_LIMIT));
  const maxShared = Math.round(clamp(num(r.maxShared, 0), 0, MAX_SHARED_LIMIT));
  // Custom window: both ends must parse, from < to and at most 7 days; otherwise the window is ignored.
  const iso = (v: unknown) => {
    if (typeof v !== 'string' || v.length > 40) return '';
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
  };
  let from = iso(r.from);
  let to = iso(r.to);
  if (!from || !to || Date.parse(to) <= Date.parse(from) || Date.parse(to) - Date.parse(from) > MAX_WINDOW_MS) { from = ''; to = ''; }
  return {
    minP,
    maxP,
    markets: strs(r.markets, ALL_MARKETS, [...ALL_MARKETS]),
    leagues: strs(r.leagues, null, []),
    day: dayOffsets.length === 1 && dayOffsets[0] === 1 ? 'tomorrow' : 'today',
    maxLegs,
    minLegOdds: clamp(num(r.minLegOdds, D.minLegOdds), 1, 20),
    fullStatsOnly: r.fullStatsOnly === true,
    targetOdds: target,
    onlyTarget: r.onlyTarget === true,
    dayOffsets,
    mixDays: r.mixDays === true,
    customMaxLegs,
    includeDraws: r.includeDraws === true,
    drawMinP,
    drawMaxP,
    maxShared,
    ouSide: r.ouSide === 'over' || r.ouSide === 'under' ? r.ouSide : 'all',
    estMargin: clamp(num(r.estMargin, DEFAULT_EST_MARGIN), 0, 0.15),
    strictTarget: r.strictTarget !== false,
    rankMode: r.rankMode === 'value' ? 'value' : 'safe',
    skipLowSample: r.skipLowSample === true,
    ...(from ? { from, to } : {}),
  };
}

// Day offsets (0 = today, 1 = tomorrow ...) of every calendar day, in the user's time zone, that the window [from, to) touches.
// Days before today are dropped; at most offset 7. tzMinutes = minutes east of UTC (the same value the route receives as tz).
export function windowOffsets(from: string, to: string, tzMinutes: number, now: number = Date.now()): number[] {
  const a = Date.parse(from);
  const b = Date.parse(to);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a || !Number.isFinite(tzMinutes)) return [];
  const idx = (ms: number) => Math.floor((ms + tzMinutes * 60000) / 86400000);
  const today = idx(now);
  const out: number[] = [];
  for (let o = Math.max(0, idx(a) - today); o <= Math.min(7, idx(b - 1) - today); o++) out.push(o);
  return out;
}

// Keeps legs inside the filter range (never outside the hard limit) and the custom window, one per match (the highest), sorted by probability descending.
function clean(legs: DailyLeg[], f: DailyFilters): DailyLeg[] {
  const lo = Math.max(f.minP, HARD_MIN_P);
  const wf = f.from ? Date.parse(f.from) : NaN;
  const wt = f.to ? Date.parse(f.to) : NaN;
  const best = new Map<string, DailyLeg>();
  for (const l of Array.isArray(legs) ? legs : []) {
    if (!l || typeof l.probability !== 'number' || !Number.isFinite(l.probability)) continue;
    if (l.probability < lo || l.probability > f.maxP || l.probability >= HARD_MAX_P) continue;
    if (!matchesOuSide(l.group, l.side, f.ouSide)) continue;
    if (f.skipLowSample && typeof l.sampleSize === 'number' && l.sampleSize < 6) continue;
    if (Number.isFinite(wf) && Number.isFinite(wt)) {
      const k = Date.parse(l.kickoff);
      if (!(k >= wf && k < wt)) continue;
    }
    const key = (l.home + '|' + l.away).trim().toLowerCase();
    const cur = best.get(key);
    if (!cur || l.probability > cur.probability) best.set(key, l);
  }
  const margin = f.estMargin ?? DEFAULT_EST_MARGIN;
  return Array.from(best.values()).sort((a, b) => {
    if (f.rankMode === 'value') {
      const ea = evOf(a, margin);
      const eb = evOf(b, margin);
      if (ea.real !== eb.real) return ea.real ? -1 : 1;
      const sa = (ea.edgeVsDevig ?? ea.ev) * (0.5 + 0.5 * confidenceOf(a).score);
      const sb = (eb.edgeVsDevig ?? eb.ev) * (0.5 + 0.5 * confidenceOf(b).score);
      return sb - sa || b.probability - a.probability;
    }
    return b.probability - a.probability || confidenceOf(b).score - confidenceOf(a).score || a.match.localeCompare(b.match) || a.label.localeCompare(b.label);
  });
}

// Same as clean() but for draw legs: the draw range (hard 0.20 to 0.50) instead of the normal range.
function cleanDraws(legs: DailyLeg[], f: DailyFilters): DailyLeg[] {
  const lo = clamp(f.drawMinP ?? DEFAULT_DRAW_MIN, HARD_DRAW_MIN, HARD_DRAW_MAX);
  const hi = clamp(f.drawMaxP ?? DEFAULT_DRAW_MAX, HARD_DRAW_MIN, HARD_DRAW_MAX);
  const wf = f.from ? Date.parse(f.from) : NaN;
  const wt = f.to ? Date.parse(f.to) : NaN;
  const best = new Map<string, DailyLeg>();
  for (const l of Array.isArray(legs) ? legs : []) {
    if (!l || typeof l.probability !== 'number' || !Number.isFinite(l.probability)) continue;
    if (l.probability < lo || l.probability > hi) continue;
    if (Number.isFinite(wf) && Number.isFinite(wt)) {
      const k = Date.parse(l.kickoff);
      if (!(k >= wf && k < wt)) continue;
    }
    const key = (l.home + '|' + l.away).trim().toLowerCase();
    const cur = best.get(key);
    if (!cur || l.probability > cur.probability) best.set(key, l);
  }
  return Array.from(best.values()).sort(
    (a, b) => b.probability - a.probability || a.match.localeCompare(b.match) || a.label.localeCompare(b.label),
  );
}

function greedyPick(pool: DailyLeg[], target: number, maxLegs: number, estMargin: number, lo: number, hi: number): { chosen: DailyLeg[]; odds: number } {
  const chosen: DailyLeg[] = [];
  let o = 1;
  for (const l of pool) {
    if (o >= target || chosen.length >= maxLegs) break;
    chosen.push(l);
    o *= bookOddOf(l, estMargin).odd;
  }
  if (o >= lo && o <= hi) return { chosen, odds: o };
  if (o > hi && chosen.length > 0) {
    // last leg overshot: swap it for the unused leg that lands closest to the target
    const lastOdd = bookOddOf(chosen[chosen.length - 1], estMargin).odd;
    const base = o / lastOdd;
    let bestLeg: DailyLeg | null = null;
    let bestGap = Infinity;
    for (const c of pool) {
      if (chosen.includes(c)) continue;
      const nextOdd = base * bookOddOf(c, estMargin).odd;
      if (nextOdd < lo || nextOdd > hi) continue;
      const gap = Math.abs(nextOdd - target);
      if (gap < bestGap) {
        bestGap = gap;
        bestLeg = c;
      }
    }
    if (bestLeg) {
      const swapped = [...chosen.slice(0, -1), bestLeg];
      return { chosen: swapped, odds: base * bookOddOf(bestLeg, estMargin).odd };
    }
  }
  return { chosen: [], odds: o };
}

function pick(pool: DailyLeg[], target: number, maxLegs: number, estMargin: number, strictTarget: boolean): DailyLeg[] {
  const lo = strictTarget ? target - 1e-6 : target * 0.85;
  const hi = strictTarget ? target * 1.35 : target * 1.25;
  const first = greedyPick(pool, target, maxLegs, estMargin, lo, hi);
  if (first.chosen.length > 0) return first.chosen;

  // If the first pass stopped at maxLegs below the target because it grabbed very short-odds legs first,
  // retry using only legs that can average the target within maxLegs (preserving safe/value order), then highest odds first.
  if (first.odds < lo && maxLegs >= 1 && pool.length > 0) {
    const minAvg = Math.pow(lo, 1 / maxLegs);
    const gePool = pool.filter((l) => bookOddOf(l, estMargin).odd >= minAvg - 1e-9);
    if (gePool.length > 0) {
      const second = greedyPick(gePool, target, maxLegs, estMargin, lo, hi);
      if (second.chosen.length > 0) return second.chosen;
    }
    const byOddDesc = [...pool].sort((a, b) => bookOddOf(b, estMargin).odd - bookOddOf(a, estMargin).odd || b.probability - a.probability);
    const third = greedyPick(byOddDesc, target, maxLegs, estMargin, lo, hi);
    if (third.chosen.length > 0) return third.chosen;
  }
  return [];
}

// About how many legs pick() needs to reach the target using bookable odds (real quote or estMargin haircut).
function legsNeeded(pool: DailyLeg[], target: number, f: DailyFilters): number {
  const margin = f.estMargin ?? DEFAULT_EST_MARGIN;
  const goal = Math.log(target);
  const fallbackOdd = Math.max(1.01, (1 / ((f.minP + f.maxP) / 2)) * (1 - margin));
  const avg = pool.length
    ? pool.reduce((a, l) => a + Math.log(bookOddOf(l, margin).odd), 0) / pool.length
    : Math.log(fallbackOdd);
  let sum = 0;
  for (let i = 0; i < pool.length; i++) {
    sum += Math.log(bookOddOf(pool[i], margin).odd);
    if (sum >= goal) return i + 1;
  }
  const step = avg > 0.005 ? avg : 0.08;
  return pool.length + Math.max(1, Math.ceil((goal - sum) / step));
}

// Local calendar date of a kickoff ('' when the kickoff cannot be read). Runs in the browser, so it is the user's own date.
function dayKey(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate());
}

// Pool a later slip may use: every unused leg, plus up to maxShared already-used legs (highest probability first, because `pool` is sorted descending).
function allowedPool(pool: DailyLeg[], used: Set<string>, maxShared: number): DailyLeg[] {
  let shared = 0;
  return pool.filter((l) => {
    if (!used.has(legKey(l))) return true;
    if (shared >= maxShared) return false;
    shared++;
    return true;
  });
}

// restricted = earlier slips removed legs from this pool, so a failure may be down to a lack of unused legs.
function slipFor(pool: DailyLeg[], target: number, f: DailyFilters, day?: string, custom?: boolean, restricted?: boolean): DailySlip {
  const cap = custom ? (f.customMaxLegs ?? f.maxLegs) : f.maxLegs;
  const margin = f.estMargin ?? DEFAULT_EST_MARGIN;
  const strict = f.strictTarget !== false;
  const chosen = pick(pool, target, cap, margin, strict);
  const tag = { ...(day !== undefined ? { day } : {}), ...(custom ? { custom: true } : {}) };
  if (chosen.length === 0) {
    const n = pool.length;
    const m = legsNeeded(pool, target, f);
    const unused = restricted && n < m ? `Not enough unused legs (found ${n}, need about ${m}).` : '';
    let note = unused ? `${NONE}. ${unused}` : n < m ? `${NONE}. Need about ${m} legs at ~${Math.round(margin * 100)}% bookie margin (found ${n}).` : NONE;
    if (custom) {
      note = 'No qualifying combination. ' + (unused || (n < m
        ? `Not enough qualifying legs (found ${n}, need about ${m} at bookable odds).`
        : cap < m
          ? `Max legs is too low (limit ${cap}, need about ${m} at bookable odds).`
          : strict
            ? 'No mix of legs lands between 100% and 135% of the target.'
            : 'No mix of legs lands within -15% to +25% of the target.'));
    }
    return { target, legs: [], odds: 0, bookOdds: 0, pricedCount: 0, probability: 0, note, ...tag };
  }
  const ts = chosen.map((l) => Date.parse(l.kickoff)).filter((x) => Number.isFinite(x));
  const range = ts.length ? { from: new Date(Math.min(...ts)).toISOString(), to: new Date(Math.max(...ts)).toISOString() } : {};
  return {
    target,
    legs: chosen,
    odds: r2(oddsOf(chosen)),
    bookOdds: r2(bookOddsOf(chosen, margin)),
    pricedCount: pricedCountOf(chosen),
    probability: r4(probOf(chosen)),
    note: noteFor(target),
    ...range,
    ...tag,
  };
}

export function buildSlips(legs: DailyLeg[], filters?: DailyFilters): DailySlip[] {
  const f = normalizeFilters(filters);
  const pool = clean(legs, f);
  const t = f.targetOdds;
  const extra = t > 0 && !TARGETS.includes(t);
  // 'Target ~X' is the extra card; 'Only my target' replaces the four fixed cards with it.
  const targets = t > 0 && f.onlyTarget ? [t] : extra ? [...TARGETS, t] : TARGETS;
  let groups: { day?: string; pool: DailyLeg[] }[] = [{ pool }];
  if (!f.mixDays && (f.dayOffsets.length > 1 || f.from)) {
    // Mix OFF over several days, or inside a custom window: one set of slips per calendar day.
    const by = new Map<string, DailyLeg[]>();
    for (const l of pool) {
      const k = dayKey(l.kickoff);
      by.set(k, [...(by.get(k) ?? []), l]);
    }
    groups = Array.from(by.keys()).sort().map((k) => ({ day: k, pool: by.get(k) ?? [] }));
    if (groups.length === 0) groups = [{ pool }];
  }
  // Slips are built in order (2, 5, 10, 15, then the custom target). Each later slip skips legs earlier slips used, except up to maxShared of them.
  return groups.flatMap((g) => {
    const used = new Set<string>();
    const done: { target: number; keys: Set<string> }[] = [];
    return targets.map((target): DailySlip => {
      const ok = allowedPool(g.pool, used, f.maxShared ?? 0);
      const s = slipFor(ok, target, f, g.day, t > 0 && target === t && (f.onlyTarget || extra), ok.length < g.pool.length);
      const sharedWith = done
        .map((d) => ({ target: d.target, count: s.legs.filter((l) => d.keys.has(legKey(l))).length }))
        .filter((x) => x.count > 0);
      s.legs.forEach((l) => used.add(legKey(l)));
      done.push({ target, keys: new Set(s.legs.map(legKey)) });
      return { ...s, sharedWith };
    });
  });
}

// Draw slips: ONE slip per day (or one for everything when days are mixed) that lists every draw leg found, with the total odds. Works with a single draw. No target, no leg cap.
// Draw legs have their own pool, so they never share legs with the normal slips.
export function buildDrawSlips(legs: DailyLeg[], filters?: DailyFilters): DailySlip[] {
  const f = normalizeFilters(filters);
  const pool = cleanDraws(legs, f);
  if (pool.length === 0) return [];
  const slip = (ls: DailyLeg[], day?: string): DailySlip => {
    const sorted = [...ls].sort((a, b) => (Date.parse(a.kickoff) || 0) - (Date.parse(b.kickoff) || 0));
    const ts = sorted.map((l) => Date.parse(l.kickoff)).filter((x) => Number.isFinite(x));
    const range = ts.length ? { from: new Date(Math.min(...ts)).toISOString(), to: new Date(Math.max(...ts)).toISOString() } : {};
    return { target: 0, legs: sorted, odds: r2(oddsOf(sorted)), probability: r4(probOf(sorted)), note: DRAW_NOTE, sharedWith: [], ...range, ...(day !== undefined ? { day } : {}) };
  };
  if (!f.mixDays && (f.dayOffsets.length > 1 || f.from)) {
    const by = new Map<string, DailyLeg[]>();
    for (const l of pool) { const k = dayKey(l.kickoff); by.set(k, [...(by.get(k) ?? []), l]); }
    return Array.from(by.keys()).sort().map((k) => slip(by.get(k) ?? [], k));
  }
  return [slip(pool)];
}
