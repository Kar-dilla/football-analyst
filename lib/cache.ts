import fs from 'node:fs';
import path from 'node:path';

interface L1Entry {
  exp: number;
  p: Promise<unknown>;
}

interface DiskEntry {
  exp: number;
  v: unknown;
}

const MAX_L1 = 500;
const MAX_DISK = 400;
const CACHE_DIR = path.resolve(process.cwd(), '.cache');
const CACHE_FILE = path.join(CACHE_DIR, 'fa-cache.json');

const l1 = new Map<string, L1Entry>();
let diskLoaded = false;
let diskMap = new Map<string, DiskEntry>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function ensureDiskLoaded(): void {
  if (diskLoaded) return;
  diskLoaded = true;
  try {
    if (!fs.existsSync(CACHE_FILE)) return;
    const raw = fs.readFileSync(CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, DiskEntry>;
    const now = Date.now();
    if (parsed && typeof parsed === 'object') {
      for (const [k, entry] of Object.entries(parsed)) {
        if (entry && typeof entry.exp === 'number' && entry.exp > now && 'v' in entry) {
          diskMap.set(k, entry);
        }
      }
    }
  } catch {
    diskMap = new Map();
  }
}

function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    try {
      const now = Date.now();
      for (const [k, entry] of diskMap) {
        if (entry.exp <= now) diskMap.delete(k);
      }
      while (diskMap.size > MAX_DISK) {
        const first = diskMap.keys().next().value;
        if (first === undefined) break;
        diskMap.delete(first);
      }
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
      const obj: Record<string, DiskEntry> = {};
      for (const [k, entry] of diskMap) obj[k] = entry;
      fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
      fs.renameSync(tmp, CACHE_FILE);
    } catch {
      // Read-only or ephemeral FS — L1 cache remains active
    }
  }, 500);
  if (typeof flushTimer === 'object' && flushTimer && 'unref' in flushTimer) {
    flushTimer.unref();
  }
}

function evictL1IfNeeded(): void {
  const now = Date.now();
  if (l1.size <= MAX_L1) return;
  for (const [k, entry] of l1) {
    if (entry.exp <= now) l1.delete(k);
  }
  while (l1.size > MAX_L1) {
    const first = l1.keys().next().value;
    if (first === undefined) break;
    l1.delete(first);
  }
}

function isSerializable(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return true;
  try {
    const s = JSON.stringify(v);
    return typeof s === 'string' && s.length <= 250_000;
  } catch {
    return false;
  }
}

async function readSupabaseCache(key: string): Promise<DiskEntry | null> {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return null;
  try {
    const { db } = await import('@/lib/supabase');
    const { data, error } = await db()
      .from('api_cache')
      .select('value, expires_at')
      .eq('key', key)
      .maybeSingle();
    if (error || !data) return null;
    const exp = Date.parse(String(data.expires_at));
    if (!Number.isFinite(exp) || exp <= Date.now()) return null;
    return { exp, v: data.value };
  } catch {
    return null;
  }
}

function writeSupabaseCache(key: string, v: unknown, exp: number): void {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return;
  if (!isSerializable(v)) return;
  void (async () => {
    try {
      const { db } = await import('@/lib/supabase');
      await db()
        .from('api_cache')
        .upsert({ key, value: v, expires_at: new Date(exp).toISOString() }, { onConflict: 'key' });
    } catch {
      // Optional shared cache table may not exist yet
    }
  })();
}

/**
 * Multi-tier shared cache:
 * - L1: Bounded in-memory Map (deduplicates concurrent in-flight promises)
 * - L2: Atomic file-backed JSON cache (.cache/fa-cache.json) surviving process restarts
 * - L3: Optional Supabase `api_cache` table when SUPABASE_URL & SUPABASE_SERVICE_KEY are set
 */
export async function getOrSet<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = l1.get(key);
  if (hit && hit.exp > now) return hit.p as Promise<T>;

  const p = Promise.resolve().then(async () => {
    ensureDiskLoaded();
    const dHit = diskMap.get(key);
    if (dHit && dHit.exp > Date.now()) {
      return dHit.v as T;
    }
    if (dHit) diskMap.delete(key);

    const sHit = await readSupabaseCache(key);
    if (sHit && sHit.exp > Date.now()) {
      if (isSerializable(sHit.v)) {
        diskMap.set(key, sHit);
        scheduleFlush();
      }
      return sHit.v as T;
    }

    const fresh = await fn();
    const exp = Date.now() + ttlMs;
    if (ttlMs >= 30_000 && isSerializable(fresh)) {
      diskMap.set(key, { exp, v: fresh });
      scheduleFlush();
      writeSupabaseCache(key, fresh, exp);
    }
    return fresh;
  });

  l1.set(key, { exp: now + ttlMs, p });
  evictL1IfNeeded();
  p.catch(() => {
    if (l1.get(key)?.p === p) l1.delete(key);
  });
  return p;
}

export function cacheStats(): { l1Entries: number; diskEntries: number; sharedDbEnabled: boolean } {
  ensureDiskLoaded();
  return {
    l1Entries: l1.size,
    diskEntries: diskMap.size,
    sharedDbEnabled: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY),
  };
}
