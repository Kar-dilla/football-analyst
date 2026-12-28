import { getOrSet } from '@/lib/cache';
import type { Price, PriceReq } from '@/lib/pricesClient';

const BASE = 'https://api.the-odds-api.com/v4/sports';
const CACHE_TTL_MS = 90 * 60_000; // 90 min cache keeps monthly 500-credit free quota safe
const MAX_DAILY_CALLS = 8; // ~16 credits/day max (~480/mo) on h2h,totals

const SPORT_KEYS: Record<string, string> = {
  epl: 'soccer_epl',
  championship: 'soccer_efl_champ',
  league1: 'soccer_england_league1',
  league2: 'soccer_england_league2',
  scotprem: 'soccer_spl',
  laliga: 'soccer_spain_la_liga',
  seriea: 'soccer_italy_serie_a',
  bundesliga: 'soccer_germany_bundesliga',
  ligue1: 'soccer_france_ligue_one',
  eredivisie: 'soccer_netherlands_eredivisie',
  portugal: 'soccer_portugal_primeira_liga',
  belgium: 'soccer_belgium_first_div',
  superlig: 'soccer_turkey_super_league',
  austria: 'soccer_austria_bundesliga',
  switzerland: 'soccer_switzerland_superleague',
  poland: 'soccer_poland_ekstraklasa',
  denmark: 'soccer_denmark_superliga',
  norway: 'soccer_norway_eliteserien',
  sweden: 'soccer_sweden_allsvenskan',
  brazil: 'soccer_brazil_campeonato',
  mls: 'soccer_usa_mls',
  ucl: 'soccer_uefa_champs_league',
  uel: 'soccer_uefa_europa_league',
  uecl: 'soccer_uefa_europa_conference_league',
  worldcup: 'soccer_fifa_world_cup',
};

const SUPPORTED_MARKETS = new Set(['1x2', 'goals_ou', 'handicap']);

interface Outcome { name?: string; price?: number; point?: number }
interface Market { key?: string; outcomes?: Outcome[] }
interface Bookmaker { key?: string; title?: string; markets?: Market[] }
interface EventItem {
  id?: string;
  commence_time?: string;
  home_team?: string;
  away_team?: string;
  bookmakers?: Bookmaker[];
}

const quotaMap = new Map<string, number>();
const priceSnapshots = new Map<string, { prob: number; odd: number; at: number }>();
const SNAPSHOT_TTL_MS = 24 * 3_600_000;
const MAX_SNAPSHOTS = 1000;
let remainingCredits: number | null = null;

function canSpend(): boolean {
  if (remainingCredits !== null && remainingCredits <= 15) return false;
  const today = new Date().toISOString().slice(0, 10);
  const used = quotaMap.get(today) ?? 0;
  if (used >= MAX_DAILY_CALLS) return false;
  return true;
}

function recordSpend(): void {
  const today = new Date().toISOString().slice(0, 10);
  if (quotaMap.size > 4) quotaMap.clear();
  quotaMap.set(today, (quotaMap.get(today) ?? 0) + 1);
}

const STOP = new Set(['fc', 'cf', 'afc', 'sc', 'ac', 'fk', 'sk', 'bk', 'if', 'cd', 'ud', 'sd', 'club', 'the', 'de', 'da', 'do', 'la', 'el']);
const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const toks = (s: string) => norm(s).split(' ').filter((t) => t && !STOP.has(t));

function matchScore(a: string, b: string): number {
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return 0;
  if (na === nb) return 100;
  const x = toks(a);
  const y = toks(b);
  if (!x.length || !y.length) return 0;
  if (x.join(' ') === y.join(' ')) return 95;
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  const used = new Set<number>();
  let exactHits = 0;
  for (const t of s) {
    let idx = l.findIndex((u, i) => !used.has(i) && u === t);
    if (idx !== -1) { used.add(idx); exactHits++; continue; }
    if (t.length >= 4) {
      idx = l.findIndex((u, i) => !used.has(i) && u.length >= 4 && (u.startsWith(t) || t.startsWith(u)));
      if (idx !== -1) { used.add(idx); continue; }
    }
    return 0;
  }
  const generic = new Set(['united', 'city', 'real', 'sporting', 'atletico', 'athletic', 'inter', 'rovers', 'town', 'wanderers']);
  if (s.length === 1 && l.length > 1 && generic.has(s[0])) return 0;
  return exactHits === s.length ? 80 - (l.length - s.length) * 5 : 65 - (l.length - s.length) * 5;
}

function medianOf(nums: number[]): number {
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function canServeTheOddsApi(req: PriceReq): boolean {
  return !!process.env.THE_ODDS_API_KEY && !!req.competitionId && !!SPORT_KEYS[req.competitionId] && !!req.market && SUPPORTED_MARKETS.has(req.market);
}

async function fetchLeagueEvents(sportKey: string, includeSpreads: boolean): Promise<EventItem[]> {
  const key = process.env.THE_ODDS_API_KEY;
  if (!key) return [];
  const markets = includeSpreads ? 'h2h,totals,spreads' : 'h2h,totals';
  const cacheKey = `toa:${sportKey}:${markets}`;
  return getOrSet<EventItem[]>(cacheKey, CACHE_TTL_MS, async () => {
    if (!canSpend()) return [];
    const url = `${BASE}/${encodeURIComponent(sportKey)}/odds?apiKey=${encodeURIComponent(key)}&regions=eu&markets=${markets}&oddsFormat=decimal`;
    const res = await fetch(url, { cache: 'no-store' });
    const remHeader = res.headers.get('x-requests-remaining');
    if (remHeader !== null) {
      const rem = Number(remHeader);
      if (Number.isFinite(rem)) remainingCredits = rem;
    }
    recordSpend();
    if (!res.ok) throw new Error(`TOA HTTP ${res.status}`);
    const j = (await res.json()) as unknown;
    return Array.isArray(j) ? (j as EventItem[]) : [];
  });
}

function extractPrice(ev: EventItem, req: PriceReq): Price | null {
  const market = req.market;
  const side = req.side;
  const line = req.line;
  if (!market || !side) return null;
  const wantKey = market === '1x2' ? 'h2h' : market === 'goals_ou' ? 'totals' : market === 'handicap' ? 'spreads' : '';
  if (!wantKey) return null;
  if ((wantKey === 'totals' || wantKey === 'spreads') && (typeof line !== 'number' || !Number.isFinite(line))) return null;

  const homeName = ev.home_team ?? '';
  const awayName = ev.away_team ?? '';
  const quotes: { odd: number; book: string }[] = [];
  const devigProbs: number[] = [];
  const margins: number[] = [];

  for (const bm of ev.bookmakers ?? []) {
    const m = (bm.markets ?? []).find((x) => x.key === wantKey);
    if (!m || !Array.isArray(m.outcomes)) continue;

    let targetOdd: number | null = null;
    let sumInv = 0;
    let allFound = false;

    if (wantKey === 'h2h') {
      const h = m.outcomes.find((o) => o.name === homeName)?.price;
      const a = m.outcomes.find((o) => o.name === awayName)?.price;
      const d = m.outcomes.find((o) => (o.name ?? '').toLowerCase() === 'draw')?.price;
      const picked = side === '1' ? h : side === '2' ? a : side === 'X' ? d : undefined;
      if (typeof picked === 'number' && picked >= 1.02 && picked <= 100) targetOdd = picked;
      if (typeof h === 'number' && typeof a === 'number' && typeof d === 'number' && h >= 1.02 && a >= 1.02 && d >= 1.02) {
        sumInv = 1 / h + 1 / a + 1 / d;
        allFound = true;
      }
    } else if (wantKey === 'totals') {
      const ov = m.outcomes.find((o) => (o.name ?? '').toLowerCase() === 'over' && typeof o.point === 'number' && Math.abs(o.point - (line as number)) < 1e-6)?.price;
      const un = m.outcomes.find((o) => (o.name ?? '').toLowerCase() === 'under' && typeof o.point === 'number' && Math.abs(o.point - (line as number)) < 1e-6)?.price;
      const picked = side === 'over' ? ov : side === 'under' ? un : undefined;
      if (typeof picked === 'number' && picked >= 1.02 && picked <= 100) targetOdd = picked;
      if (typeof ov === 'number' && typeof un === 'number' && ov >= 1.02 && un >= 1.02) {
        sumInv = 1 / ov + 1 / un;
        allFound = true;
      }
    } else if (wantKey === 'spreads') {
      const wantHomeLine = line as number;
      const wantAwayLine = -wantHomeLine;
      const h = m.outcomes.find((o) => o.name === homeName && typeof o.point === 'number' && Math.abs(o.point - wantHomeLine) < 1e-6)?.price;
      const a = m.outcomes.find((o) => o.name === awayName && typeof o.point === 'number' && Math.abs(o.point - wantAwayLine) < 1e-6)?.price;
      const picked = side === '1' ? h : side === '2' ? a : undefined;
      if (typeof picked === 'number' && picked >= 1.02 && picked <= 100) targetOdd = picked;
      if (typeof h === 'number' && typeof a === 'number' && h >= 1.02 && a >= 1.02) {
        sumInv = 1 / h + 1 / a;
        allFound = true;
      }
    }

    if (targetOdd !== null) {
      quotes.push({ odd: targetOdd, book: bm.title ?? bm.key ?? '' });
      if (allFound && sumInv > 0.95 && sumInv < 1.35) {
        devigProbs.push((1 / targetOdd) / sumInv);
        margins.push((sumInv - 1) * 100);
      }
    }
  }

  if (quotes.length === 0) return null;
  const med = medianOf(quotes.map((q) => q.odd));
  const clean = quotes.length >= 3 ? quotes.filter((q) => q.odd <= med * 1.8 && q.odd >= med * 0.55) : quotes;
  const pool = clean.length > 0 ? clean : quotes;
  const best = pool.reduce((a, b) => (b.odd > a.odd ? b : a));
  const medOdd = medianOf(pool.map((q) => q.odd));
  const minOdd = Math.min(...pool.map((q) => q.odd));
  const maxOdd = Math.max(...pool.map((q) => q.odd));
  const dispersionPct = pool.length >= 2 && medOdd > 0 ? Math.round(((maxOdd - minOdd) / medOdd) * 1000) / 10 : undefined;

  const medFairProb = devigProbs.length > 0 ? medianOf(devigProbs) : null;
  const devigOdd = medFairProb && medFairProb > 0.01 && medFairProb < 0.99
    ? Math.round((1 / medFairProb) * 100) / 100
    : undefined;
  const marginPct = margins.length > 0 ? Math.round(medianOf(margins) * 10) / 10 : undefined;

  let probShiftPts: number | undefined;
  let prevDevigOdd: number | undefined;
  if (medFairProb !== null && devigOdd !== undefined && ev.id) {
    const snapKey = `${ev.id}|${market}|${side}|${line ?? ''}`;
    const now = Date.now();
    const prev = priceSnapshots.get(snapKey);
    if (prev && now - prev.at <= SNAPSHOT_TTL_MS && now - prev.at >= 5 * 60_000) {
      probShiftPts = Math.round((medFairProb - prev.prob) * 1000) / 10;
      prevDevigOdd = prev.odd;
    }
    if (!prev || now - prev.at >= 30 * 60_000) {
      if (priceSnapshots.size >= MAX_SNAPSHOTS) {
        const oldest = priceSnapshots.keys().next().value;
        if (oldest) priceSnapshots.delete(oldest);
      }
      priceSnapshots.set(snapKey, { prob: medFairProb, odd: devigOdd, at: now });
    }
  }

  return {
    odd: Math.round(best.odd * 100) / 100,
    book: best.book,
    median: Math.round(medOdd * 100) / 100,
    books: pool.length,
    ...(devigOdd !== undefined ? { devigOdd } : {}),
    ...(marginPct !== undefined ? { marginPct } : {}),
    ...(dispersionPct !== undefined ? { dispersionPct } : {}),
    ...(probShiftPts !== undefined ? { probShiftPts } : {}),
    ...(prevDevigOdd !== undefined ? { prevDevigOdd } : {}),
  };
}

export async function lookupTheOddsApiPrices(reqs: PriceReq[]): Promise<Map<PriceReq, Price | null>> {
  const out = new Map<PriceReq, Price | null>();
  if (!process.env.THE_ODDS_API_KEY) return out;
  const bySport = new Map<string, PriceReq[]>();
  for (const r of reqs) {
    if (!canServeTheOddsApi(r)) continue;
    const sk = SPORT_KEYS[r.competitionId as string];
    bySport.set(sk, [...(bySport.get(sk) ?? []), r]);
  }
  for (const [sportKey, group] of bySport) {
    try {
      const needSpreads = group.some((r) => r.market === 'handicap');
      const events = await fetchLeagueEvents(sportKey, needSpreads);
      for (const req of group) {
        let bestEv: EventItem | null = null;
        let bestScore = 0;
        const reqDay = req.kickoff ? String(req.kickoff).slice(0, 10) : '';
        for (const ev of events) {
          if (reqDay && ev.commence_time) {
            const diffDays = Math.abs(Date.parse(ev.commence_time) - Date.parse(req.kickoff as string)) / 86400000;
            if (Number.isFinite(diffDays) && diffDays > 1.5) continue;
          }
          const sh = matchScore(ev.home_team ?? '', req.home);
          const sa = matchScore(ev.away_team ?? '', req.away);
          if (sh > 0 && sa > 0 && sh + sa > bestScore) {
            bestScore = sh + sa;
            bestEv = ev;
          }
        }
        out.set(req, bestEv && bestScore >= 130 ? extractPrice(bestEv, req) : null);
      }
    } catch {
      // keep whatever other leagues succeeded
    }
  }
  return out;
}
