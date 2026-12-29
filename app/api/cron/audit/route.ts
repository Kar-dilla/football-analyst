import { runMatchAudit } from '@/lib/matchAudit';
import { getCompetition } from '@/lib/registry';
import { allowOpenAccess } from '@/lib/serverAuth';
import {
  canWriteSharedLessonsFromServer,
  fetchSharedLessonsServer,
  fetchSharedResultsServer,
  lessonIdForSharedResult,
  writeSharedLessonServer,
} from '@/lib/serverSharedLessons';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_PER_RUN = 3;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function isAuthorized(req: Request): boolean {
  const secret = (process.env.CRON_SECRET ?? '').trim();
  if (!secret) return false;
  const auth = req.headers.get('authorization') ?? '';
  if (auth === `Bearer ${secret}`) return true;
  const headerSecret = req.headers.get('x-cron-secret') ?? '';
  return headerSecret === secret;
}

async function handle(req: Request): Promise<Response> {
  const hasSecret = Boolean((process.env.CRON_SECRET ?? '').trim());
  if (hasSecret) {
    if (!isAuthorized(req)) return json({ error: 'Unauthorized' }, 401);
  } else {
    const auth = await allowOpenAccess(req, 'cronAudit', 4);
    if (!auth.ok) return auth.response;
  }
  try {
    const [results, lessons, canWrite] = await Promise.all([
      fetchSharedResultsServer(),
      fetchSharedLessonsServer(true),
      canWriteSharedLessonsFromServer(),
    ]);
    const doneIds = new Set(lessons.map((l) => l.id));
    const pending = results
      .map((item) => ({ item, id: lessonIdForSharedResult(item) }))
      .filter(({ id }) => !doneIds.has(id));

    // Losses first, then wins (already sorted newest settledAt first).
    pending.sort((a, b) => {
      if (a.item.outcome !== b.item.outcome) return a.item.outcome === 'lost' ? -1 : 1;
      return (b.item.settledAt ?? '').localeCompare(a.item.settledAt ?? '');
    });

    const batch = pending.slice(0, MAX_PER_RUN);
    const processed: Array<{ id: string; match: string; outcome: string; sourceMode: string; savedToFirestore: boolean }> = [];

    for (const { item, id } of batch) {
      const compName = getCompetition(item.competitionId)?.name ?? item.competitionId.toUpperCase();
      try {
        const res = await runMatchAudit({
          home: item.home,
          away: item.away,
          competitionId: item.competitionId,
          competitionName: compName,
          market: item.market,
          side: item.side,
          line: item.line,
          label: item.label,
          outcome: item.outcome,
          modelProb: item.probability,
          settledAt: item.settledAt,
        });
        const saved = canWrite ? await writeSharedLessonServer(item, id, res.audit) : false;
        processed.push({
          id,
          match: item.matchLabel,
          outcome: item.outcome,
          sourceMode: res.sourceMode,
          savedToFirestore: saved,
        });
      } catch {
        // continue to next item
      }
    }

    return json({
      ok: true,
      totalSharedResults: results.length,
      alreadyAnalyzed: doneIds.size,
      checkedNow: processed.length,
      remaining: Math.max(0, pending.length - processed.length),
      firestoreWriteConfigured: canWrite,
      processed,
    });
  } catch {
    return json({ ok: false, error: 'Background analyst run failed.' }, 500);
  }
}

export async function GET(req: Request): Promise<Response> {
  return handle(req);
}

export async function POST(req: Request): Promise<Response> {
  return handle(req);
}
