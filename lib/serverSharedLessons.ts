import crypto from 'node:crypto';
import firebaseConfig from '@/firebase-applet-config.json';
import { getOrSet } from '@/lib/cache';
import type { LossCauseType, LossPostMortem } from '@/lib/gemini';
import { lessonKeyOf, selectRelevantLessons } from '@/lib/lossLessons';
import type { LossLesson } from '@/lib/lossLessons';

const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${firebaseConfig.firestoreDatabaseId}/documents`;
const CACHE_TTL_MS = 5 * 60_000;

interface FsValue {
  stringValue?: string;
  integerValue?: string;
  doubleValue?: number;
  booleanValue?: boolean;
  timestampValue?: string;
  arrayValue?: { values?: FsValue[] };
}

interface FsDoc {
  name?: string;
  fields?: Record<string, FsValue>;
}

export interface ServerSharedResultItem {
  resultId: string;
  outcome: 'won' | 'lost';
  competitionId: string;
  market: string;
  side: string;
  line?: number;
  probability: number;
  matchKey: string;
  matchLabel: string;
  home: string;
  away: string;
  label: string;
  settledAt?: string;
}

const sVal = (f: Record<string, FsValue> | undefined, k: string): string => f?.[k]?.stringValue ?? '';
const nVal = (f: Record<string, FsValue> | undefined, k: string): number | undefined => {
  const v = f?.[k];
  if (!v) return undefined;
  if (typeof v.doubleValue === 'number' && Number.isFinite(v.doubleValue)) return v.doubleValue;
  if (typeof v.integerValue === 'string') {
    const n = Number(v.integerValue);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
};
const arrVal = (f: Record<string, FsValue> | undefined, k: string): string[] =>
  (f?.[k]?.arrayValue?.values ?? []).map((x) => x.stringValue ?? '').filter(Boolean);

function parseLessonDoc(doc: FsDoc): LossLesson | null {
  const f = doc.fields;
  if (!f) return null;
  const id = sVal(f, 'lessonId');
  const lesson = sVal(f, 'lesson');
  const home = sVal(f, 'home');
  const away = sVal(f, 'away');
  const market = sVal(f, 'market');
  const side = sVal(f, 'side');
  if (!id || !lesson || !home || !away || !market || !side) return null;
  const outcome: 'won' | 'lost' = sVal(f, 'outcome') === 'won' ? 'won' : 'lost';
  const line = nVal(f, 'line');
  const appliesRaw = sVal(f, 'appliesTo');
  const appliesTo: LossPostMortem['appliesTo'] =
    appliesRaw === 'market' || appliesRaw === 'league_market' || appliesRaw === 'team' || appliesRaw === 'general'
      ? appliesRaw
      : 'league_market';
  return {
    id,
    outcome,
    home,
    away,
    match: sVal(f, 'match') || `${home} vs ${away}`,
    competitionId: sVal(f, 'competitionId') || 'unknown',
    market,
    side,
    ...(line !== undefined ? { line } : {}),
    label: sVal(f, 'label') || `${market} ${side}`,
    summary: sVal(f, 'summary'),
    causeType: (sVal(f, 'causeType') || (outcome === 'won' ? 'repeatable_edge' : 'variance')) as LossCauseType,
    hiddenFactors: arrVal(f, 'hiddenFactors'),
    lesson,
    appliesTo,
    sources: arrVal(f, 'sources'),
    checkedAt: sVal(f, 'checkedAt') || new Date(0).toISOString(),
    active: true,
    shared: true,
  };
}

function parseResultDoc(doc: FsDoc): ServerSharedResultItem | null {
  const f = doc.fields;
  if (!f) return null;
  const resultId = sVal(f, 'resultId');
  const matchLabel = sVal(f, 'matchLabel');
  const market = sVal(f, 'market');
  const side = sVal(f, 'side');
  const prob = nVal(f, 'probability');
  if (!resultId || !matchLabel || !market || !side || prob === undefined) return null;
  const parts = matchLabel.split(/\s+vs\.?\s+/i).map((x) => x.trim()).filter(Boolean);
  if (parts.length !== 2) return null;
  const outcome: 'won' | 'lost' = sVal(f, 'outcome') === 'won' ? 'won' : 'lost';
  const line = nVal(f, 'line');
  const settledAt = sVal(f, 'settledAt') || undefined;
  return {
    resultId,
    outcome,
    competitionId: sVal(f, 'competitionId') || 'unknown',
    market,
    side,
    ...(line !== undefined ? { line } : {}),
    probability: prob,
    matchKey: sVal(f, 'matchKey'),
    matchLabel,
    home: parts[0],
    away: parts[1],
    label: sVal(f, 'label') || `${market} ${side}`,
    ...(settledAt ? { settledAt } : {}),
  };
}

async function fetchCollection(name: string, pageSize = 150): Promise<FsDoc[]> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 7000);
  try {
    const res = await fetch(`${FIRESTORE_BASE}:runQuery`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: name }],
          limit: pageSize,
        },
      }),
      signal: ctl.signal,
      cache: 'no-store',
    });
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<{ document?: FsDoc }>;
    if (!Array.isArray(rows)) return [];
    return rows.map((r) => r.document).filter((d): d is FsDoc => !!d && !!d.fields);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchSharedLessonsServer(forceFresh = false): Promise<LossLesson[]> {
  const load = async () => {
    const docs = await fetchCollection('sharedLessons', 150);
    return docs
      .map(parseLessonDoc)
      .filter((x): x is LossLesson => x !== null)
      .sort((a, b) => (b.checkedAt ?? '').localeCompare(a.checkedAt ?? ''));
  };
  if (forceFresh) return load();
  return getOrSet<LossLesson[]>('fs:sharedLessons:server', CACHE_TTL_MS, load);
}

export async function fetchSharedResultsServer(): Promise<ServerSharedResultItem[]> {
  const docs = await fetchCollection('sharedResults', 200);
  return docs
    .map(parseResultDoc)
    .filter((x): x is ServerSharedResultItem => x !== null)
    .sort((a, b) => (b.settledAt ?? '').localeCompare(a.settledAt ?? ''));
}

/**
 * Merges client-supplied lessons with server-fetched shared Firestore memory so
 * Analyze, Best Picks, and Daily News always leverage pooled Win & Loss lessons
 * even on brand-new devices or before sign-in.
 */
export async function mergeWithServerLessons(
  clientLessons: string[] | undefined,
  target: { home?: string; away?: string; competitionId?: string; market?: string; markets?: string[] },
  max = 6,
): Promise<string[]> {
  const cleaned = (clientLessons ?? []).map((s) => s.trim()).filter(Boolean).slice(0, max);
  if (cleaned.length >= max) return cleaned;
  try {
    const shared = await fetchSharedLessonsServer();
    if (shared.length === 0) return cleaned;
    const serverPicked = selectRelevantLessons(shared, target, max);
    const seen = new Set(cleaned);
    const out = [...cleaned];
    for (const line of serverPicked) {
      if (out.length >= max) break;
      if (!seen.has(line)) {
        seen.add(line);
        out.push(line);
      }
    }
    return out;
  } catch {
    return cleaned;
  }
}

export function lessonIdForSharedResult(r: ServerSharedResultItem): string {
  return lessonKeyOf({
    home: r.home,
    away: r.away,
    market: r.market,
    side: r.side,
    line: r.line,
    outcome: r.outcome,
  });
}

let cachedAccessToken: { token: string; exp: number } | null = null;

async function getServiceAccountToken(): Promise<string | null> {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw || !raw.trim()) return null;
  if (cachedAccessToken && cachedAccessToken.exp > Date.now() + 60_000) {
    return cachedAccessToken.token;
  }
  try {
    const sa = JSON.parse(raw) as { client_email?: string; private_key?: string; token_uri?: string };
    if (!sa.client_email || !sa.private_key) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    const b64u = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const header = b64u({ alg: 'RS256', typ: 'JWT' });
    const claims = b64u({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/datastore',
      aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
      iat: nowSec,
      exp: nowSec + 3600,
    });
    const sign = crypto.createSign('RSA-SHA256');
    sign.update(`${header}.${claims}`);
    const sig = sign.sign(sa.private_key.replace(/\\n/g, '\n'), 'base64url');
    const jwt = `${header}.${claims}.${sig}`;

    const res = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) return null;
    cachedAccessToken = { token: data.access_token, exp: Date.now() + (data.expires_in ?? 3000) * 1000 };
    return data.access_token;
  } catch {
    return null;
  }
}

export async function canWriteSharedLessonsFromServer(): Promise<boolean> {
  return !!(process.env.FIREBASE_SERVICE_ACCOUNT_JSON && process.env.FIREBASE_SERVICE_ACCOUNT_JSON.trim());
}

/**
 * Writes an analyzed match lesson to Firestore /sharedLessons/{lessonId}
 * when FIREBASE_SERVICE_ACCOUNT_JSON is configured on the server.
 */
export async function writeSharedLessonServer(
  item: ServerSharedResultItem,
  lessonId: string,
  audit: LossPostMortem,
): Promise<boolean> {
  const token = await getServiceAccountToken();
  if (!token) return false;
  const nowIso = new Date().toISOString();
  const strList = (xs: string[], maxItems: number, maxLen: number) => ({
    arrayValue: {
      values: xs.slice(0, maxItems).map((x) => ({ stringValue: x.slice(0, maxLen) })),
    },
  });
  const fields: Record<string, unknown> = {
    lessonId: { stringValue: lessonId.slice(0, 120) },
    ownerId: { stringValue: 'server_cron' },
    outcome: { stringValue: item.outcome },
    home: { stringValue: item.home.slice(0, 100) },
    away: { stringValue: item.away.slice(0, 100) },
    match: { stringValue: item.matchLabel.slice(0, 210) },
    competitionId: { stringValue: item.competitionId.slice(0, 64) },
    market: { stringValue: item.market.slice(0, 40) },
    side: { stringValue: item.side.slice(0, 20) },
    label: { stringValue: item.label.slice(0, 200) },
    summary: { stringValue: audit.summary.slice(0, 260) },
    causeType: { stringValue: audit.causeType.slice(0, 40) },
    hiddenFactors: strList(audit.hiddenFactors ?? [], 4, 160),
    lesson: { stringValue: audit.lesson.slice(0, 200) },
    appliesTo: { stringValue: audit.appliesTo },
    sources: strList(audit.sources ?? [], 3, 240),
    checkedAt: { stringValue: (audit.checkedAt || nowIso).slice(0, 40) },
    createdAt: { timestampValue: nowIso },
    updatedAt: { timestampValue: nowIso },
  };
  if (typeof item.line === 'number' && Number.isFinite(item.line)) {
    fields.line = { doubleValue: item.line };
  }
  try {
    const res = await fetch(`${FIRESTORE_BASE}/sharedLessons/${encodeURIComponent(lessonId)}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ fields }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
