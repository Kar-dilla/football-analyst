import { verifyRequestUser } from '@/lib/serverAuth';

/**
 * Blocks internal selftest/backtest routes in production and for non-admins.
 * Allows access only when:
 *  - caller sends a valid verified Admin Bearer token, OR
 *  - ALLOW_INTERNAL_ROUTES === '1' is explicitly set in a non-production environment.
 */
export async function requireInternalAccess(req?: Request): Promise<Response | null> {
  if (process.env.NODE_ENV !== 'production' && process.env.ALLOW_INTERNAL_ROUTES === '1') {
    return null;
  }
  if (req) {
    const user = await verifyRequestUser(req);
    if (user && user.emailVerified && user.role === 'admin') {
      return null;
    }
  }
  return new Response('Not found', { status: 404 });
}
