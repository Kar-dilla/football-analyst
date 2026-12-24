import { NextResponse } from 'next/server';
import type { DailyLeg } from '@/lib/dailySlips';
import { fetchScoreboardResults } from '@/lib/livefeed';
import type { ScoreboardResult } from '@/lib/livefeed';
import { gradeLeg, resultKey } from '@/lib/settleLeg';
import type { LegOutcome } from '@/lib/settleLeg';
import { sameTeam } from '@/lib/sources/csv';
import { allowOpenAccess } from '@/lib/serverAuth';

export const maxDuration = 30;
export const dynamic = 'force-dynamic';

const MAX_LEGS = 120;
const MAX_GROUPS = 24;

const ymdUtc = (ms: number): string => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
const stateRank = (s: ScoreboardResult['state']) => (s === 'post' ? 3 : s === 'in' ? 2 : 1);

function pickMatch(leg: DailyLeg, matches: ScoreboardResult[]): ScoreboardResult | null {
  let best: ScoreboardResult | null = null;
  for (const m of matches) {
    if (sameTeam(leg.home, m.home) && sameTeam(leg.away, m.away)) {
      if (!best || stateRank(m.state) > stateRank(best.state)) best = m;
    }
  }
  return best;
}

export async function POST(req: Request) {
  const auth = await allowOpenAccess(req, 'results', 60);
  if (!auth.ok) return auth.response;

  const body = (await req.json().catch(() => null)) as { legs?: unknown } | null;
  const legs = Array.isArray(body?.legs)
    ? (body!.legs as DailyLeg[])
        .filter((l) => l && typeof l.competitionId === 'string' && typeof l.home === 'string' && typeof l.away === 'string' && typeof l.label === 'string')
        .slice(0, MAX_LEGS)
    : [];

  if (legs.length === 0) {
    return NextResponse.json({ results: {}, checkedAt: Date.now() });
  }

  // Group unique (competitionId, ymdDate) pairs so each ESPN scoreboard is fetched at most once.
  const groupKeys = new Set<string>();
  const primaryPairs: { competitionId: string; date: string }[] = [];
  for (const leg of legs) {
    const parsed = Date.parse(leg.kickoff);
    const ms = Number.isFinite(parsed) ? parsed : Date.now();
    const d = ymdUtc(ms);
    const k = `${leg.competitionId}|${d}`;
    if (!groupKeys.has(k) && primaryPairs.length < MAX_GROUPS) {
      groupKeys.add(k);
      primaryPairs.push({ competitionId: leg.competitionId, date: d });
    }
  }

  const byComp = new Map<string, ScoreboardResult[]>();
  const fetched = await Promise.all(
    primaryPairs.map(async ({ competitionId, date }) => {
      const list = await fetchScoreboardResults(competitionId, date);
      return { competitionId, list };
    }),
  );
  for (const { competitionId, list } of fetched) {
    const prev = byComp.get(competitionId) ?? [];
    byComp.set(competitionId, [...prev, ...list]);
  }

  // Fallback for UTC date boundary shifts: check ±1 day only for legs that didn't match yet.
  const fallbackKeys = new Set<string>();
  const fallbackPairs: { competitionId: string; date: string }[] = [];
  for (const leg of legs) {
    if (pickMatch(leg, byComp.get(leg.competitionId) ?? [])) continue;
    const parsed = Date.parse(leg.kickoff);
    const ms = Number.isFinite(parsed) ? parsed : Date.now();
    for (const off of [-86400000, 86400000]) {
      const d = ymdUtc(ms + off);
      const k = `${leg.competitionId}|${d}`;
      if (!groupKeys.has(k) && !fallbackKeys.has(k) && fallbackPairs.length < MAX_GROUPS) {
        fallbackKeys.add(k);
        fallbackPairs.push({ competitionId: leg.competitionId, date: d });
      }
    }
  }

  if (fallbackPairs.length > 0) {
    const extra = await Promise.all(
      fallbackPairs.map(async ({ competitionId, date }) => {
        const list = await fetchScoreboardResults(competitionId, date);
        return { competitionId, list };
      }),
    );
    for (const { competitionId, list } of extra) {
      const prev = byComp.get(competitionId) ?? [];
      byComp.set(competitionId, [...prev, ...list]);
    }
  }

  const results: Record<string, LegOutcome> = {};
  for (const leg of legs) {
    const match = pickMatch(leg, byComp.get(leg.competitionId) ?? []);
    if (!match) continue;
    results[resultKey(leg)] = gradeLeg(leg, match);
  }

  return NextResponse.json({ results, checkedAt: Date.now() });
}
