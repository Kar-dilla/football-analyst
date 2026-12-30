import { getCompetition } from '@/lib/registry';
import { loadMatchData } from '@/lib/orchestrate';
import { parseQuery } from '@/lib/parse';
import { expectedGoals, goalsRhoFor, goalsSpreadFor } from '@/lib/models/goals';
import { scoreGrid } from '@/lib/models/poisson';
import { liveDataQualityOf, matchTempo, pressure } from '@/lib/pressure';
import type { LiveDataQuality, LiveTempo } from '@/lib/pressure';
import type { AllowedRange } from '@/lib/best';
import type { TeamLive } from '@/lib/livefeed';
import type { ParsedQuery } from '@/lib/types';
import { effectiveRefereeCardsPerGame } from '@/lib/referee';

const PRESSURE_MAX = 0.15;
const CORNERS_SPREAD = 0.20;
const CARDS_SPREAD = 0.28;
const DEFAULT_MIN_FAIR = 1.10;
const AVG_FOULS_PER_MATCH = 22;

export interface LiveState {
  minute: number;
  homeGoals: number;
  awayGoals: number;
  homeReds: number;
  awayReds: number;
  corners?: number;
  yellows?: number;
  stats?: { home: TeamLive; away: TeamLive };
}

export interface LiveItem {
  label: string;
  group: string;
  probability: number;
  fairOdds: number;
  market?: string;
  side?: string;
  line?: number;
}

// candidates = every priced item before any filtering (only when livePicks is called with opts.all).
export interface LiveResult {
  top: LiveItem[];
  mine: LiveItem | null;
  basis: string;
  note: string;
  modelVersion: 'live-v3';
  pressure?: { tilt: number; weight: number; shareHome: number };
  tempo?: LiveTempo;
  dataQuality?: LiveDataQuality;
  estAddedMin?: number;
  sampleSize?: number;
  tier?: string;
  hasStrengths?: boolean;
  candidates?: LiveItem[];
}

type Test = (h: number, a: number) => boolean;
const fair = (p: number): number => (p > 0 ? Math.round(100 / p) / 100 : 0);
const mk = (label: string, group: string, p: number, market?: string, side?: string, line?: number): LiveItem => ({
  label,
  group,
  probability: p,
  fairOdds: fair(p),
  ...(market ? { market } : {}),
  ...(side ? { side } : {}),
  ...(typeof line === 'number' ? { line } : {}),
});
const whole = (v: unknown, lo: number, hi: number): boolean => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
const signed = (x: number): string => (x > 0 ? '+' + x : String(x));

// Corners and yellow cards: Poisson on what is left, pooled with actual pace (+ fouls tempo for cards).
type Pace = { mean: number; n: number };
interface Counter { name: string; group: string; market: string; max: number; spread: number; c: Pace | null }
const inb = (v: number, lo: number, hi: number): boolean => Number.isFinite(v) && v >= lo && v <= hi;
const firstIn = (vs: number[], lo: number, hi: number): number | null => vs.find((v) => inb(v, lo, hi)) ?? null;
const share = (m: number, h1: number): number => Math.min(m <= 45 ? (h1 * m) / 45 : h1 + ((1 - h1) * (m - 45)) / 45, 0.98);
const pcdf = (k: number, l: number): number => {
  if (k < 0) return 0;
  let t = Math.exp(-l);
  let s = t;
  for (let i = 1; i <= k; i++) { t *= l / i; s += t; }
  return Math.min(1, s);
};
const mixtureWeights = (spread: number): Array<[number, number]> => {
  const sp = Math.min(Math.max(spread, 0), 0.9);
  return sp > 0 ? [[1 - sp, 0.25], [1, 0.5], [1 + sp, 0.25]] : [[1, 1]];
};
export function mixOverP(c: Pace, L: number, spread: number): number {
  const k = Math.floor(L - c.n);
  let p = 0;
  for (const [s, w] of mixtureWeights(spread)) {
    p += w * (1 - pcdf(k, c.mean * s));
  }
  return Math.min(1, Math.max(0, p));
}
export function mixUnderP(c: Pace, L: number, spread: number): number {
  const k = Math.ceil(L - c.n) - 1;
  let p = 0;
  for (const [s, w] of mixtureWeights(spread)) {
    p += w * pcdf(k, c.mean * s);
  }
  return Math.min(1, Math.max(0, p));
}
// Overdispersed 3-point Poisson mixture with safe Dixon-Coles adjustment, normalized to sum to 1.
export function liveScoreGrid(rh: number, ra: number, spread: number, rho: number, maxGoals = 10): number[][] {
  const lh = Math.max(0, rh);
  const la = Math.max(0, ra);
  let out: number[][] = [];
  for (const [s, w] of mixtureWeights(spread)) {
    const g = scoreGrid(lh * s, la * s, maxGoals);
    if (out.length === 0) out = g.map((row) => row.map(() => 0));
    for (let h = 0; h < g.length; h++) {
      for (let a = 0; a < g[h].length; a++) out[h][a] += w * g[h][a];
    }
  }
  const f: Record<string, number> = {
    '0,0': Math.max(0, 1 - lh * la * rho),
    '0,1': Math.max(0, 1 + lh * rho),
    '1,0': Math.max(0, 1 + la * rho),
    '1,1': Math.max(0, 1 - rho),
  };
  let sum = 0;
  const adj = out.map((row, h) => row.map((v, a) => {
    const x = Math.max(0, v * (f[h + ',' + a] ?? 1));
    sum += x;
    return x;
  }));
  if (!(sum > 0) || !Number.isFinite(sum)) return scoreGrid(lh, la, maxGoals);
  return adj.map((row) => row.map((v) => v / sum));
}
const mkCounter = (
  name: string,
  group: string,
  market: string,
  mu: number | null,
  n: number | undefined,
  m: number,
  h1: number,
  a: number,
  max: number,
  spread: number,
  paceMult = 1,
): Counter => {
  if (mu === null || n === undefined) return { name, group, market, max, spread, c: null };
  const f = share(m, h1);
  return { name, group, market, max, spread, c: { mean: Math.max(0.05, mu * ((a + n) / (a + mu * f)) * (1 - f) * paceMult), n } };
};

// Realistic effective remaining goal-share incorporating late-game goal clustering and estimated stoppage time.
function remainingGoalShare(minute: number, totalGoals: number, totalReds: number): { rem: number; estAddedMin: number } {
  // Estimate 2H stoppage time from goals/reds (typical EPL/major league ~4-5 min base + events).
  const estAddedMin = Math.min(12, Math.max(3, Math.round(4 + 0.5 * totalGoals + 0.8 * totalReds)));
  const effectiveEnd = 90 + estAddedMin;

  // Empirical cumulative goal curve:
  // 0-45': ~44% of goals (slight ramp after 30')
  // 45-75': ~31% of goals
  // 75-end: ~25% of goals (late desperation + stoppage time spike)
  const m = Math.max(0, Math.min(minute, effectiveEnd));
  let cum: number;
  if (m <= 45) {
    cum = 0.44 * (m / 45);
  } else if (m <= 75) {
    cum = 0.44 + 0.31 * ((m - 45) / 30);
  } else {
    const tailLen = Math.max(1, effectiveEnd - 75);
    cum = 0.75 + 0.25 * Math.min(1, (m - 75) / tailLen);
  }

  return { rem: Math.max(1 - cum, 0.025), estAddedMin };
}

// Maps a parsed bet to a test on the final score, or null when live mode cannot price it.
const testFor = (q: ParsedQuery): Test | null => {
  const s = q.side;
  const L = q.line;
  if (q.market === 'goals_ou' && typeof L === 'number' && (s === 'over' || s === 'under')) return s === 'over' ? (h, a) => h + a > L : (h, a) => h + a < L;
  if (q.market === 'btts') return s === 'yes' ? (h, a) => h > 0 && a > 0 : (h, a) => h === 0 || a === 0;
  if (q.market === '1x2' && (s === '1' || s === 'X' || s === '2')) return s === '1' ? (h, a) => h > a : s === 'X' ? (h, a) => h === a : (h, a) => a > h;
  if (q.market === 'double_chance' && (s === '1X' || s === 'X2' || s === '12')) return s === '1X' ? (h, a) => h >= a : s === 'X2' ? (h, a) => a >= h : (h, a) => h !== a;
  return null;
};

// opts.extra: also price handicap (on the final score) and 1st half double chance (only up to minute 41).
export async function livePicks(
  match: string,
  competitionId: string,
  state: LiveState,
  mine?: string,
  allowedGoals?: AllowedRange,
  maxProbability?: number,
  minFairOdds?: number,
  opts?: { all?: boolean; skipNews?: boolean; extra?: boolean },
): Promise<LiveResult> {
  const parts = String(match || '').trim().split(/\s+(?:vs\.?|v|-)\s+/i).map((x) => x.trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error('NO_DATA: Type the match as "Team A vs Team B".');
  const home = parts[0];
  const away = parts[1];
  const competition = getCompetition(competitionId);
  if (!competition) throw new Error('LEAGUE_NOT_FOUND');
  if (
    !state ||
    !whole(state.minute, 1, 120) ||
    !whole(state.homeGoals, 0, 20) ||
    !whole(state.awayGoals, 0, 20) ||
    !whole(state.homeReds, 0, 4) ||
    !whole(state.awayReds, 0, 4) ||
    !(state.corners === undefined || whole(state.corners, 0, 40)) ||
    !(state.yellows === undefined || whole(state.yellows, 0, 20))
  ) {
    throw new Error('NO_DATA: Check the minute, score, red cards, corners and yellow cards.');
  }

  const { minute, homeGoals, awayGoals, homeReds, awayReds } = state;
  const minFair = Math.min(3, Math.max(1.01, typeof minFairOdds === 'number' && Number.isFinite(minFairOdds) ? minFairOdds : DEFAULT_MIN_FAIR));

  const q0: ParsedQuery = { home, away, market: 'goals_ou', side: 'over', line: 2.5, competitionId: competition.id, raw: match };
  const data = await loadMatchData(q0, competition, { skipNews: opts?.skipNews });
  const e = expectedGoals(data);
  if (!e) throw new Error('NO_DATA: not enough stats to price this match');

  const preTotal = e.lh + e.la;
  const { rem, estAddedMin } = remainingGoalShare(minute, homeGoals + awayGoals, homeReds + awayReds);
  let rh = e.lh * rem;
  let ra = e.la * rem;

  // Score-state adjustment: trailing teams push harder, leading teams sit slightly deeper.
  const d = homeGoals - awayGoals;
  const k = Math.min(Math.abs(d), 2);
  if (d < 0) { rh *= 1 + 0.07 * k; ra *= 1 - 0.04 * k; }
  if (d > 0) { ra *= 1 + 0.07 * k; rh *= 1 - 0.04 * k; }

  // Context-aware red-card effect: larger early when teams still play open, gentler very late.
  const redScale = Math.max(0.45, Math.min(1, rem / 0.55));
  const homeDown = Math.min(homeReds, 2);
  const awayDown = Math.min(awayReds, 2);
  const hasRed = homeDown > 0 || awayDown > 0;
  if (homeDown > 0) {
    rh *= Math.pow(1 - 0.25 * redScale, homeDown);
    ra *= Math.pow(1 + 0.20 * redScale, homeDown);
  }
  if (awayDown > 0) {
    ra *= Math.pow(1 - 0.25 * redScale, awayDown);
    rh *= Math.pow(1 + 0.20 * redScale, awayDown);
  }

  // Total match tempo from live shots & shots on target (damped during red cards or 2+ goal games to avoid double-counting).
  const rawTempo = state.stats ? matchTempo(state.stats.home, state.stats.away, minute, preTotal) : null;
  let tempo: LiveTempo | null = null;
  if (rawTempo) {
    const tempoDamp = hasRed || Math.abs(d) >= 2 ? 0.65 : 1;
    const effMult = Math.round((1 + (rawTempo.multiplier - 1) * tempoDamp) * 1000) / 1000;
    tempo = { ...rawTempo, multiplier: effMult };
    rh *= effMult;
    ra *= effMult;
  }

  // Directional pressure tilt from shots, corners & possession (damped after red cards to avoid double-counting).
  const pres = state.stats ? pressure(state.stats.home, state.stats.away, minute) : null;
  if (pres) {
    const presDamp = hasRed ? 0.55 : 1;
    const shift = PRESSURE_MAX * pres.tilt * pres.weight * presDamp;
    rh *= 1 + shift;
    ra *= 1 - shift;
  }

  const dataQuality: LiveDataQuality = liveDataQualityOf(state.stats);
  const goalSpread = goalsSpreadFor(data);
  const baseRho = goalsRhoFor(data);
  const grid = liveScoreGrid(rh, ra, goalSpread, baseRho * Math.min(1, rem / 0.5), 10);
  const pr = (t: Test): number => {
    let s = 0;
    for (let x = 0; x < grid.length; x++) {
      for (let y = 0; y < grid[x].length; y++) {
        if (t(homeGoals + x, awayGoals + y)) s += grid[x][y];
      }
    }
    return Math.min(1, s);
  };

  // Pre-match full-match means for corners and cards (+ live fouls pace for yellows).
  const m = Math.min(minute, 90);
  const tc = data.home && data.away ? (data.home.cornersFor + data.home.cornersAgainst + data.away.cornersFor + data.away.cornersAgainst) / 2 : 0;
  const cardSrc = [
    data.home && data.away ? data.home.cardsFor + data.away.cardsFor : 0,
    data.referee ? effectiveRefereeCardsPerGame(data.referee, data.leagueAvg.cards) : 0,
  ].filter((v) => inb(v, 1, 10));
  const muC = firstIn([tc, data.leagueAvg.corners], 4, 20);
  const muY = firstIn([cardSrc.length ? cardSrc.reduce((x, y) => x + y, 0) / cardSrc.length : 0, data.leagueAvg.cards], 1, 10);

  // If fouls are available, gently tilt remaining cards up/down for chippy vs clean matches.
  let cardsPaceMult = 1;
  const hf = state.stats?.home.fouls;
  const af = state.stats?.away.fouls;
  if (typeof hf === 'number' && typeof af === 'number' && m >= 15) {
    const fElapsed = share(m, 0.46);
    const expectedFouls = AVG_FOULS_PER_MATCH * fElapsed;
    const rawFoulMult = (hf + af + 8) / (expectedFouls + 8);
    cardsPaceMult = Math.min(1.22, Math.max(0.84, rawFoulMult));
  }
  // Close 1-goal games in the final 30 minutes tend to produce slightly more tactical fouls & cards.
  if (m >= 60 && Math.abs(d) <= 1) cardsPaceMult = Math.min(1.28, cardsPaceMult * 1.07);

  const counters: Record<string, Counter> = {
    corners_ou: mkCounter('corners', 'corners', 'corners_ou', muC, state.corners, m, 0.47, 40, 24, CORNERS_SPREAD),
    cards_ou: mkCounter('yellow cards', 'cards', 'cards_ou', muY, state.yellows, m, 0.42, 25, 12, CARDS_SPREAD, cardsPaceMult),
  };

  const cands: LiveItem[] = [];
  const add = (label: string, group: string, t: Test, market?: string, side?: string, line?: number) => {
    cands.push(mk(label, group, pr(t), market, side, line));
  };

  for (let L = 0.5; L <= 5.5; L += 1) {
    if (!allowedGoals || (L >= allowedGoals.overMin && L <= allowedGoals.overMax)) {
      add('Over ' + L + ' goals', 'goals', (h, a) => h + a > L, 'goals_ou', 'over', L);
    }
    if (!allowedGoals || (L >= allowedGoals.underMin && L <= allowedGoals.underMax)) {
      add('Under ' + L + ' goals', 'goals', (h, a) => h + a < L, 'goals_ou', 'under', L);
    }
  }
  add('Both teams to score: Yes', 'btts', (h, a) => h > 0 && a > 0, 'btts', 'yes');
  add('Both teams to score: No', 'btts', (h, a) => h === 0 || a === 0, 'btts', 'no');
  add(home + ' win', 'result', (h, a) => h > a, '1x2', '1');
  add('Draw', 'result', (h, a) => h === a, '1x2', 'X');
  add(away + ' win', 'result', (h, a) => a > h, '1x2', '2');
  add(home + ' or draw', 'doublechance', (h, a) => h >= a, 'double_chance', '1X');
  add(away + ' or draw', 'doublechance', (h, a) => a >= h, 'double_chance', 'X2');
  add(home + ' or ' + away + ' (no draw)', 'doublechance', (h, a) => h !== a, 'double_chance', '12');

  const g00 = grid[0][0];
  const tot = rh + ra || 1;
  cands.push(mk('Next goal: ' + home, 'nextgoal', ((1 - g00) * rh) / tot));
  cands.push(mk('Next goal: ' + away, 'nextgoal', ((1 - g00) * ra) / tot));
  cands.push(mk('No more goals', 'nextgoal', g00));

  for (const ct of Object.values(counters)) {
    const pace = ct.c;
    if (!pace) continue;
    for (let L = 0.5; L <= ct.max; L += 1) {
      cands.push(mk('Over ' + L + ' ' + ct.name, ct.group, mixOverP(pace, L, ct.spread), ct.market, 'over', L));
      cands.push(mk('Under ' + L + ' ' + ct.name, ct.group, mixUnderP(pace, L, ct.spread), ct.market, 'under', L));
    }
  }

  // Extra markets (opts.extra only)
  if (opts?.extra) {
    try {
      for (const L of [-2.5, -1.5, 1.5, 2.5]) {
        add(home + ' ' + signed(L), 'handicap', (h, a) => h + L > a, 'handicap', '1', L);
        add(away + ' ' + signed(-L), 'handicap', (h, a) => h + L < a, 'handicap', '2', L);
      }
      if (minute <= 41) {
        const ratio = Math.min(1, (0.44 * (45 - minute)) / 45 / rem);
        const g1 = liveScoreGrid(rh * ratio, ra * ratio, goalSpread, baseRho * Math.min(1, (rem * ratio) / 0.5), 10);
        const pr1 = (t: Test): number => {
          let s = 0;
          for (let x = 0; x < g1.length; x++) {
            for (let y = 0; y < g1[x].length; y++) {
              if (t(homeGoals + x, awayGoals + y)) s += g1[x][y];
            }
          }
          return Math.min(1, s);
        };
        cands.push(mk(home + ' or draw (1st half)', 'fhdc', pr1((h, a) => h >= a), 'fh_double_chance', '1X'));
        cands.push(mk(away + ' or draw (1st half)', 'fhdc', pr1((h, a) => a >= h), 'fh_double_chance', 'X2'));
      }
    } catch {
      // extra markets are optional
    }
  }

  // Keep only the best candidate of each group, drop decided, weak and low-paying ones.
  const best = new Map<string, LiveItem>();
  for (const c of cands) {
    if (c.probability >= 0.995 || c.probability < 0.55) continue;
    if (c.fairOdds < minFair) continue;
    if (maxProbability !== undefined && c.probability > maxProbability) continue;
    const cur = best.get(c.group);
    if (!cur || c.probability > cur.probability) best.set(c.group, c);
  }
  const top = Array.from(best.values()).sort((a, b) => b.probability - a.probability).slice(0, 3);
  for (const g of ['corners', 'cards']) {
    const x = best.get(g);
    if (x && !top.includes(x)) top.push(x);
  }

  // The user's own bet, priced from the same grid (or the corners/cards pace).
  let mineItem: LiveItem | null = null;
  const label = typeof mine === 'string' ? mine.trim() : '';
  if (label) {
    try {
      const q = await parseQuery(home + ' vs ' + away + ' ' + label);
      const t = testFor(q);
      const ct = counters[q.market];
      if (t) mineItem = mk(label, q.market, pr(t), q.market, q.side, q.line);
      else if (ct && ct.c && typeof q.line === 'number' && (q.side === 'over' || q.side === 'under')) {
        mineItem = mk(label, q.market, q.side === 'over' ? mixOverP(ct.c, q.line, ct.spread) : mixUnderP(ct.c, q.line, ct.spread), q.market, q.side, q.line);
      }
    } catch {
      mineItem = null;
    }
  }

  const sampleSize = data.home && data.away ? Math.min(data.home.games, data.away.games) : 0;
  const mineMiss = label && !mineItem ? ' Your bet could not be priced in live mode (goals, BTTS, result, double chance, corners and yellow cards only).' : '';
  const noCount = Object.values(counters).filter((x) => !x.c).map((x) => x.name);
  const noCountNote = noCount.length ? ' No ' + noCount.join(' or ') + ' picks (missing stats or count).' : '';

  const typed =
    (muC !== null && state.corners !== undefined ? ', corners ' + state.corners : '') +
    (muY !== null && state.yellows !== undefined ? ', yellows ' + state.yellows : '');
  const exp = [muC !== null ? 'corners ' + muC.toFixed(1) : '', muY !== null ? 'yellows ' + muY.toFixed(1) : ''].filter(Boolean).join(', ');
  const tempoNote = tempo
    ? ` · Tempo ${tempo.multiplier >= 1.12 ? 'HIGH' : tempo.multiplier <= 0.88 ? 'LOW' : 'normal'} (${tempo.sotTotal} SoT / ${tempo.shotsTotal} shots, ×${tempo.multiplier.toFixed(2)})`
    : ' · Tempo: no live shot stats';
  const base =
    `Pre-match xG: ${home} ${e.lh.toFixed(2)}, ${away} ${e.la.toFixed(2)} (${data.home ? data.home.games : 0}/${data.away ? data.away.games : 0}g)` +
    ` · Min ${minute} (+~${estAddedMin}' est.), score ${homeGoals}-${awayGoals}, reds ${homeReds}-${awayReds}${typed}` +
    (exp ? ` · Exp. ${exp}` : '');
  const basis =
    base +
    tempoNote +
    (pres ? ` · Pressure: ${home} ${Math.round(50 + 50 * pres.tilt)}%` : '') +
    ` · Min fair odds ${minFair.toFixed(2)}`;
  const note =
    'Live v3 uses pre-match stats + live shots/SoT tempo, pressure, fouls pace, and estimated stoppage time. Real-time sportsbook odds are not streamed free — compare our fair odd against your bookmaker (live margin is usually 7–10%).' +
    (dataQuality === 'none' ? ' No live shot stats from ESPN for this match — be cautious.' : '') +
    (top.length ? '' : ' No live pick reaches 55% within your allowed lines.') +
    (!top.length && minFair > 1.01 ? ' Picks below the minimum fair odds are hidden.' : '') +
    noCountNote +
    mineMiss;

  return {
    top,
    mine: mineItem,
    basis,
    note,
    modelVersion: 'live-v3',
    ...(pres ? { pressure: pres } : {}),
    ...(tempo ? { tempo } : {}),
    dataQuality,
    estAddedMin,
    sampleSize,
    tier: competition.tier,
    hasStrengths: Boolean(data.strengths),
    ...(opts?.all ? { candidates: cands } : {}),
  };
}
