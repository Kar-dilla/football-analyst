import { getOrSet } from '@/lib/cache';
import type { Price } from '@/lib/pricesClient';

const BASE = 'https://v3.football.api-sports.io';
const MIN = 60_000;

interface Fx { fixture?: { id?: number }; teams?: { home?: { name?: string }; away?: { name?: string } } }
interface Bet { name?: string; values?: { value?: string; odd?: string }[] }
interface Book { name?: string; bets?: Bet[] }
interface OddsItem { bookmakers?: Book[] }

const MAX_DAILY_ODDS_CALLS = 45; // protect API-Football's 100 req/day free tier (shared with events/lineups)
const oddsQuota = new Map<string, number>();

function takeQuota(): boolean {
  const today = new Date().toISOString().slice(0, 10);
  const used = oddsQuota.get(today) ?? 0;
  if (used >= MAX_DAILY_ODDS_CALLS) return false;
  if (oddsQuota.size > 4) oddsQuota.clear();
  oddsQuota.set(today, used + 1);
  return true;
}

async function api(path: string): Promise<unknown[]> {
  const key = process.env.API_FOOTBALL_KEY;
  if (!key) throw new Error('API_FOOTBALL_KEY missing');
  if (!takeQuota()) throw new Error('Daily odds quota reached');
  const res = await fetch(BASE + path, { headers: { 'x-apisports-key': key }, cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const j = (await res.json()) as { errors?: unknown; response?: unknown };
  const e = j.errors;
  if (Array.isArray(e) ? e.length > 0 : !!e && typeof e === 'object' && Object.keys(e).length > 0) throw new Error('API-Football errors');
  return Array.isArray(j.response) ? j.response : [];
}

const STOP = new Set(['fc', 'cf', 'afc', 'sc', 'ac', 'fk', 'sk', 'bk', 'if', 'cd', 'ud', 'sd', 'club', 'the', 'de', 'da', 'do', 'la', 'el']);

const norm = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

const toks = (s: string) => norm(s).split(' ').filter((t) => t && !STOP.has(t));

// Stricter team name matcher: exact match beats subset, avoids false positives like "Man" or "Inter"
function matchScore(a: string, b: string): number {
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return 0;
  if (na === nb) return 100;
  const x = toks(a);
  const y = toks(b);
  if (!x.length || !y.length) return 0;
  const sx = x.join(' ');
  const sy = y.join(' ');
  if (sx === sy) return 95;

  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  // Require every token of the shorter name to match a distinct token of the longer name
  const used = new Set<number>();
  let exactHits = 0;
  for (const t of s) {
    let idx = l.findIndex((u, i) => !used.has(i) && u === t);
    if (idx !== -1) {
      used.add(idx);
      exactHits++;
      continue;
    }
    if (t.length >= 4) {
      idx = l.findIndex((u, i) => !used.has(i) && u.length >= 4 && (u.startsWith(t) || t.startsWith(u)));
      if (idx !== -1) {
        used.add(idx);
        continue;
      }
    }
    return 0;
  }
  // Reject partial matches that only matched a very generic word (e.g. "united" / "city" / "real")
  const generic = new Set(['united', 'city', 'real', 'sporting', 'atletico', 'athletic', 'inter', 'rovers', 'town', 'wanderers']);
  if (s.length === 1 && l.length > 1 && generic.has(s[0])) return 0;
  return exactHits === s.length ? 80 - (l.length - s.length) * 5 : 65 - (l.length - s.length) * 5;
}

const day = (d: Date) => d.toISOString().slice(0, 10);

// Free plan only serves fixtures from yesterday to tomorrow, so other dates are skipped (no call, no quota).
export async function findFixtureId(home: string, away: string, kickoff?: string): Promise<number | null> {
  const now = Date.now();
  const ok = new Set([-1, 0, 1].map((o) => day(new Date(now + o * 86400000))));
  let dates = Array.from(ok);
  if (kickoff) {
    const t = Date.parse(kickoff);
    if (!Number.isFinite(t)) return null;
    dates = [day(new Date(t))].filter((d) => ok.has(d));
  }
  for (const d of dates) {
    const list = await getOrSet<Fx[]>('odds:fx:' + d, 60 * MIN, async () => (await api('/fixtures?date=' + d)) as Fx[]);
    let bestId: number | null = null;
    let bestScore = 0;
    for (const f of list) {
      const sh = matchScore(f.teams?.home?.name ?? '', home);
      const sa = matchScore(f.teams?.away?.name ?? '', away);
      if (sh > 0 && sa > 0) {
        const total = sh + sa;
        if (total > bestScore && typeof f.fixture?.id === 'number') {
          bestScore = total;
          bestId = f.fixture.id;
        }
      }
    }
    if (bestId !== null && bestScore >= 130) return bestId;
  }
  return null;
}

export function getBookmakers(id: number): Promise<Book[]> {
  return getOrSet<Book[]>('odds:bm:' + id, 30 * MIN, async () => {
    const r = (await api('/odds?fixture=' + id)) as OddsItem[];
    return r[0]?.bookmakers ?? [];
  });
}

// Normalized aliases for API-Football bet names
const MK_ALIASES: Record<string, string[]> = {
  goals_ou: ['goals over/under', 'goals over under'],
  btts: ['both teams score', 'both teams to score'],
  '1x2': ['match winner', 'fulltime result', '1x2'],
  double_chance: ['double chance'],
  fh_goals_ou: ['goals over/under first half', 'goals over/under - first half', 'first half goals over/under'],
  sh_goals_ou: ['goals over/under - second half', 'goals over/under second half', 'second half goals over/under'],
  corners_ou: ['corners over under', 'corners over/under', 'total corners'],
  cards_ou: ['cards over/under', 'cards over under', 'total cards'],
  handicap: ['asian handicap'],
  fh_double_chance: ['double chance - first half', 'double chance first half'],
  sh_double_chance: ['double chance - second half', 'double chance second half'],
};

const SIDE: Record<string, string[]> = {
  '1': ['home', '1'],
  X: ['draw', 'x'],
  '2': ['away', '2'],
  '1X': ['home/draw', '1x'],
  '12': ['home/away', '12'],
  X2: ['draw/away', 'x2'],
  yes: ['yes'],
  no: ['no'],
};

function matchesValue(market: string, rawVal: string, side: string, line?: number): boolean {
  const m = rawVal.trim().toLowerCase().replace(/\s+/g, ' ');
  if (side === 'over' || side === 'under') {
    if (typeof line !== 'number' || !Number.isFinite(line)) return false;
    const match = /^(over|under)\s+([0-9]+(?:\.[0-9]+)?)$/.exec(m);
    if (!match) return false;
    return match[1] === side && Math.abs(Number(match[2]) - line) < 1e-6;
  }
  if (market === 'handicap') {
    if (typeof line !== 'number' || !Number.isFinite(line)) return false;
    // In this app, line is always the HOME handicap. Away handicap is -line.
    const wantSide = side === '1' ? 'home' : 'away';
    const wantLine = side === '1' ? line : -line;
    const match = /^(home|away)\s+([+-]?[0-9]+(?:\.[0-9]+)?)$/.exec(m);
    if (!match) return false;
    return match[1] === wantSide && Math.abs(Number(match[2]) - wantLine) < 1e-6;
  }
  const allowed = SIDE[side];
  return !!allowed && allowed.includes(m);
}

function medianOf(nums: number[]): number {
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function complementSides(side: string): string[] {
  if (side === 'over') return ['under'];
  if (side === 'under') return ['over'];
  if (side === 'yes') return ['no'];
  if (side === 'no') return ['yes'];
  if (side === '1') return ['X', '2'];
  if (side === 'X') return ['1', '2'];
  if (side === '2') return ['1', 'X'];
  return [];
}

function devigForBet(market: string, bet: Bet, targetSide: string, targetOdd: number, line?: number): { fairProb: number; marginPct: number } | null {
  const others = market === 'handicap' ? (targetSide === '1' ? ['2'] : targetSide === '2' ? ['1'] : []) : complementSides(targetSide);
  if (others.length === 0) return null;
  let sumInv = 1 / targetOdd;
  for (const s of others) {
    let otherOdd: number | null = null;
    for (const v of bet.values ?? []) {
      if (!matchesValue(market, v.value ?? '', s, line)) continue;
      const o = Number(v.odd);
      if (Number.isFinite(o) && o >= 1.02 && o <= 100) {
        if (otherOdd === null || o > otherOdd) otherOdd = o;
      }
    }
    if (otherOdd === null) return null;
    sumInv += 1 / otherOdd;
  }
  if (!(sumInv > 0.95 && sumInv < 1.35)) return null;
  return { fairProb: (1 / targetOdd) / sumInv, marginPct: (sumInv - 1) * 100 };
}

export function bestPrice(bms: Book[], market: string, side?: string, line?: number): Price | null {
  const aliases = MK_ALIASES[market];
  if (!aliases || !side) return null;
  if ((side === 'over' || side === 'under' || market === 'handicap') && typeof line !== 'number') return null;

  const quotes: { odd: number; book: string }[] = [];
  const devigProbs: number[] = [];
  const margins: number[] = [];
  for (const b of bms) {
    let foundForBook: number | null = null;
    let foundBet: Bet | null = null;
    for (const bet of b.bets ?? []) {
      const bname = (bet.name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
      if (!aliases.includes(bname)) continue;
      for (const v of bet.values ?? []) {
        if (!matchesValue(market, v.value ?? '', side, line)) continue;
        const odd = Number(v.odd);
        // Sanity bounds: reject broken/suspended quotes
        if (Number.isFinite(odd) && odd >= 1.02 && odd <= 100) {
          if (foundForBook === null || odd > foundForBook) {
            foundForBook = odd;
            foundBet = bet;
          }
        }
      }
    }
    if (foundForBook !== null) {
      quotes.push({ odd: foundForBook, book: b.name ?? '' });
      if (foundBet) {
        const dv = devigForBet(market, foundBet, side, foundForBook, line);
        if (dv) {
          devigProbs.push(dv.fairProb);
          margins.push(dv.marginPct);
        }
      }
    }
  }

  if (quotes.length === 0) return null;

  // Reject wild outlier quotes when multiple bookmakers price the line
  const med = medianOf(quotes.map((q) => q.odd));
  const clean = quotes.length >= 3
    ? quotes.filter((q) => q.odd <= med * 1.8 && q.odd >= med * 0.55)
    : quotes;
  const pool = clean.length > 0 ? clean : quotes;
  const best = pool.reduce((a, b) => (b.odd > a.odd ? b : a));
  const cleanMed = Math.round(medianOf(pool.map((q) => q.odd)) * 100) / 100;
  const medFairProb = devigProbs.length > 0 ? medianOf(devigProbs) : null;
  const devigOdd = medFairProb && medFairProb > 0.01 && medFairProb < 0.99
    ? Math.round((1 / medFairProb) * 100) / 100
    : undefined;
  const marginPct = margins.length > 0 ? Math.round(medianOf(margins) * 10) / 10 : undefined;

  return {
    odd: Math.round(best.odd * 100) / 100,
    book: best.book,
    median: cleanMed,
    books: pool.length,
    ...(devigOdd !== undefined ? { devigOdd } : {}),
    ...(marginPct !== undefined ? { marginPct } : {}),
  };
}
