import { investigateLossWithGemini } from '@/lib/gemini';
import { allowOpenAccess } from '@/lib/serverAuth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 45;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const str = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';

export async function POST(req: Request): Promise<Response> {
  const auth = await allowOpenAccess(req, 'lossAudit', 20);
  if (!auth.ok) return auth.response;

  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b !== 'object' || Array.isArray(b)) {
    return json({ error: 'Invalid request.' }, 400);
  }

  const home = str(b.home, 80);
  const away = str(b.away, 80);
  const competitionName = str(b.competitionName, 80) || 'Football';
  const market = str(b.market, 40);
  const side = str(b.side, 20);
  const label = str(b.label, 140) || `${market} ${side}`;
  const outcome: 'won' | 'lost' = b.outcome === 'won' ? 'won' : 'lost';
  const line = typeof b.line === 'number' && Number.isFinite(b.line) ? b.line : undefined;
  const modelProb = typeof b.modelProb === 'number' && Number.isFinite(b.modelProb) && b.modelProb > 0 && b.modelProb < 1
    ? b.modelProb
    : undefined;
  const settledAt = str(b.settledAt, 40) || undefined;

  if (!home || !away || !market || !side) {
    return json({ error: 'Missing match or market details for match audit.' }, 400);
  }

  try {
    const audit = await investigateLossWithGemini({
      home,
      away,
      competitionName,
      market,
      side,
      line,
      label,
      outcome,
      modelProb,
      settledAt,
    });
    return json({ audit });
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (msg.startsWith('MISSING_KEY:')) {
      return json({ error: `Server setup incomplete: ${msg.slice(12).trim()} is not configured.` }, 500);
    }
    if (msg.includes('HTTP_429')) {
      return json({ error: 'Daily AI loss-audit quota reached. Try again later.' }, 429);
    }
    return json({ error: 'Could not run AI post-mortem for this match right now.' }, 502);
  }
}
