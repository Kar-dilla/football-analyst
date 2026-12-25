import { searchLiveCommentaryWithGemini } from '@/lib/gemini';
import { getCompetition } from '@/lib/registry';
import { allowOpenAccess } from '@/lib/serverAuth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 45;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

export async function POST(req: Request): Promise<Response> {
  const auth = await allowOpenAccess(req, 'live-context', 15);
  if (!auth.ok) return auth.response;

  const b = await req.json().catch(() => null);
  if (!isObj(b)) return json({ error: 'Invalid request.' }, 400);

  const home = typeof b.home === 'string' ? b.home.trim() : '';
  const away = typeof b.away === 'string' ? b.away.trim() : '';
  const competitionId = typeof b.competitionId === 'string' ? b.competitionId.trim() : '';
  const rawMinute = b.minute;

  if (home.length < 2 || home.length > 80 || away.length < 2 || away.length > 80) {
    return json({ error: 'Enter both home and away team names.' }, 400);
  }
  const comp = getCompetition(competitionId);
  if (!comp) {
    return json({ error: 'Choose a valid league first.' }, 400);
  }
  let minute: number | undefined;
  if (rawMinute !== undefined && rawMinute !== null) {
    if (typeof rawMinute !== 'number' || !Number.isFinite(rawMinute) || rawMinute < 0 || rawMinute > 130) {
      return json({ error: 'Minute must be between 0 and 130.' }, 400);
    }
    minute = Math.round(rawMinute);
  }

  try {
    const data = await searchLiveCommentaryWithGemini(home, away, comp.name, minute);
    return json(data);
  } catch (e) {
    const m = e instanceof Error ? e.message : '';
    if (m.startsWith('MISSING_KEY:')) {
      return json({ error: 'Live commentary search requires GEMINI_API_KEY in Settings > Secrets.' }, 500);
    }
    if (m.includes('HTTP_429') || m.includes('RESOURCE_EXHAUSTED') || m.includes('429')) {
      return json({ error: 'Live commentary search limit reached right now. Try again shortly.' }, 429);
    }
    if (m.includes('PERMISSION_DENIED') || m.includes('API_KEY_INVALID') || m.includes('403')) {
      return json({ error: 'Check your Gemini API key in Settings > Secrets.' }, 502);
    }
    if (m.includes('GEMINI_BAD_JSON') || m.includes('GEMINI_EMPTY_OUTPUT')) {
      return json({ error: 'No structured live commentary was returned for this match right now.' }, 502);
    }
    return json({ error: 'Could not fetch live commentary right now. Try again shortly.' }, 502);
  }
}
