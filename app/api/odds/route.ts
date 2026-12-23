import { NextResponse } from 'next/server';
import { bestPrice, findFixtureId, getBookmakers } from '@/lib/oddsLookup';
import { priceKey } from '@/lib/pricesClient';
import { allowOpenAccess } from '@/lib/serverAuth';
import { lookupTheOddsApiPrices } from '@/lib/sources/theOddsApi';
import type { Price, PriceReq } from '@/lib/pricesClient';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const auth = await allowOpenAccess(req, 'odds', 30);
  if (!auth.ok) return auth.response;
  const hasAf = !!process.env.API_FOOTBALL_KEY;
  const hasToa = !!process.env.THE_ODDS_API_KEY;
  if (!hasAf && !hasToa) {
    return NextResponse.json({ prices: {}, keyMissing: true });
  }
  const b = (await req.json().catch(() => null)) as { legs?: unknown } | null;
  const legs = Array.isArray(b?.legs)
    ? (b!.legs as PriceReq[]).filter((l) => l && typeof l.home === 'string' && typeof l.away === 'string' && typeof l.market === 'string').slice(0, 24)
    : [];
  const prices: Record<string, Price | null> = {};
  for (const l of legs) prices[priceKey(l)] = null;
  const deadline = Date.now() + 50000;

  if (hasAf) {
    const fx = new Map<string, number | null>();
    let stop = false;
    for (const l of legs) {
      if (stop || Date.now() > deadline) break;
      const k = priceKey(l);
      try {
        const dayTag = l.kickoff ? String(l.kickoff).slice(0, 10) : '';
        const fk = `${l.home}|${l.away}|${dayTag}`.toLowerCase();
        if (!fx.has(fk)) fx.set(fk, await findFixtureId(l.home, l.away, l.kickoff));
        const id = fx.get(fk);
        if (!id) continue;
        prices[k] = bestPrice(await getBookmakers(id), l.market as string, l.side, l.line);
      } catch {
        stop = true; // rate limit or API error: keep what we have and let backup source fill the rest
      }
    }
  }

  if (hasToa && Date.now() < deadline) {
    const missing = legs.filter((l) => !prices[priceKey(l)]);
    if (missing.length > 0) {
      try {
        const toaPrices = await lookupTheOddsApiPrices(missing);
        for (const [r, p] of toaPrices) {
          if (p) prices[priceKey(r)] = p;
        }
      } catch {
        // keep whatever quotes we already collected
      }
    }
  }

  return NextResponse.json({ prices, keyMissing: false });
}

