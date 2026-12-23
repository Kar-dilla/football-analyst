import { buildAccountPayload, requireAuth } from '@/lib/serverAuth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;
  return new Response(JSON.stringify(buildAccountPayload(auth.user)), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}
