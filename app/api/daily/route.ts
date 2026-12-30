import { NextResponse } from 'next/server';
import { bestPicks } from '@/lib/best';
import { espnSlug, fetchFixtures } from '@/lib/livefeed';
import type { Fixture } from '@/lib/livefeed';
import { getCompetition } from '@/lib/registry';
import { DEFAULT_DRAW_MAX, DEFAULT_DRAW_MIN, HARD_MAX_P, HARD_MIN_P, matchesOuSide, normalizeFilters, windowOffsets } from '@/lib/dailySlips';
import type { DailyLeg } from '@/lib/dailySlips';
import { recordLegs } from '@/lib/recordLegs';
import { allowOpenAccess } from '@/lib/serverAuth';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const MAX_FIXTURES = 20; // per league, per day (stops skipping weekend fixtures #9-#20)
const CONCURRENCY = 4;
const TIMEOUT_MS = 15000;
const DEADLINE_MS = 50000; // stop starting new matches after this, so a many-day request still answers inside maxDuration
const RECORD_MS = 4000; // recording the legs may delay the answer by this much at most

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

export async function POST(req: Request) {
  const auth = await allowOpenAccess(req, 'daily', 350);
  if (!auth.ok) return auth.response;
  let body: { competitionId?: unknown; tz?: unknown; filters?: unknown; dayOffset?: unknown; from?: unknown; to?: unknown } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ legs: [], error: 'Bad request' }, { status: 400 });
  }
  const competitionId = typeof body.competitionId === 'string' ? body.competitionId : '';
  const tz = typeof body.tz === 'number' ? body.tz : NaN;
  if (!competitionId || !espnSlug(competitionId) || !Number.isFinite(tz) || Math.abs(tz) > 840) {
    return NextResponse.json({ legs: [], error: 'Bad request' }, { status: 400 });
  }
  // Top-level from/to (ISO UTC) win over filters.from/to. An invalid or one-sided window is ignored by normalizeFilters.
  const rawF = body.filters && typeof body.filters === 'object' ? (body.filters as Record<string, unknown>) : {};
  // bad or missing fields fall back to defaults; markets may include handicap, fhdc and shdc (they are part of ALL_MARKETS)
  const f = normalizeFilters({ ...rawF, ...(body.from !== undefined || body.to !== undefined ? { from: body.from, to: body.to } : {}) });
  const lo = Math.max(f.minP, HARD_MIN_P);
  const dLo = f.drawMinP ?? DEFAULT_DRAW_MIN; // draw range, already clamped to 0.20 to 0.50 by normalizeFilters
  const dHi = f.drawMaxP ?? DEFAULT_DRAW_MAX;
  const hasWin = !!f.from && !!f.to;
  const wFrom = hasWin ? Math.max(Date.parse(f.from as string), Date.now()) : 0; // games that have started are never returned
  const wTo = hasWin ? Date.parse(f.to as string) : 0;
  // The app sends one day per request (body.dayOffset) to keep each call short; without it, a window gives every day it touches, else all of filters.dayOffsets are merged.
  const single = typeof body.dayOffset === 'number' && Number.isInteger(body.dayOffset) && body.dayOffset >= 0 && body.dayOffset <= (hasWin ? 7 : 6);
  const offsets = single ? [body.dayOffset as number] : hasWin ? windowOffsets(f.from as string, f.to as string, tz) : f.dayOffsets;

  try {
    const competition = getCompetition(competitionId);
    if (!competition) return NextResponse.json({ legs: [] });
    if (f.leagues.length > 0 && !f.leagues.includes(competitionId)) return NextResponse.json({ legs: [] });
    if (f.fullStatsOnly && String(competition.tier) !== 'A') return NextResponse.json({ legs: [] });
    const seen = new Set<string>();
    const list: Fixture[] = [];
    for (const off of offsets) {
      try {
        const { fixtures } = await fetchFixtures(competitionId, off === 1 ? 'tomorrow' : 'today', tz, off);
        const inside = hasWin ? fixtures.filter((fx) => { const t = Date.parse(fx.kickoff); return t >= wFrom && t < wTo; }) : fixtures;
        for (const fx of inside.slice(0, MAX_FIXTURES)) {
          const key = (fx.home + '|' + fx.away).toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          list.push(fx);
        }
      } catch {
        // skip a day that failed
      }
    }
    const out: (DailyLeg | null)[] = new Array(list.length).fill(null);
    const dOut: (DailyLeg | null)[] = new Array(list.length).fill(null); // draw legs, one per match, only filled when includeDraws is true
    let next = 0;
    const deadline = Date.now() + DEADLINE_MS;

    const one = async (fx: Fixture, idx: number): Promise<DailyLeg | null> => {
      try {
        const match = `${fx.home} vs ${fx.away}`;
        const res = await withTimeout(
          bestPicks(match, competitionId, undefined, undefined, undefined, { skipAi: true, skipNews: true, all: true, extra: true }),
          TIMEOUT_MS,
        );
        if (f.includeDraws) {
          let d: (typeof res.top)[number] | null = null;
          for (const c of res.candidates ?? []) {
            const p = c.probability;
            if (c.group !== 'result' || c.query.side !== 'X' || !(p >= dLo && p <= dHi)) continue;
            if (!d || p > d.probability) d = c;
          }
          if (d) {
            dOut[idx] = {
              match, home: fx.home, away: fx.away, kickoff: fx.kickoff,
              competitionId, competitionName: competition.name,
              label: 'Draw', probability: d.probability,
              group: d.group, market: d.query.market, side: 'X', line: d.query.line, fairOdds: d.fairOdds,
              ...(res.referee ? { referee: res.referee } : {}),
            };
          }
        }
        const STABILITY_RANK: Record<string, number> = {
          doublechance: 6,
          fhdc: 5,
          shdc: 4,
          corners: 3,
          cards: 3,
          goals: 2,
          firsthalf: 2,
          secondhalf: 2,
          btts: 1,
          handicap: 1,
          result: 1,
        };
        let best: (typeof res.top)[number] | null = null;
        for (const c of res.candidates ?? []) {
          const p = c.probability;
          if (!f.markets.includes(c.group)) continue;
          if (!matchesOuSide(c.group, c.query.side, f.ouSide)) continue;
          if (p < lo || p > f.maxP || p >= HARD_MAX_P || c.fairOdds < f.minLegOdds) continue;
          if (!best) { best = c; continue; }
          const diff = p - best.probability;
          if (diff > 0.015) {
            best = c;
          } else if (Math.abs(diff) <= 0.015) {
            const cRank = STABILITY_RANK[c.group] ?? 0;
            const bRank = STABILITY_RANK[best.group] ?? 0;
            if (cRank > bRank || (cRank === bRank && p > best.probability)) best = c;
          }
        }
        if (!best) return null;
        return {
          match, home: fx.home, away: fx.away, kickoff: fx.kickoff,
          competitionId, competitionName: competition.name,
          label: best.label, probability: best.probability,
          group: best.group, market: best.query.market, side: best.query.side, line: best.query.line, fairOdds: best.fairOdds,
          sampleSize: res.sampleSize, tier: String(res.tier), hasStrengths: res.hasStrengths,
          ...(res.referee ? { referee: res.referee } : {}),
        };
      } catch {
        return null;
      }
    };

    const worker = async () => {
      while (next < list.length && Date.now() < deadline) {
        const i = next++;
        out[i] = await one(list[i], i);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, worker));
    const legs = out.filter((l): l is DailyLeg => l !== null);
    const drawLegs = f.includeDraws ? dOut.filter((l): l is DailyLeg => l !== null) : [];
    // Record what was found. Awaited (so a serverless function does not drop it) but capped at RECORD_MS; the result and any failure are ignored.
    if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY && (legs.length > 0 || drawLegs.length > 0)) {
      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stop = new Promise<void>((resolve) => { timer = setTimeout(resolve, RECORD_MS); });
        const saving = Promise.all([recordLegs(legs, f, 'daily'), recordLegs(drawLegs, f, 'draw')]).then(
          () => undefined,
          () => undefined,
        );
        await Promise.race([saving, stop]);
        if (timer) clearTimeout(timer);
      } catch {
        // recording never changes the answer
      }
    }
    // games = fixtures found (inside the window when one is set), so the app can tell "no games" from "no qualifying picks"
    // drawLegs is only present when includeDraws is true; the normal legs are unchanged.
    return NextResponse.json({
      legs,
      games: list.length,
      ...(f.includeDraws ? { drawLegs } : {}),
    });
  } catch {
    return NextResponse.json({ legs: [] });
  }
}
