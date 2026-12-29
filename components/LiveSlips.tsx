'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { allCompetitions, getCompetition } from '@/lib/registry';
import { espnSlug } from '@/lib/espnSlug';
import { activeMonitoredMatchKeys, analyzeLossGuard, DEFAULT_GUARD_PREFS, evaluateLegGuard, extractFacts, loadGuardPrefs } from '@/lib/lossGuard';
import type { GuardPrefs } from '@/lib/lossGuard';
import { selectRelevantLessons } from '@/lib/lossLessons';
import { evaluatePreMatchAnomaly } from '@/lib/anomalyGuard';
import {
  HARD_MAX_P,
  HARD_MIN_P,
  MAX_LEGS_LIMIT,
  bookOddOf,
  buildSlips,
  confidenceOf,
  evOf,
  normalizeFilters,
  topSinglesOf,
} from '@/lib/dailySlips';
import type { DailyFilters, DailyLeg, DailySlip, RankMode } from '@/lib/dailySlips';
import type { SlipLeg } from '@/lib/slip';
import { useApp } from '@/components/AppProvider';
import { apiFetch } from '@/lib/apiFetch';
import { monitoredFromDailyLeg, monitoredFromTicket, monitorIdOf, ticketIdOf, ticketLegMonitorId } from '@/lib/monitor';
import { loadSettings } from '@/lib/settings';
import { formatAmt, suggestStake } from '@/lib/stake';
import type { BankrollPrefs } from '@/lib/stake';
import { resultKey } from '@/lib/settleLeg';
import type { LegOutcome } from '@/lib/settleLeg';
import { LIVE_KEY, loadStored, saveStored } from '@/lib/slipStore';
import { EmptyState, Notice, Stat } from '@/components/ui';

const DEFAULT_LIVE_MARGIN = 0.08;

interface Used { markets: string[]; leagues: string[]; minMin: number; maxMin: number }
interface Scan { slips: DailySlip[]; legs: number; builtAt: number; filters: DailyFilters; scanned: DailyFilters; used: Used }
interface Form {
  minP: string;
  maxP: string;
  minMin: string;
  maxMin: string;
  maxLegs: string;
  minOdds: string;
  target: string;
  onlyTarget: boolean;
  strictTarget: boolean;
  estMargin: string;
  rankMode: RankMode;
  skipNoLiveStats: boolean;
  markets: string[];
  allLeagues: boolean;
  leagues: string[];
  full: boolean;
  shared: string;
}
interface Store { builtAt: number; scan: Scan | null; games: DailyLeg[]; form: Form }
let cache: Store | null = null;

const MARKETS: string[] = ['goals', 'btts', 'result', 'doublechance', 'nextgoal', 'corners', 'cards', 'handicap', 'fhdc'];
const MARKET_LABELS: Record<string, string> = {
  goals: 'Goals', btts: 'BTTS', result: 'Result', doublechance: 'Double chance',
  nextgoal: 'Next goal', corners: 'Corners', cards: 'Cards',
  handicap: 'Handicap', fhdc: '1H DC',
};

const PRESETS: { id: string; label: string; markets: string[] }[] = [
  { id: 'all', label: 'All', markets: MARKETS },
  { id: 'goals', label: 'Goals', markets: ['goals'] },
  { id: 'btts', label: 'BTTS', markets: ['btts'] },
  { id: 'result', label: 'Result / DC', markets: ['result', 'doublechance'] },
  { id: 'nextgoal', label: 'Next goal', markets: ['nextgoal'] },
  { id: 'corners', label: 'Corners', markets: ['corners'] },
  { id: 'cards', label: 'Cards', markets: ['cards'] },
];

const WINDOWS: { id: string; label: string; lo: string; hi: string }[] = [
  { id: '1h', label: "20'–35'", lo: '20', hi: '35' },
  { id: '2h', label: "55'–75'", lo: '55', hi: '75' },
  { id: 'std', label: "15'–80'", lo: '15', hi: '80' },
  { id: 'full', label: "1'–90'", lo: '1', hi: '90' },
];

const FORM0: Form = {
  minP: '75',
  maxP: '88',
  minMin: '15',
  maxMin: '80',
  maxLegs: '20',
  minOdds: '1.10',
  target: '',
  onlyTarget: false,
  strictTarget: true,
  estMargin: String(Math.round(DEFAULT_LIVE_MARGIN * 100)),
  rankMode: 'safe',
  skipNoLiveStats: false,
  markets: MARKETS,
  allLeagues: true,
  leagues: [],
  full: false,
  shared: '0',
};

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
function mergeForm(raw: unknown): Form {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const base = FORM0 as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { ...base };
  for (const k of Object.keys(base)) {
    if (k === 'rankMode') continue;
    const a = r[k];
    const b = base[k];
    if (Array.isArray(b) ? Array.isArray(a) && a.every((x) => typeof x === 'string') : typeof a === typeof b) out[k] = a;
  }
  out.rankMode = r.rankMode === 'value' ? 'value' : 'safe';
  return out as unknown as Form;
}
function remember(p: Partial<Store>): Store {
  const st: Store = { builtAt: 0, scan: null, games: [], form: FORM0, ...(cache ?? {}), ...p };
  cache = st;
  return st;
}
const okScan = (x: unknown): x is Scan => {
  const s = x as Partial<Scan> | null;
  const u = s?.used as Partial<Used> | undefined;
  return (
    !!s &&
    typeof s === 'object' &&
    Array.isArray(s.slips) &&
    s.slips.every((v) => !!v && Array.isArray(v.legs)) &&
    typeof s.legs === 'number' &&
    typeof s.builtAt === 'number' &&
    !!s.filters &&
    typeof s.filters === 'object' &&
    !!s.scanned &&
    typeof s.scanned === 'object' &&
    !!u &&
    Array.isArray(u.markets) &&
    Array.isArray(u.leagues) &&
    typeof u.minMin === 'number' &&
    typeof u.maxMin === 'number'
  );
};
const legsOf = (v: unknown): DailyLeg[] => (Array.isArray(v) ? v.filter((l) => !!l && typeof l.probability === 'number') : []);
function changed(cur: DailyFilters, old: DailyFilters, u: Used, w: Used): boolean {
  const sub = (a: string[], b: string[]) => a.every((x) => b.includes(x));
  const leaguesWider = w.leagues.length > 0 && (u.leagues.length === 0 || !sub(u.leagues, w.leagues));
  return (
    cur.minP < old.minP - 1e-9 ||
    cur.maxP > old.maxP + 1e-9 ||
    cur.minLegOdds < old.minLegOdds - 1e-9 ||
    (cur.fullStatsOnly && !old.fullStatsOnly) ||
    !sub(u.markets, w.markets) ||
    u.minMin < w.minMin ||
    u.maxMin > w.maxMin ||
    leaguesWider
  );
}
const pct = (x: number) => (x * 100).toFixed(1);
const pc = (x: number) => Number((x * 100).toFixed(1));
const winOf = (s: DailySlip) => (s.odds > 0 ? 1 / s.odds : s.probability);
const winText = (s: DailySlip) => (winOf(s) < 0.05 ? (winOf(s) * 100).toFixed(2) : pct(s.probability));
const oneIn = (s: DailySlip) => (winOf(s) > 0 ? Math.round(1 / winOf(s)).toLocaleString() : '');
const num = (s: string) => (s.trim() === '' ? NaN : Number(s));
const flip = (xs: string[], x: string) => (xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x]);
const pricedText = (s: DailySlip, fallback: number) => {
  const ts = s.legs.map((l) => Date.parse(l.pricedAt ?? '')).filter((x) => Number.isFinite(x));
  return new Date(ts.length ? Math.max(...ts) : fallback).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};
const legOddKey = (l: Pick<DailyLeg, 'competitionId' | 'home' | 'away' | 'label'>) =>
  `${l.competitionId}|${l.home}|${l.away}|${l.label}`.trim().toLowerCase();

const ROW = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 4px' } as const;
const GRID2 = { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 } as const;
const FILTER_LABEL = { fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--muted)' } as const;

function Pill({ active, onClick, disabled, children }: { active: boolean; onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      style={{
        minHeight: 34,
        padding: '0 12px',
        borderRadius: 'var(--r-pill)',
        border: `1px solid ${active ? 'var(--accent-line)' : 'var(--border-strong)'}`,
        background: active ? 'var(--accent-soft)' : 'var(--surface-2)',
        color: active ? 'var(--accent)' : 'var(--muted)',
        fontSize: 13,
        fontWeight: active ? 700 : 600,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.45 : 1,
      }}
    >
      {children}
    </button>
  );
}

export default function LiveSlips() {
  const { addLeg, addMonitored, addMonitoredBatch, removeMonitored, removeMonitoredBatch, isMonitored, picks, monitored, lessons, sharedResults, notify } = useApp();
  const [scan, setScan] = useState<Scan | null>(cache?.scan ?? null);
  const [games, setGames] = useState<DailyLeg[]>(cache?.games ?? []);
  const [progress, setProgress] = useState<{ n: number; m: number; found: number } | null>(null);
  const [msg, setMsg] = useState('');
  const [guardSkipMsg, setGuardSkipMsg] = useState('');
  const [guardPrefs, setGuardPrefs] = useState<GuardPrefs>(DEFAULT_GUARD_PREFS);
  const [form, setForm] = useState<Form>(cache?.form ?? FORM0);
  const [manualOdds, setManualOdds] = useState<Record<string, number>>({});
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editVal, setEditVal] = useState('');
  const [results, setResults] = useState<Record<string, LegOutcome>>({});
  const [checkingResults, setCheckingResults] = useState(false);
  const [bankPrefs, setBankPrefs] = useState<BankrollPrefs>({});
  useEffect(() => {
    const s = loadSettings();
    setBankPrefs({ bankroll: s.bankroll, unitSize: s.unitSize });
    setGuardPrefs(loadGuardPrefs());
  }, []);
  const guardReport = useMemo(() => {
    const ownKeys = new Set(extractFacts(picks).map((f) => `${f.matchKey}|${f.market}|${f.side}|${f.line ?? ''}`));
    const extra = sharedResults.filter((f) => !ownKeys.has(`${f.matchKey}|${f.market}|${f.side}|${f.line ?? ''}`));
    return analyzeLossGuard(picks, monitored, (id) => getCompetition(id)?.name ?? id.toUpperCase(), extra);
  }, [picks, monitored, sharedResults]);
  const activeMonKeys = useMemo(() => activeMonitoredMatchKeys(monitored), [monitored]);
  const filterLiveGuard = (ls: DailyLeg[]): { kept: DailyLeg[]; skipped: number; reasons: string[] } => {
    const kept: DailyLeg[] = [];
    const counts = new Map<string, number>();
    let skipped = 0;
    for (const l of ls) {
      const ev = evaluateLegGuard(l, guardReport, guardPrefs, activeMonKeys);
      if (ev.blocked) {
        skipped++;
        const r = ev.reason ?? 'Loss Guard';
        counts.set(r, (counts.get(r) ?? 0) + 1);
        continue;
      }
      const an = evaluatePreMatchAnomaly(l, null, lessons);
      if (an.severe) {
        skipped++;
        const r = an.reasons[0] ?? 'Repeat anomalous swings';
        counts.set(r, (counts.get(r) ?? 0) + 1);
        continue;
      }
      kept.push(l);
    }
    return { kept, skipped, reasons: Array.from(counts.entries()).map(([r, n]) => `${r} (${n})`) };
  };
  const [now, setNow] = useState(() => Date.now());
  const cancelled = useRef(false);
  const ctl = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seen = useRef(form);
  const scannable = allCompetitions().filter((c) => espnSlug(c.id));
  const set = (p: Partial<Form>) => setForm((f) => ({ ...f, ...p }));

  useEffect(() => {
    if (cache) return;
    const s = loadStored<Partial<Store>>(LIVE_KEY);
    if (!s) return;
    const raw: unknown = s.scan;
    const sc = okScan(raw) ? { ...raw, filters: normalizeFilters(raw.filters), scanned: normalizeFilters(raw.scanned) } : null;
    const st = remember({ builtAt: sc ? sc.builtAt : 0, scan: sc, games: legsOf(s.games), form: mergeForm(s.form) });
    setScan(st.scan);
    setGames(st.games);
    seen.current = st.form;
    setForm(st.form);
  }, []);

  const flush = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (cache) saveStored(LIVE_KEY, cache);
  };
  useEffect(() => {
    if (seen.current === form) return;
    seen.current = form;
    remember({ form });
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flush, 400);
  }, [form]);
  useEffect(() => {
    const h = () => { if (timer.current) flush(); };
    const v = () => { if (document.visibilityState === 'hidden') h(); };
    window.addEventListener('pagehide', h);
    document.addEventListener('visibilitychange', v);
    return () => { window.removeEventListener('pagehide', h); document.removeEventListener('visibilitychange', v); h(); };
  }, []);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(t);
  }, []);

  const attachManual = (ls: DailyLeg[], overrides: Record<string, number>): DailyLeg[] =>
    ls.map((l) => {
      const ov = overrides[legOddKey(l)];
      if (typeof ov === 'number' && Number.isFinite(ov) && ov >= 1.02 && ov <= 100) {
        return { ...l, bookOdds: ov, bookName: 'Manual' };
      }
      return { ...l, bookOdds: undefined, bookName: undefined };
    });

  const toFilters = (tv: number): DailyFilters =>
    normalizeFilters({
      minP: num(form.minP) / 100,
      maxP: num(form.maxP) / 100,
      dayOffsets: [0],
      mixDays: false,
      maxLegs: form.maxLegs.trim() === '' || form.maxLegs.trim() === FORM0.maxLegs ? undefined : num(form.maxLegs),
      minLegOdds: num(form.minOdds),
      fullStatsOnly: form.full,
      targetOdds: tv,
      onlyTarget: form.onlyTarget,
      strictTarget: form.strictTarget,
      estMargin: Number.isFinite(num(form.estMargin)) ? num(form.estMargin) / 100 : DEFAULT_LIVE_MARGIN,
      rankMode: form.rankMode,
      maxShared: num(form.shared),
    });

  const usedOf = (lo: number, hi: number): Used => ({
    markets: [...form.markets],
    leagues: form.allLeagues ? [] : [...form.leagues],
    minMin: lo,
    maxMin: hi,
  });

  function prepare() {
    const tv = form.target.trim() === '' ? 0 : Number(form.target);
    const lo = num(form.minMin);
    const hi = num(form.maxMin);
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo < 1 || hi > 120 || lo > hi) {
      setMsg('Check the minute range (1 to 120, from not after to).');
      return null;
    }
    if (!form.allLeagues && form.leagues.length === 0) {
      setMsg('Tick at least one league.');
      return null;
    }
    if (form.markets.length === 0) {
      setMsg('Tick at least one market.');
      return null;
    }
    if (tv !== 0 && !(tv >= 1.5 && tv <= 100)) {
      setMsg('My target odds must be between 1.5 and 100.');
      return null;
    }
    if (form.onlyTarget && tv === 0) {
      setMsg('Fill in My target odds to use Only my target.');
      return null;
    }
    return { lo, hi, f: toFilters(tv) };
  }

  async function run() {
    if (progress) return;
    const p = prepare();
    if (!p) return;
    const { lo, hi, f } = p;
    const used = usedOf(lo, hi);
    const leagues = scannable.filter((c) => form.allLeagues || form.leagues.includes(c.id));
    const merged = new Map<string, DailyLeg>();
    cancelled.current = false;
    setMsg('');
    for (let i = 0; i < leagues.length; i++) {
      if (cancelled.current) break;
      setProgress({ n: i + 1, m: leagues.length, found: merged.size });
      try {
        ctl.current = new AbortController();
        const res = await apiFetch('/api/live-slips', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            competitionId: leagues[i].id,
            filters: { minP: f.minP, maxP: f.maxP, markets: form.markets, minLegOdds: f.minLegOdds, minMinute: lo, maxMinute: hi, fullStatsOnly: form.full },
          }),
          signal: ctl.current.signal,
        });
        if (res.status === 429) {
          const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
          setMsg(errJson?.error || 'Rate limit reached. Wait a moment and try again.');
          break;
        }
        if (res.ok) {
          const j = (await res.json()) as { legs?: DailyLeg[] };
          for (const l of Array.isArray(j.legs) ? j.legs : []) {
            if (!l || typeof l.probability !== 'number') continue;
            const k = `${l.home}|${l.away}`.trim().toLowerCase();
            const cur = merged.get(k);
            if (!cur || l.probability > cur.probability) merged.set(k, l);
          }
        }
      } catch {
        // skip league that failed or was aborted
      }
    }
    setProgress(null);
    if (cancelled.current) { setMsg('Scan cancelled. Showing the previous result.'); return; }
    const allLegs = attachManual(Array.from(merged.values()), manualOdds);
    const statFiltered = form.skipNoLiveStats ? allLegs.filter((l) => l.liveQuality !== 'none') : allLegs;
    const guarded = filterLiveGuard(statFiltered);
    setGuardSkipMsg(guarded.skipped > 0 ? `Guard skipped ${guarded.skipped} live ${guarded.skipped === 1 ? 'leg' : 'legs'}: ${guarded.reasons.join(' · ')}` : '');
    const next: Scan = { slips: buildSlips(guarded.kept, f), legs: guarded.kept.length, builtAt: Date.now(), filters: f, scanned: f, used };
    saveStored(LIVE_KEY, remember({ builtAt: next.builtAt, scan: next, games: allLegs }));
    setScan(next);
    setGames(allLegs);
  }

  function rebuild() {
    if (progress || !scan) return;
    const p = prepare();
    if (!p) return;
    const u = usedOf(p.lo, p.hi);
    if (changed(p.f, scan.scanned, u, scan.used)) { setMsg('Filters changed beyond the saved scan. Tap Build to scan again.'); return; }
    const w = scan.used;
    const keep = (l: DailyLeg) =>
      (!l.market || !MARKETS.includes(l.market) || u.markets.includes(l.market) || (!!l.group && u.markets.includes(l.group))) &&
      (p.f.minLegOdds <= scan.scanned.minLegOdds || 1 / l.probability >= p.f.minLegOdds - 1e-9) &&
      ((p.lo <= w.minMin && p.hi >= w.maxMin) || l.minute === undefined || (l.minute >= p.lo && l.minute <= p.hi)) &&
      (!form.skipNoLiveStats || l.liveQuality !== 'none');
    const filtered = attachManual(games.filter(keep), manualOdds);
    const guarded = filterLiveGuard(filtered);
    setGuardSkipMsg(guarded.skipped > 0 ? `Guard skipped ${guarded.skipped} live ${guarded.skipped === 1 ? 'leg' : 'legs'}: ${guarded.reasons.join(' · ')}` : '');
    const next: Scan = { ...scan, slips: buildSlips(guarded.kept, p.f), legs: guarded.kept.length, filters: p.f };
    saveStored(LIVE_KEY, remember({ scan: next }));
    setScan(next);
    setMsg(`Rebuilt from ${guarded.kept.length} matching live ${guarded.kept.length === 1 ? 'leg' : 'legs'}.`);
  }

  function switchRankMode(mode: RankMode) {
    set({ rankMode: mode });
    if (scan && games.length > 0) {
      const nextFilters: DailyFilters = { ...scan.filters, rankMode: mode };
      const pool = attachManual(form.skipNoLiveStats ? games.filter((l) => l.liveQuality !== 'none') : games, manualOdds);
      const rebuilt: Scan = { ...scan, slips: buildSlips(pool, nextFilters), filters: nextFilters };
      saveStored(LIVE_KEY, remember({ scan: rebuilt }));
      setScan(rebuilt);
    }
  }

  function applyManualOdd(leg: DailyLeg, raw: string) {
    const k = legOddKey(leg);
    const v = Number(raw);
    const nextOverrides = { ...manualOdds };
    if (raw.trim() === '' || !Number.isFinite(v) || v < 1.02 || v > 100) {
      delete nextOverrides[k];
    } else {
      nextOverrides[k] = Math.round(v * 100) / 100;
    }
    setManualOdds(nextOverrides);
    setEditingKey(null);
    if (scan) {
      const updated = attachManual(games, nextOverrides);
      const pool = form.skipNoLiveStats ? updated.filter((l) => l.liveQuality !== 'none') : updated;
      const rebuilt: Scan = { ...scan, slips: buildSlips(pool, scan.filters) };
      saveStored(LIVE_KEY, remember({ scan: rebuilt, games: updated }));
      setGames(updated);
      setScan(rebuilt);
    }
  }

  async function checkResults() {
    if (!scan) return;
    const out: DailyLeg[] = [];
    const seenKeys = new Set<string>();
    const push = (l: DailyLeg) => {
      const k = resultKey(l);
      if (seenKeys.has(k)) return;
      seenKeys.add(k);
      out.push(l);
    };
    const pool = attachManual(form.skipNoLiveStats ? games.filter((l) => l.liveQuality !== 'none') : games, manualOdds);
    for (const l of topSinglesOf(pool, scan.filters.rankMode ?? 'safe', scan.filters.estMargin ?? DEFAULT_LIVE_MARGIN, 5)) push(l);
    for (const s of scan.slips) for (const l of s.legs) push(l);
    if (out.length === 0) return;

    setCheckingResults(true);
    try {
      const res = await apiFetch('/api/results', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ legs: out }),
      });
      if (!res.ok) { setMsg('Could not check results right now.'); return; }
      const j = (await res.json()) as { results?: Record<string, LegOutcome> };
      setResults((prev) => ({ ...prev, ...(j.results ?? {}) }));
    } catch {
      setMsg('Could not reach the score feed.');
    } finally {
      setCheckingResults(false);
    }
  }

  function toggleMonitorLeg(l: DailyLeg) {
    const id = monitorIdOf(l);
    if (isMonitored(id)) {
      removeMonitored(id);
      notify('Removed from Monitor');
      return;
    }
    const r = addMonitored(monitoredFromDailyLeg(l));
    if (r === 'full') { notify('Monitor list is full (100 legs)'); return; }
    notify('Saved — track results in Slips → Saved');
    void apiFetch('/api/results', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ legs: [l] }),
    }).then(async (resp) => {
      if (!resp.ok) return;
      const j = (await resp.json()) as { results?: Record<string, LegOutcome> };
      if (j.results) setResults((prev) => ({ ...prev, ...j.results }));
    }).catch(() => undefined);
  }

  function isTicketMonitored(title: string, legs: DailyLeg[]): boolean {
    if (legs.length === 0) return false;
    const tid = ticketIdOf(title, legs);
    return legs.every((l) => isMonitored(ticketLegMonitorId(tid, l)));
  }

  function toggleMonitorTicket(title: string, legs: DailyLeg[], ticketOdds: number, ticketProb: number) {
    if (legs.length === 0) return;
    const { games } = monitoredFromTicket(title, legs, ticketOdds, ticketProb);
    const ids = games.map((g) => g.id);
    if (ids.every((id) => isMonitored(id))) {
      removeMonitoredBatch(ids);
      notify(`Removed ${title} from Monitor`);
      return;
    }
    const r = addMonitoredBatch(games);
    if (r.full && r.added === 0) { notify('Monitor list is full (100 legs)'); return; }
    notify(r.full ? `Added ${r.added} legs (Monitor list full)` : `Monitoring full ticket: ${title} (${games.length} ${games.length === 1 ? 'leg' : 'legs'})`);
    void apiFetch('/api/results', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ legs }),
    }).then(async (resp) => {
      if (!resp.ok) return;
      const j = (await resp.json()) as { results?: Record<string, LegOutcome> };
      if (j.results) setResults((prev) => ({ ...prev, ...j.results }));
    }).catch(() => undefined);
  }

  function outcomeBadge(l: DailyLeg, showNotStarted = false) {
    const out = results[resultKey(l)];
    if (!out || out.status === 'pending') {
      if (!showNotStarted) return null;
      return <span className="badge" style={{ fontSize: 10, padding: '1px 7px', color: 'var(--muted)' }}>Not started</span>;
    }
    if (out.status === 'live') {
      return <span className="badge accent" style={{ fontSize: 10, padding: '1px 7px' }}>{out.badge}</span>;
    }
    if (out.status === 'won' || out.status === 'lost' || out.status === 'void') {
      return (
        <>
          {showNotStarted && <span className="badge" style={{ fontSize: 10, padding: '1px 7px' }}>Finished</span>}
          <span className={out.status === 'won' ? 'badge ok' : out.status === 'lost' ? 'badge bad' : 'badge'} style={{ fontSize: 10, padding: '1px 7px' }}>{out.badge}</span>
        </>
      );
    }
    return (
      <>
        {showNotStarted && <span className="badge" style={{ fontSize: 10, padding: '1px 7px' }}>Finished</span>}
        <span className="badge" style={{ fontSize: 10, padding: '1px 7px' }}>{out.badge}</span>
      </>
    );
  }

  function liveMetaBadges(l: DailyLeg) {
    const q = l.liveQuality;
    const t = l.liveTempo;
    return (
      <>
        {q === 'full' && <span className="badge ok" style={{ fontSize: 10, padding: '1px 6px' }}>Live stats</span>}
        {q === 'partial' && <span className="badge" style={{ fontSize: 10, padding: '1px 6px' }}>Partial stats</span>}
        {q === 'none' && <span className="badge warn" style={{ fontSize: 10, padding: '1px 6px' }}>No shot stats</span>}
        {typeof t === 'number' && t >= 1.12 && <span className="badge accent" style={{ fontSize: 10, padding: '1px 6px' }}>High tempo ×{t.toFixed(2)}</span>}
        {typeof t === 'number' && t <= 0.88 && <span className="badge" style={{ fontSize: 10, padding: '1px 6px' }}>Slow tempo ×{t.toFixed(2)}</span>}
      </>
    );
  }

  function cancel() {
    cancelled.current = true;
    ctl.current?.abort();
  }
  function addSingle(l: DailyLeg) {
    addLeg({ id: `live-${l.competitionId}-${l.home}-${l.away}-${l.label}`, match: l.match, label: l.label, probability: l.probability } as SlipLeg);
    notify(`Added ${l.label} to Slips → My slip`);
  }
  function addSlip(s: DailySlip) {
    for (const l of s.legs) {
      addLeg({ id: `live-${l.competitionId}-${l.home}-${l.away}-${l.label}`, match: l.match, label: l.label, probability: l.probability } as SlipLeg);
    }
    notify(`Added ${s.legs.length} ${s.legs.length === 1 ? 'leg' : 'legs'} to Slips → My slip`);
  }
  async function copySlip(s: DailySlip, title: string) {
    const margin = scan?.filters.estMargin ?? DEFAULT_LIVE_MARGIN;
    const total = s.legs.reduce((a, l) => a * bookOddOf(l, margin).odd, 1);
    const lines = [
      `${title} (~${total.toFixed(2)} est. odds · ${winText(s)}% chance)`,
      ...s.legs.map((l, i) => `${i + 1}. ${l.match} — ${l.label} (${Math.round(l.probability * 100)}%)`),
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      notify('Copied — paste in your betting app');
    } catch {
      notify('Could not copy — tap + My slip instead');
    }
  }

  const mins = scan ? Math.max(0, Math.floor((now - scan.builtAt) / 60000)) : 0;
  const stale = !!scan && now - scan.builtAt > 600000;
  const activePreset = PRESETS.find((p) => sameSet(p.markets, form.markets))?.id ?? '';
  const marketSummary = activePreset
    ? PRESETS.find((p) => p.id === activePreset)?.label ?? 'Custom'
    : `${form.markets.length} market${form.markets.length === 1 ? '' : 's'}`;
  const smallInput = { minHeight: 40, fontSize: 15, padding: '0 10px' } as const;

  return (
    <div className="card stack">
      <div className="stack" style={{ gap: 2 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <span className="h2">Live slips</span>
          {scan && <span className="label">Built {new Date(scan.builtAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ({mins} min ago)</span>}
        </div>
        <span className="label">1. Tap Build &nbsp;·&nbsp; 2. Check your book&apos;s odd &nbsp;·&nbsp; 3. Tap Copy to book</span>
      </div>
      {stale && <Notice tone="warn">Live prices go stale quickly. Refresh before playing.</Notice>}

      <details className="acc">
        <summary>
          <span>Filters</span>
          <span className="label" style={{ fontWeight: 600, marginLeft: 'auto', marginRight: 8 }}>
            {marketSummary} · {form.minMin}&apos;–{form.maxMin}&apos; · {form.minP}–{form.maxP}%
          </span>
        </summary>
        <div className="acc-body stack" style={{ gap: 14 }}>
          <div className="stack" style={{ gap: 6 }}>
            <div style={FILTER_LABEL}>What to bet</div>
            <div className="row" style={{ gap: 6 }}>
              {PRESETS.map((p) => (
                <Pill key={p.id} active={activePreset === p.id} onClick={() => set({ markets: [...p.markets] })}>{p.label}</Pill>
              ))}
            </div>
          </div>

          <div className="stack" style={{ gap: 6 }}>
            <div style={FILTER_LABEL}>Match minute window</div>
            <div className="seg" role="group" aria-label="Minute window presets" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', width: '100%' }}>
              {WINDOWS.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  aria-pressed={form.minMin === w.lo && form.maxMin === w.hi}
                  onClick={() => set({ minMin: w.lo, maxMin: w.hi })}
                  style={{ minHeight: 36, padding: '0 4px', fontSize: 12 }}
                >
                  {w.label}
                </button>
              ))}
            </div>
            <div style={GRID2}>
              <label className="stack" style={{ gap: 4 }}>
                <span className="label">From min</span>
                <input className="input" type="number" inputMode="numeric" min={1} max={120} style={smallInput} value={form.minMin} onChange={(e) => set({ minMin: e.target.value })} />
              </label>
              <label className="stack" style={{ gap: 4 }}>
                <span className="label">To min</span>
                <input className="input" type="number" inputMode="numeric" min={1} max={120} style={smallInput} value={form.maxMin} onChange={(e) => set({ maxMin: e.target.value })} />
              </label>
            </div>
          </div>

          <div className="stack" style={{ gap: 6 }}>
            <div style={FILTER_LABEL}>Chance</div>
            <div style={GRID2}>
              <label className="stack" style={{ gap: 4 }}>
                <span className="label">Min %</span>
                <input className="input" type="number" inputMode="decimal" min={55} max={99} step={1} style={smallInput} value={form.minP} onChange={(e) => set({ minP: e.target.value })} />
              </label>
              <label className="stack" style={{ gap: 4 }}>
                <span className="label">Max %</span>
                <input className="input" type="number" inputMode="decimal" min={55} max={99} step={1} style={smallInput} value={form.maxP} onChange={(e) => set({ maxP: e.target.value })} />
              </label>
            </div>
          </div>

          <details style={{ borderTop: '1px solid var(--border)', paddingTop: 10 }}>
            <summary style={{ cursor: 'pointer', fontSize: 13, fontWeight: 600, color: 'var(--muted)' }}>Advanced (custom markets, leagues, live margin)</summary>
            <div className="stack" style={{ paddingTop: 12, gap: 14 }}>
              <div className="stack" style={{ gap: 6 }}>
                <div style={FILTER_LABEL}>Custom markets</div>
                <div className="row" style={{ gap: 6 }}>
                  {MARKETS.map((m) => (
                    <Pill key={m} active={form.markets.includes(m)} onClick={() => set({ markets: flip(form.markets, m) })}>{MARKET_LABELS[m] ?? m}</Pill>
                  ))}
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
                <label className="stack" style={{ gap: 4 }}>
                  <span className="label">Live margin %</span>
                  <input className="input" type="number" inputMode="decimal" min={0} max={15} step={0.5} style={smallInput} value={form.estMargin} onChange={(e) => set({ estMargin: e.target.value })} />
                </label>
                <label className="stack" style={{ gap: 4 }}>
                  <span className="label">Max legs</span>
                  <input className="input" type="number" inputMode="numeric" min={1} max={MAX_LEGS_LIMIT} style={smallInput} value={form.maxLegs} onChange={(e) => set({ maxLegs: e.target.value })} />
                </label>
                <label className="stack" style={{ gap: 4 }}>
                  <span className="label">Shared</span>
                  <input className="input" type="number" inputMode="numeric" min={0} max={10} style={smallInput} value={form.shared} onChange={(e) => set({ shared: e.target.value })} />
                </label>
              </div>

              <div className="stack" style={{ gap: 6 }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span style={FILTER_LABEL}>Leagues</span>
                  <div className="seg" role="group" aria-label="League filter">
                    <button type="button" aria-pressed={form.allLeagues} onClick={() => set({ allLeagues: true })} style={{ minHeight: 30, padding: '0 10px', fontSize: 12 }}>All</button>
                    <button type="button" aria-pressed={!form.allLeagues} onClick={() => set({ allLeagues: false })} style={{ minHeight: 30, padding: '0 10px', fontSize: 12 }}>Choose</button>
                  </div>
                </div>
                {!form.allLeagues && (
                  <div className="row" style={{ gap: 6, maxHeight: 150, overflowY: 'auto' }}>
                    {scannable.map((c) => (
                      <Pill key={c.id} active={form.leagues.includes(c.id)} onClick={() => set({ leagues: flip(form.leagues, c.id) })}>{c.name}</Pill>
                    ))}
                  </div>
                )}
                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  <Pill active={form.skipNoLiveStats} onClick={() => set({ skipNoLiveStats: !form.skipNoLiveStats })}>Skip games with no shot stats</Pill>
                  <Pill active={form.full} onClick={() => set({ full: !form.full })}>Full-stats leagues only</Pill>
                  {games.length > 0 && !progress && (
                    <button type="button" className="btn ghost sm" onClick={rebuild}>Rebuild saved scan</button>
                  )}
                </div>
              </div>
            </div>
          </details>

          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="label">Limits: {Math.round(HARD_MIN_P * 100)}%–{Math.round(HARD_MAX_P * 100)}% · In-play only</span>
            <button type="button" className="btn ghost sm" onClick={() => { setForm(FORM0); setMsg(''); }}>Reset</button>
          </div>
        </div>
      </details>

      <div className="stack" style={{ gap: 8 }}>
        <div style={GRID2}>
          <label className="stack" style={{ gap: 4 }}>
            <span className="label">My target odds</span>
            <input className="input" type="number" inputMode="decimal" min={1.5} max={100} step={0.1} placeholder="e.g. 3.5" style={smallInput} value={form.target} onChange={(e) => set({ target: e.target.value })} />
          </label>
          <label className="stack" style={{ gap: 4 }}>
            <span className="label">Min odds per leg</span>
            <input className="input" type="number" inputMode="decimal" min={1} step={0.01} placeholder="e.g. 1.10" style={smallInput} value={form.minOdds} onChange={(e) => set({ minOdds: e.target.value })} />
          </label>
        </div>
        {form.target.trim() !== '' && (
          <div className="row" style={{ gap: 6 }}>
            <Pill active={form.onlyTarget} onClick={() => set({ onlyTarget: !form.onlyTarget })}>Only show target ~{form.target}</Pill>
            <Pill active={form.strictTarget} onClick={() => set({ strictTarget: !form.strictTarget })}>Floor: ≥ target</Pill>
          </div>
        )}
      </div>

      <div className="row">
        <button type="button" className="btn" disabled={!!progress} onClick={run}>Build live slips</button>
        {scan && games.length > 0 && !progress && (
          <button type="button" className="btn ghost" disabled={checkingResults} onClick={() => void checkResults()}>
            {checkingResults ? 'Checking…' : 'Check results'}
          </button>
        )}
        {progress && <button type="button" className="btn ghost" onClick={cancel}>Cancel</button>}
      </div>

      {progress && <div className="muted">Scanning {progress.n} of {progress.m} leagues… {progress.found} live matches found</div>}
      {msg && <Notice tone="info">{msg}</Notice>}
      {guardSkipMsg && (
        <Notice tone="warn">
          <details>
            <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Auto-protection skipped some live matches (tap for details)</summary>
            <div className="label" style={{ marginTop: 4 }}>{guardSkipMsg}</div>
          </details>
        </Notice>
      )}
      {scan && scan.legs === 0 && <EmptyState title="No live games with qualifying picks right now." body="Try expanding the minute window (e.g. 1'–90') or lowering Min %." />}

      {scan && scan.legs > 0 && (() => {
        const mode = scan.filters.rankMode ?? form.rankMode;
        const margin = scan.filters.estMargin ?? DEFAULT_LIVE_MARGIN;
        const pool = attachManual(form.skipNoLiveStats ? games.filter((l) => l.liveQuality !== 'none') : games, manualOdds);
        const singles = topSinglesOf(pool, mode, margin, 5);
        return (
          <div className="stack" style={{ gap: 10 }}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="h2">Top live singles</span>
              <div className="seg" role="group" aria-label="Ranking mode">
                <button type="button" aria-pressed={mode === 'safe'} onClick={() => switchRankMode('safe')} style={{ minHeight: 32, padding: '0 12px', fontSize: 12 }}>Safe %</button>
                <button type="button" aria-pressed={mode === 'value'} onClick={() => switchRankMode('value')} style={{ minHeight: 32, padding: '0 12px', fontSize: 12 }}>Value (+EV)</button>
              </div>
            </div>
            <div className="card flat stack" style={{ gap: 2, paddingTop: 4, paddingBottom: 8 }}>
              {singles.map((l) => {
                const conf = confidenceOf(l);
                const info = evOf(l, margin);
                const fair = l.probability > 0 ? 1 / l.probability : 0;
                const edgePct = info.ev * 100;
                const watching = isMonitored(monitorIdOf(l));
                return (
                  <div key={`live-single-${l.match}-${l.label}`} style={ROW}>
                    <div style={{ minWidth: 0 }}>
                      <div className="row" style={{ gap: 5, marginBottom: 2, flexWrap: 'wrap' }}>
                        <span className="label">{l.match}</span>
                        {l.minute !== undefined && <span className="label">{l.minute}&apos;{l.score ? ` · ${l.score}` : ''}</span>}
                        {liveMetaBadges(l)}
                        {outcomeBadge(l, watching)}
                      </div>
                      <div style={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{l.label}</div>
                      <div className="label">
                        {Math.round(l.probability * 100)}% · Fair {fair.toFixed(2)} · {info.real ? `You ${info.odd.toFixed(2)}` : `Est ${info.odd.toFixed(2)}`} · {conf.label}
                        {info.real && (
                          <span style={{ color: edgePct >= 3 ? 'var(--ok)' : edgePct < 0 ? 'var(--warn)' : undefined, fontWeight: 600 }}>
                            {` · ${edgePct >= 0 ? '+' : '−'}${Math.abs(edgePct).toFixed(1)}% EV`}
                          </span>
                        )}
                      </div>
                      {(() => {
                        const st = info.real ? suggestStake(l.probability, info.odd, bankPrefs) : null;
                        if (st) {
                          return <div className="label" style={{ color: st.positiveEdge ? 'var(--ok)' : 'var(--muted)' }}>{st.text}</div>;
                        }
                        if (bankPrefs.unitSize || bankPrefs.bankroll) {
                          const flat = bankPrefs.unitSize ?? (bankPrefs.bankroll ? bankPrefs.bankroll * 0.01 : 0);
                          return flat > 0 ? <div className="label" style={{ color: 'var(--muted)' }}>Flat unit: {formatAmt(flat)} (tap Est odd for 1/4 Kelly)</div> : null;
                        }
                        return null;
                      })()}
                      <div className="row" style={{ gap: 6, marginTop: 6 }}>
                        <button
                          type="button"
                          className={watching ? 'btn ghost sm' : 'btn secondary sm'}
                          onClick={() => toggleMonitorLeg(l)}
                          style={{ minHeight: 26, padding: '0 8px', fontSize: 11 }}
                        >
                          {watching ? 'Monitoring' : 'Add and monitor'}
                        </button>
                      </div>
                    </div>
                    <button type="button" className="btn secondary sm" style={{ flex: 'none' }} onClick={() => addSingle(l)}>+ Slip</button>
                  </div>
                );
              })}
              <div className="label" style={{ paddingTop: 4 }}>
                Singles avoid multiplied live margin (~{Math.round(margin * 100)}%/leg). Tap any Est odd below to test your sportsbook&apos;s real live odd.
              </div>
            </div>
          </div>
        );
      })()}

      {scan && scan.legs > 0 && scan.slips.map((s) => (
        <div key={`${s.day ?? ''}-${s.target}`} className="card flat stack">
          {s.legs.length === 0 ? (
            <>
              <div className="h2">Target ~{s.target}</div>
              <div className="muted">{s.note}</div>
            </>
          ) : (
            <>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="h2">Target ~{s.target}</span>
                <span className="badge">{s.legs.length} {s.legs.length === 1 ? 'leg' : 'legs'}</span>
              </div>
              <div className="row" style={{ gap: 24, flexWrap: 'wrap' }}>
                {(() => {
                  const margin = scan.filters.estMargin ?? DEFAULT_LIVE_MARGIN;
                  const liveProd = s.legs.reduce((a, l) => a * bookOddOf(l, margin).odd, 1);
                  const realCount = s.legs.filter((l) => bookOddOf(l, margin).real).length;
                  const hitsTarget = liveProd >= s.target - 0.01;
                  return (
                    <Stat
                      label={realCount === s.legs.length ? 'Your live odds' : realCount > 0 ? `Mixed (${realCount}/${s.legs.length} you)` : `Est. bookable (~${Math.round(margin * 100)}%)`}
                      value={liveProd.toFixed(2)}
                      tone={hitsTarget ? 'ok' : 'warn'}
                    />
                  );
                })()}
                <Stat label="Fair odds" value={s.odds.toFixed(2)} />
                <Stat label="Win chance" value={`${winText(s)}%`} tone={s.probability < 0.5 ? 'warn' : 'ok'} />
              </div>
              <div className="muted">About 1 in {oneIn(s)} · {s.note}</div>
              {(() => {
                const margin = scan.filters.estMargin ?? DEFAULT_LIVE_MARGIN;
                const liveProd = s.legs.reduce((a, l) => a * bookOddOf(l, margin).odd, 1);
                const allReal = s.legs.every((l) => bookOddOf(l, margin).real);
                if (allReal) {
                  const st = suggestStake(s.probability, liveProd, bankPrefs);
                  return <div className="label" style={{ color: st.positiveEdge ? 'var(--ok)' : 'var(--muted)', fontWeight: 600 }}>{st.text}</div>;
                }
                const flat = bankPrefs.unitSize ?? (bankPrefs.bankroll ? bankPrefs.bankroll * 0.01 : 0);
                if (flat > 0) {
                  return <div className="label" style={{ color: 'var(--muted)' }}>Flat unit: {formatAmt(flat)} · Enter live odds for 1/4 Kelly sizing</div>;
                }
                return null;
              })()}
              {(s.sharedWith ?? []).filter((x) => x.count > 0).map((x) => (
                <div key={x.target} className="muted" style={{ color: '#b45309', fontWeight: 600 }}>Shares {x.count} {x.count === 1 ? 'leg' : 'legs'} with the ~{x.target} slip</div>
              ))}
              <div className="label">Legs between {pc(scan.filters.minP)}% and {pc(scan.filters.maxP)}%</div>
              <div>
                {s.legs.map((l) => {
                  const margin = scan.filters.estMargin ?? DEFAULT_LIVE_MARGIN;
                  const pk = legOddKey(l);
                  const bInfo = bookOddOf(l, margin);
                  const fair = l.probability > 0 ? 1 / l.probability : 0;
                  const edge = fair > 0 ? (bInfo.odd / fair - 1) * 100 : 0;
                  const isEditing = editingKey === pk;
                  const ticketTitle = `Live ~${s.target}`;
                  const watching = isTicketMonitored(ticketTitle, s.legs);
                  return (
                    <div key={l.match + l.label} style={ROW}>
                      <div style={{ minWidth: 0 }}>
                        <div className="row" style={{ gap: 5, marginBottom: 2, flexWrap: 'wrap' }}>
                          <span className="label">{l.match}</span>
                          {liveMetaBadges(l)}
                          {outcomeBadge(l, watching)}
                          {(() => {
                            const hint = selectRelevantLessons(lessons, { home: l.home, away: l.away, competitionId: l.competitionId, market: l.market }, 1)[0];
                            if (!hint) return null;
                            const isWin = hint.startsWith('[WIN');
                            return (
                              <span className={isWin ? 'badge ok' : 'badge warn'} style={{ fontSize: 10, padding: '1px 6px' }} title={hint}>
                                {isWin ? 'Edge note' : 'Lesson note'}
                              </span>
                            );
                          })()}
                        </div>
                        <div style={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{l.label}</div>
                        {l.minute !== undefined && <div className="label">min {l.minute}{l.score ? `, ${l.score}` : ''}</div>}
                      </div>
                      <div className="num" style={{ fontWeight: 700, textAlign: 'right', flex: 'none' }}>
                        {Math.round(l.probability * 100)}%
                        {isEditing ? (
                          <div className="row" style={{ gap: 4, justifyContent: 'flex-end', marginTop: 4 }}>
                            <input
                              type="number"
                              inputMode="decimal"
                              step={0.01}
                              min={1.02}
                              max={100}
                              autoFocus
                              value={editVal}
                              onChange={(e) => setEditVal(e.target.value)}
                              onKeyDown={(e) => { if (e.key === 'Enter') applyManualOdd(l, editVal); if (e.key === 'Escape') setEditingKey(null); }}
                              style={{ width: 64, minHeight: 28, padding: '0 6px', fontSize: 13, background: 'var(--field)', color: 'var(--text)', border: '1px solid var(--accent-line)', borderRadius: 6 }}
                            />
                            <button type="button" className="btn sm" style={{ minHeight: 28, padding: '0 8px', fontSize: 12 }} onClick={() => applyManualOdd(l, editVal)}>OK</button>
                          </div>
                        ) : (
                          <>
                            <span className="label" style={{ display: 'block' }}>
                              Fair {fair.toFixed(2)} ·{' '}
                              <button
                                type="button"
                                onClick={() => { setEditingKey(pk); setEditVal(bInfo.odd.toFixed(2)); }}
                                title="Tap to enter your sportsbook's live odd"
                                style={{ background: 'none', border: 0, padding: 0, color: bInfo.real ? 'var(--text)' : 'var(--muted)', font: 'inherit', textDecoration: 'underline dotted', cursor: 'pointer' }}
                              >
                                {bInfo.real ? `You ${bInfo.odd.toFixed(2)}` : `Est ${bInfo.odd.toFixed(2)}`}
                              </button>
                            </span>
                            {bInfo.real && (
                              <span className="label" style={{ display: 'block', color: edge >= 3 ? 'var(--ok)' : edge < 0 ? 'var(--warn)' : undefined }}>
                                {edge >= 0 ? '+' : '−'}{Math.abs(edge).toFixed(1)}%
                              </span>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              {(() => {
                const ticketTitle = `Live ~${s.target}`;
                const watchingTicket = isTicketMonitored(ticketTitle, s.legs);
                const liveMargin = scan.filters.estMargin ?? DEFAULT_LIVE_MARGIN;
                const ticketOdds = s.legs.reduce((a, l) => a * bookOddOf(l, liveMargin).odd, 1);
                return (
                  <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <button type="button" className="btn" style={{ flex: 1, minWidth: 130 }} onClick={() => void copySlip(s, ticketTitle)}>Copy to book</button>
                    <button type="button" className="btn secondary" style={{ flex: 1, minWidth: 115 }} onClick={() => addSlip(s)}>+ My slip</button>
                    <button
                      type="button"
                      className={watchingTicket ? 'btn ghost' : 'btn secondary'}
                      style={{ flex: 1, minWidth: 150 }}
                      onClick={() => toggleMonitorTicket(ticketTitle, s.legs, ticketOdds, s.probability)}
                    >
                      {watchingTicket ? 'Saved (remove)' : 'Save & watch'}
                    </button>
                  </div>
                );
              })()}
            </>
          )}
          <div className="label">Priced at {pricedText(s, scan.builtAt)}</div>
        </div>
      ))}

      {scan && scan.legs > 0 && (
        <div className="muted">
          Live v3 uses shots/SoT tempo, pressure, fouls pace, and estimated added time. Real-time sportsbook odds aren&apos;t streamed free — tap any Est odd to check your exact live price.
        </div>
      )}
    </div>
  );
}
