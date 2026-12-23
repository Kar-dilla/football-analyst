import fs from 'node:fs';
import path from 'node:path';

export type PlanTier = 'free' | 'pro';
export type QuotaBucket = 'analysis' | 'extract' | 'odds' | 'live' | 'dailyScan' | 'liveScan';

export interface PlanLimits {
  daily: Record<QuotaBucket, number>;
  burstPerMin: Record<QuotaBucket, number>;
}

export const PLAN_LIMITS: Record<PlanTier, PlanLimits> = {
  free: {
    daily: {
      analysis: 5,
      extract: 5,
      odds: 5,
      live: 3,
      dailyScan: 8,
      liveScan: 0, // Pro only
    },
    burstPerMin: {
      analysis: 4,
      extract: 4,
      odds: 4,
      live: 3,
      dailyScan: 6,
      liveScan: 0,
    },
  },
  pro: {
    daily: {
      analysis: 150,
      extract: 100,
      odds: 200,
      live: 200,
      dailyScan: 200,
      liveScan: 200,
    },
    burstPerMin: {
      analysis: 20,
      extract: 15,
      odds: 20,
      live: 20,
      dailyScan: 25,
      liveScan: 25,
    },
  },
};

const CACHE_DIR = path.resolve(process.cwd(), '.cache');
const QUOTA_FILE = path.join(CACHE_DIR, 'fa-quotas.json');

interface DailyRecord {
  day: string;
  counts: Partial<Record<QuotaBucket, number>>;
}

let loaded = false;
let dailyMap = new Map<string, DailyRecord>();
const burstMap = new Map<string, number[]>();
const ipBurstMap = new Map<string, number[]>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

const todayKey = () => new Date().toISOString().slice(0, 10);

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  try {
    if (!fs.existsSync(QUOTA_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf8')) as Record<string, DailyRecord>;
    const today = todayKey();
    if (raw && typeof raw === 'object') {
      for (const [uid, rec] of Object.entries(raw)) {
        if (rec && rec.day === today && rec.counts && typeof rec.counts === 'object') {
          dailyMap.set(uid, rec);
        }
      }
    }
  } catch {
    dailyMap = new Map();
  }
}

function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    try {
      const today = todayKey();
      for (const [uid, rec] of dailyMap) {
        if (rec.day !== today) dailyMap.delete(uid);
      }
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      const tmp = `${QUOTA_FILE}.${process.pid}.tmp`;
      const obj: Record<string, DailyRecord> = {};
      for (const [uid, rec] of dailyMap) obj[uid] = rec;
      fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
      fs.renameSync(tmp, QUOTA_FILE);
    } catch {
      // Read-only FS: keep in-memory quota tracking
    }
  }, 500);
  if (typeof flushTimer === 'object' && flushTimer && 'unref' in flushTimer) {
    flushTimer.unref();
  }
}

function recordBurst(map: Map<string, number[]>, key: string, maxPerMin: number): { ok: boolean; retryAfterSec: number } {
  const now = Date.now();
  const windowMs = 60_000;
  const arr = (map.get(key) ?? []).filter((t) => now - t < windowMs);
  if (arr.length >= maxPerMin) {
    const oldest = arr[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
    map.set(key, arr);
    return { ok: false, retryAfterSec };
  }
  arr.push(now);
  map.set(key, arr);
  if (map.size > 5000) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  return { ok: true, retryAfterSec: 0 };
}

export function getUserUsage(uid: string): Record<QuotaBucket, number> {
  ensureLoaded();
  const today = todayKey();
  const rec = dailyMap.get(uid);
  const c = rec && rec.day === today ? rec.counts : {};
  return {
    analysis: c.analysis ?? 0,
    extract: c.extract ?? 0,
    odds: c.odds ?? 0,
    live: c.live ?? 0,
    dailyScan: c.dailyScan ?? 0,
    liveScan: c.liveScan ?? 0,
  };
}

export function consumeQuota(
  uid: string,
  plan: PlanTier,
  bucket: QuotaBucket
): { ok: true; remaining: number; limit: number } | { ok: false; status: number; error: string; retryAfterSec?: number } {
  ensureLoaded();
  const limits = PLAN_LIMITS[plan];
  const dailyLimit = limits.daily[bucket];
  const burstLimit = limits.burstPerMin[bucket];

  if (dailyLimit <= 0) {
    return {
      ok: false,
      status: 403,
      error: 'This feature is available on the Pro plan. Open More → Account to check your plan.',
    };
  }

  const burst = recordBurst(burstMap, `${uid}:${bucket}`, burstLimit);
  if (!burst.ok) {
    return {
      ok: false,
      status: 429,
      error: `Too many requests. Please wait ${burst.retryAfterSec}s and try again.`,
      retryAfterSec: burst.retryAfterSec,
    };
  }

  const today = todayKey();
  let rec = dailyMap.get(uid);
  if (!rec || rec.day !== today) {
    rec = { day: today, counts: {} };
    dailyMap.set(uid, rec);
  }
  const used = rec.counts[bucket] ?? 0;
  if (used >= dailyLimit) {
    return {
      ok: false,
      status: 429,
      error: `Daily ${plan} limit reached (${dailyLimit}/day). Limits reset at 00:00 UTC.`,
    };
  }

  rec.counts[bucket] = used + 1;
  scheduleFlush();
  return { ok: true, remaining: dailyLimit - (used + 1), limit: dailyLimit };
}

export function checkIpRateLimit(
  req: Request,
  routeKey: string,
  maxPerMin = 30
): { ok: true } | { ok: false; response: Response } {
  const fwd = req.headers.get('x-forwarded-for') ?? '';
  const ip = fwd.split(',')[0]?.trim() || req.headers.get('x-real-ip')?.trim() || 'unknown';
  const r = recordBurst(ipBurstMap, `${ip}:${routeKey}`, maxPerMin);
  if (!r.ok) {
    return {
      ok: false,
      response: new Response(
        JSON.stringify({ error: `Rate limit exceeded. Try again in ${r.retryAfterSec}s.` }),
        {
          status: 429,
          headers: {
            'content-type': 'application/json',
            'retry-after': String(r.retryAfterSec),
          },
        }
      ),
    };
  }
  return { ok: true };
}
