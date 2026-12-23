import { espnSlug, fetchFixtures } from '@/lib/livefeed';
import { checkIpRateLimit } from '@/lib/rateLimit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NONE = 'No upcoming games found for this day. Type the match instead.';
const NO_LIST = "Fixture list isn't available for this league. Type the match instead.";
const NO_TOMORROW = "Tomorrow's list is not available. Type the match instead.";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export async function GET(req: Request): Promise<Response> {
  const limited = checkIpRateLimit(req, 'fixtures', 30);
  if (!limited.ok) return limited.response;
  try {
    const q = new URL(req.url).searchParams;
    const comp = (q.get('comp') ?? '').trim();
    const day = (q.get('day') ?? 'today').trim();
    const tzRaw = (q.get('tz') ?? '0').trim();
    const tz = /^[+-]?\d+$/.test(tzRaw) ? Number(tzRaw) : NaN;
    if (!espnSlug(comp) || (day !== 'today' && day !== 'tomorrow') || !Number.isInteger(tz) || tz < -840 || tz > 840) {
      return json({ error: 'Invalid request.' }, 400);
    }
    const { fixtures, datesSupported } = await fetchFixtures(comp, day, tz);
    const note = fixtures.length ? '' : comp === 'scot2' ? NO_LIST : !datesSupported && day === 'tomorrow' ? NO_TOMORROW : NONE;
    return json({ fixtures, note });
  } catch {
    return json({ fixtures: [], note: NONE });
  }
}
