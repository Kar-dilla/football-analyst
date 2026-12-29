import { NextResponse } from 'next/server';
import { bestPicks } from '@/lib/best';
import { HARD_MIN_P, HARD_MAX_P, matchesOuSide, normalizeFilters } from '@/lib/dailySlips';
import type { DailyLeg } from '@/lib/dailySlips';
import { allowOpenAccess } from '@/lib/serverAuth';
import { mergeWithServerLessons } from '@/lib/serverSharedLessons';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const MAX_ENRICH = 12;
const CONCURRENCY = 3;
const TIMEOUT_MS = 14000;
const DEADLINE_MS = 48000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

export interface NewsPatch {
  key: string;
  probability?: number;
  fairOdds?: number;
  label?: string;
  group?: string;
  market?: string;
  side?: string;
  line?: number;
  shift?: number;
  newsNote?: string;
  referee?: string;
  newsChecked: boolean;
  injuriesCount?: number;
  lineupsCount?: number;
  dropped?: boolean;
}

const legMatchKey = (l: Pick<DailyLeg, 'competitionId' | 'home' | 'away'>) =>
  `${l.competitionId}|${l.home}|${l.away}`.trim().toLowerCase();

export async function POST(req: Request) {
  const auth = await allowOpenAccess(req, 'dailyNews', 20);
  if (!auth.ok) return auth.response;

  const b = (await req.json().catch(() => null)) as { legs?: unknown; filters?: unknown; lessons?: unknown } | null;
  const lessons = Array.isArray(b?.lessons)
    ? (b!.lessons as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0 && x.length <= 220).slice(0, 8)
    : undefined;
  const rawLegs = Array.isArray(b?.legs)
    ? (b!.legs as DailyLeg[]).filter((l) => l && typeof l.match === 'string' && typeof l.competitionId === 'string')
    : [];
  // Dedupe by fixture and cap at MAX_ENRICH so Tavily/API-Football/AI quotas stay healthy
  const seen = new Set<string>();
  const shortlist: DailyLeg[] = [];
  for (const l of rawLegs) {
    const k = legMatchKey(l);
    if (seen.has(k)) continue;
    seen.add(k);
    shortlist.push(l);
    if (shortlist.length >= MAX_ENRICH) break;
  }
  if (shortlist.length === 0) {
    return NextResponse.json({ updates: {} });
  }

  const f = normalizeFilters(b?.filters);
  const lo = Math.max(f.minP, HARD_MIN_P);
  const updates: Record<string, NewsPatch> = {};
  const deadline = Date.now() + DEADLINE_MS;
  let next = 0;

  const worker = async () => {
    while (next < shortlist.length && Date.now() < deadline) {
      const l = shortlist[next++];
      const k = legMatchKey(l);
      try {
        const legLessons = await mergeWithServerLessons(
          lessons,
          { home: l.home, away: l.away, competitionId: l.competitionId, market: l.market, markets: f.markets },
          6,
        );
        const res = await withTimeout(
          bestPicks(l.match, l.competitionId, undefined, undefined, f.maxP, { skipAi: false, skipNews: false, all: true, extra: true, ...(legLessons.length > 0 ? { lessons: legLessons } : {}) }),
          TIMEOUT_MS,
        );
        const cands = res.candidates ?? [];
        const exact = cands.find(
          (c) =>
            c.query.market === l.market &&
            c.query.side === l.side &&
            (l.line === undefined ? c.query.line === undefined : c.query.line === l.line),
        );
        let chosen = exact;
        let dropped = false;
        if (exact && (exact.probability < lo || exact.probability > f.maxP || exact.probability >= HARD_MAX_P || exact.fairOdds < f.minLegOdds)) {
          // If news/injuries pushed the original leg out of bounds, try another qualifying market from the same match
          let alt: (typeof cands)[number] | undefined;
          for (const c of cands) {
            if (!f.markets.includes(c.group)) continue;
            if (!matchesOuSide(c.group, c.query.side, f.ouSide)) continue;
            if (c.probability < lo || c.probability > f.maxP || c.probability >= HARD_MAX_P || c.fairOdds < f.minLegOdds) continue;
            if (!alt || c.probability > alt.probability) alt = c;
          }
          if (alt) chosen = alt;
          else dropped = true;
        }
        updates[k] = {
          key: k,
          ...(chosen ? {
            probability: chosen.probability,
            fairOdds: chosen.fairOdds,
            label: chosen.label,
            group: chosen.group,
            market: chosen.query.market,
            side: chosen.query.side,
            line: chosen.query.line,
            ...(chosen.shift !== 0 ? { shift: chosen.shift } : {}),
            ...(chosen.note ? { newsNote: chosen.note } : {}),
          } : {}),
          ...(res.referee ? { referee: res.referee } : {}),
          ...(res.injuriesCount ? { injuriesCount: res.injuriesCount } : {}),
          ...(res.lineupsCount ? { lineupsCount: res.lineupsCount } : {}),
          newsChecked: !!res.newsApplied || (res.injuriesCount ?? 0) > 0 || (res.lineupsCount ?? 0) > 0,
          ...(dropped ? { dropped: true } : {}),
        };
      } catch {
        // leave the Stage 1 stats leg untouched if enrichment times out
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, shortlist.length) }, worker));
  return NextResponse.json({ updates });
}
