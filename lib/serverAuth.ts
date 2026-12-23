import crypto from 'node:crypto';
import firebaseConfig from '@/firebase-applet-config.json';
import { checkIpRateLimit, consumeQuota, getUserUsage, PLAN_LIMITS } from '@/lib/rateLimit';
import type { PlanTier, QuotaBucket } from '@/lib/rateLimit';

const CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const PROJECT_ID = firebaseConfig.projectId;
const DATABASE_ID = firebaseConfig.firestoreDatabaseId;
const ISSUER = `https://securetoken.google.com/${PROJECT_ID}`;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'kardilla302@gmail.com').trim().toLowerCase();

export interface VerifiedUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  plan: PlanTier;
  role: 'user' | 'admin';
  idToken: string;
}

interface CertCache {
  certs: Record<string, string>;
  exp: number;
}

let certCache: CertCache | null = null;
const profileCache = new Map<string, { exp: number; plan: PlanTier; role: 'user' | 'admin' }>();

function b64UrlToBuffer(s: string): Buffer {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

async function getGoogleCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (certCache && certCache.exp > now) return certCache.certs;
  const res = await fetch(CERTS_URL, { cache: 'no-store' });
  if (!res.ok) throw new Error('CERT_FETCH_FAILED');
  const certs = (await res.json()) as Record<string, string>;
  const cc = res.headers.get('cache-control') ?? '';
  const m = /max-age=(\d+)/i.exec(cc);
  const ttlMs = m ? Math.max(60_000, Number(m[1]) * 1000) : 3_600_000;
  certCache = { certs, exp: now + ttlMs };
  return certs;
}

async function verifyFirebaseIdToken(token: string): Promise<{ uid: string; email: string; emailVerified: boolean } | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(b64UrlToBuffer(parts[0]).toString('utf8')) as Record<string, unknown>;
    payload = JSON.parse(b64UrlToBuffer(parts[1]).toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }

  if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.iss !== ISSUER || payload.aud !== PROJECT_ID) return null;
  if (typeof payload.sub !== 'string' || payload.sub.length < 1 || payload.sub.length > 128) return null;
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) return null;

  let certs: Record<string, string>;
  try {
    certs = await getGoogleCerts();
  } catch {
    return null;
  }
  const cert = certs[header.kid];
  if (!cert) return null;

  try {
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    const ok = verifier.verify(cert, b64UrlToBuffer(parts[2]));
    if (!ok) return null;
  } catch {
    return null;
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email.toLowerCase() : '',
    emailVerified: payload.email_verified === true,
  };
}

/**
 * Fetches caller's plan/role via Firestore v1 REST API using the caller's own ID token
 * (enforced by firestore.rules — no IAM or firebase-admin credentials required).
 */
async function readUserPlan(uid: string, email: string, emailVerified: boolean, idToken: string): Promise<{ plan: PlanTier; role: 'user' | 'admin' }> {
  const isBootstrappedAdmin = emailVerified && Boolean(ADMIN_EMAIL) && email === ADMIN_EMAIL;
  if (isBootstrappedAdmin) {
    return { plan: 'pro', role: 'admin' };
  }

  const cached = profileCache.get(uid);
  if (cached && cached.exp > Date.now()) {
    return { plan: cached.plan, role: cached.role };
  }

  let plan: PlanTier = 'free';
  let role: 'user' | 'admin' = 'user';
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(PROJECT_ID)}/databases/${encodeURIComponent(DATABASE_ID)}/documents/users/${encodeURIComponent(uid)}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${idToken}` },
      cache: 'no-store',
    });
    if (res.ok) {
      const doc = (await res.json()) as { fields?: Record<string, { stringValue?: string }> };
      const p = doc.fields?.plan?.stringValue;
      const r = doc.fields?.role?.stringValue;
      if (p === 'pro') plan = 'pro';
      if (r === 'admin') role = 'admin';
    }
  } catch {
    // Default to free/user on transient read failures
  }

  if (role === 'admin') plan = 'pro';
  profileCache.set(uid, { exp: Date.now() + 30_000, plan, role });
  return { plan, role };
}

function extractBearer(req: Request): string | null {
  const auth = req.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return m ? m[1].trim() : null;
}

const jsonErr = (error: string, status: number, extraHeaders?: Record<string, string>) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { 'content-type': 'application/json', ...(extraHeaders ?? {}) },
  });

export async function verifyRequestUser(req: Request): Promise<VerifiedUser | null> {
  const token = extractBearer(req);
  if (!token) return null;
  const decoded = await verifyFirebaseIdToken(token);
  if (!decoded) return null;
  const { plan, role } = await readUserPlan(decoded.uid, decoded.email, decoded.emailVerified, token);
  return {
    uid: decoded.uid,
    email: decoded.email,
    emailVerified: decoded.emailVerified,
    plan,
    role,
    idToken: token,
  };
}

export async function requireAuth(
  req: Request,
  opts?: { bucket?: QuotaBucket; requirePro?: boolean; requireAdmin?: boolean }
): Promise<{ ok: true; user: VerifiedUser } | { ok: false; response: Response }> {
  const user = await verifyRequestUser(req);
  if (!user) {
    return {
      ok: false,
      response: jsonErr('Please sign in with Google to use this feature. Open the More tab → Account.', 401),
    };
  }
  if (!user.emailVerified) {
    return {
      ok: false,
      response: jsonErr('Please verify your email address before continuing.', 403),
    };
  }
  if (opts?.requireAdmin && user.role !== 'admin') {
    return {
      ok: false,
      response: jsonErr('Admin access required.', 403),
    };
  }
  if (opts?.requirePro && user.plan !== 'pro' && user.role !== 'admin') {
    return {
      ok: false,
      response: jsonErr('Pro plan required for this feature. Open More → Account to check your plan.', 403),
    };
  }
  if (opts?.bucket) {
    const q = consumeQuota(user.uid, user.role === 'admin' ? 'pro' : user.plan, opts.bucket);
    if (!q.ok) {
      return {
        ok: false,
        response: jsonErr(
          q.error,
          q.status,
          q.retryAfterSec ? { 'retry-after': String(q.retryAfterSec) } : undefined
        ),
      };
    }
  }
  return { ok: true, user };
}

/**
 * Allows direct access to prediction tools while paywalls are disabled,
 * protected by per-IP burst rate limiting to keep upstream APIs healthy.
 */
export async function allowOpenAccess(
  req: Request,
  routeKey: string,
  maxPerMin = 40
): Promise<{ ok: true } | { ok: false; response: Response }> {
  const limited = checkIpRateLimit(req, routeKey, maxPerMin);
  if (!limited.ok) return limited;
  return { ok: true };
}

export function buildAccountPayload(user: VerifiedUser) {
  const effectivePlan: PlanTier = user.role === 'admin' ? 'pro' : user.plan;
  return {
    uid: user.uid,
    email: user.email,
    plan: user.plan,
    role: user.role,
    limits: PLAN_LIMITS[effectivePlan].daily,
    usage: getUserUsage(user.uid),
  };
}
