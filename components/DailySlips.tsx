'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { allCompetitions, getCompetition } from '@/lib/registry';
import { espnSlug } from '@/lib/espnSlug';
import { ALL_MARKETS, DEFAULT_EST_MARGIN, HARD_DRAW_MAX, HARD_DRAW_MIN, HARD_MAX_P, HARD_MIN_P, MAX_LEGS_LIMIT, MAX_WINDOW_MS, OU_MARKETS, bookOddOf, buildDrawSlips, buildSlips, confidenceOf, evOf, matchesOuSide, normalizeFilters, topSinglesOf, windowOffsets } from '@/lib/dailySlips';
import type { DailyFilters, DailyLeg, DailySlip, OuSide, RankMode } from '@/lib/dailySlips';
import { DEFAULT_ANOMALY_PREFS, evaluatePreMatchAnomaly, loadAnomalyPrefs, saveAnomalyPrefs } from '@/lib/anomalyGuard';
import type { AnomalyPrefs } from '@/lib/anomalyGuard';
import { activeMonitoredMatchKeys, analyzeLossGuard, DEFAULT_GUARD_PREFS, evaluateLegGuard, extractFacts, loadGuardPrefs } from '@/lib/lossGuard';
import type { GuardPrefs } from '@/lib/lossGuard';
import { selectRelevantLessons } from '@/lib/lossLessons';
import type { SlipLeg } from '@/lib/slip';
import { useApp } from '@/components/AppProvider';
import { apiFetch } from '@/lib/apiFetch';
import { fetchPrices, priceKey } from '@/lib/pricesClient';
import type { Price } from '@/lib/pricesClient';
import { resultKey } from '@/lib/settleLeg';
import type { LegOutcome } from '@/lib/settleLeg';
import { monitoredFromDailyLeg, monitoredFromTicket, monitorIdOf, ticketIdOf, ticketLegMonitorId } from '@/lib/monitor';
import { loadSettings } from '@/lib/settings';
import { formatAmt, suggestStake } from '@/lib/stake';
import type { BankrollPrefs } from '@/lib/stake';
import { DAILY_KEY, loadStored, saveStored } from '@/lib/slipStore';
import { EmptyState, Notice, Stat } from '@/components/ui';

// drawSlips = draw-only slips (empty unless draw slips were on); draws = draw legs found. scanned = the filters the scan itself used (a rebuild changes filters, never scanned).
interface Scan { slips: DailySlip[]; legs: number; games: number; builtAt: number; filters: DailyFilters; drawSlips: DailySlip[]; draws: number; scanned: DailyFilters }
interface NewsPatch { key: string; probability?: number; fairOdds?: number; label?: string; group?: string; market?: string; side?: string; line?: number; shift?: number; newsNote?: string; referee?: string; newsChecked: boolean; injuriesCount?: number; lineupsCount?: number; dropped?: boolean }
interface Days { today: boolean; tomorrow: boolean; range: 0 | 3 | 7 }
// Form values as typed (percent for probabilities). from/to = datetime-local values (local time). shared = max legs shared between slips.
interface Form { minP: string; maxP: string; maxLegs: string; minOdds: string; target: string; onlyTarget: boolean; strictTarget: boolean; estMargin: string; rankMode: RankMode; skipLowSample: boolean; mix: boolean; markets: string[]; ouSide: OuSide; allLeagues: boolean; leagues: string[]; days: Days; full: boolean; from: string; to: string; draws: boolean; drawMin: string; drawMax: string; shared: string }
// What is kept: the last scan, the games it collected (games = normal legs, drawGames = draw legs) and the filter form.
interface Store { builtAt: number; scan: Scan | null; games: DailyLeg[]; drawGames: DailyLeg[]; form: Form }
// Module-level so everything survives switching tabs; it is also saved to localStorage (see lib/slipStore.ts) so it survives a reload.
let cache: Store | null = null;

// markets: ALL_MARKETS already includes handicap, fhdc and shdc, so they are on by default and on Reset.
const FORM0: Form = { minP: '80', maxP: '88', maxLegs: '20', minOdds: '1.10', target: '', onlyTarget: false, strictTarget: true, estMargin: String(Math.round(DEFAULT_EST_MARGIN * 100)), rankMode: 'safe', skipLowSample: false, mix: false, markets: ALL_MARKETS, ouSide: 'all', allLeagues: true, leagues: [], days: { today: true, tomorrow: false, range: 0 }, full: false, from: '', to: '', draws: false, drawMin: '25', drawMax: '45', shared: '0' };
const OTHER_MARKETS: string[] = ALL_MARKETS.filter((m) => !OU_MARKETS.includes(m));
const MARKET_LABELS: Record<string, string> = {
  goals: 'Goals', btts: 'BTTS', result: 'Result', doublechance: 'Double chance',
  firsthalf: '1st half', secondhalf: '2nd half', corners: 'Corners', cards: 'Cards',
  handicap: 'Handicap', fhdc: '1H DC', shdc: '2H DC',
};
interface Preset { id: string; label: string; markets: string[]; ouSide: OuSide }
const PRESETS: Preset[] = [
  { id: 'all', label: 'All', markets: ALL_MARKETS, ouSide: 'all' },
  { id: 'goals-over', label: 'Goals Over', markets: ['goals'], ouSide: 'over' },
  { id: 'goals-under', label: 'Goals Under', markets: ['goals'], ouSide: 'under' },
  { id: 'fh-over', label: '1H Over', markets: ['firsthalf'], ouSide: 'over' },
  { id: 'fh-under', label: '1H Under', markets: ['firsthalf'], ouSide: 'under' },
  { id: 'corners', label: 'Corners', markets: ['corners'], ouSide: 'all' },
  { id: 'cards', label: 'Cards', markets: ['cards'], ouSide: 'all' },
  { id: 'safe-res', label: 'Result / DC', markets: ['result', 'doublechance'], ouSide: 'all' },
];
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
// Saved form values are checked field by field; anything of the wrong type falls back to its default.
function mergeForm(raw: unknown): Form {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const base = FORM0 as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { ...base };
  for (const k of Object.keys(base)) {
    if (k === 'days' || k === 'ouSide' || k === 'rankMode') continue;
    const a = r[k];
    const b = base[k];
    if (Array.isArray(b) ? Array.isArray(a) && a.every((x) => typeof x === 'string') : typeof a === typeof b) out[k] = a;
  }
  out.ouSide = r.ouSide === 'over' || r.ouSide === 'under' ? r.ouSide : 'all';
  out.rankMode = r.rankMode === 'value' ? 'value' : 'safe';
  const d = r.days as Partial<Days> | undefined;
  if (d && typeof d === 'object') out.days = { today: d.today === true, tomorrow: d.tomorrow === true, range: d.range === 3 || d.range === 7 ? d.range : 0 };
  return out as unknown as Form;
}
function remember(p: Partial<Store>): Store {
  const st: Store = { builtAt: 0, scan: null, games: [], drawGames: [], form: FORM0, ...(cache ?? {}), ...p };
  cache = st;
  return st;
}
const goodSlips = (v: unknown) => Array.isArray(v) && v.every((x) => !!x && Array.isArray(x.legs));
const okScan = (x: unknown): x is Scan => {
  const s = x as Partial<Scan> | null;
  return !!s && typeof s === 'object' && goodSlips(s.slips) && goodSlips(s.drawSlips ?? []) && typeof s.legs === 'number' && typeof s.builtAt === 'number' && !!s.filters && typeof s.filters === 'object' && !!s.scanned && typeof s.scanned === 'object';
};
const legsOf = (v: unknown): DailyLeg[] => (Array.isArray(v) ? v.filter((l) => !!l && typeof l.probability === 'number') : []);
// True when the current filters need games the saved scan never looked at (so a rebuild would be wrong and a new scan is needed).
function changed(cur: DailyFilters, old: DailyFilters, builtAt: number): boolean {
  const sub = (a: string[], b: string[]) => a.every((x) => b.includes(x));
  const sameDays = cur.dayOffsets.join() === old.dayOffsets.join() && (cur.from ?? '') === (old.from ?? '') && (cur.to ?? '') === (old.to ?? '');
  const otherDay = !old.from && new Date(builtAt).toDateString() !== new Date().toDateString();
  const leaguesWider = old.leagues.length > 0 && (cur.leagues.length === 0 || !sub(cur.leagues, old.leagues));
  const drawsWider = !!cur.includeDraws && (!old.includeDraws || (cur.drawMinP ?? 0) < (old.drawMinP ?? 0) - 1e-9 || (cur.drawMaxP ?? 0) > (old.drawMaxP ?? 0) + 1e-9);
  const sideChanged = (cur.ouSide ?? 'all') !== (old.ouSide ?? 'all');
  return !sameDays || otherDay || leaguesWider || drawsWider || sideChanged || cur.minP < old.minP - 1e-9 || cur.maxP > old.maxP + 1e-9 || !sub(cur.markets, old.markets) || cur.minLegOdds < old.minLegOdds - 1e-9 || (cur.fullStatsOnly && !old.fullStatsOnly);
}
const pct = (x: number) => (x * 100).toFixed(1);
const pc = (x: number) => Number((x * 100).toFixed(1));
// Win chance of a slip as a fraction, taken from 1/odds so very small chances keep their precision.
const winOf = (s: DailySlip) => (s.odds > 0 ? 1 / s.odds : s.probability);
const winText = (s: DailySlip) => (winOf(s) < 0.05 ? (winOf(s) * 100).toFixed(2) : pct(s.probability));
const oneIn = (s: DailySlip) => (winOf(s) > 0 ? Math.round(1 / winOf(s)).toLocaleString() : '');
const num = (s: string) => (s.trim() === '' ? NaN : Number(s));
const flip = (xs: string[], x: string) => (xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x]);
const offsetsOf = (d: Days): number[] => (d.range ? Array.from({ length: d.range }, (_, i) => i) : [...(d.today ? [0] : []), ...(d.tomorrow ? [1] : [])]);
const hm = (t: Date) => String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
const stamp = (iso: string) => {
  const t = new Date(iso);
  return t.toLocaleDateString([], { weekday: 'short' }) + ' ' + hm(t);
};
// 'Sat 24 Oct 15:00' in the user's local time.
const wstamp = (iso: string) => {
  const t = new Date(iso);
  return t.toLocaleDateString([], { weekday: 'short' }) + ' ' + t.getDate() + ' ' + t.toLocaleDateString([], { month: 'short' }) + ' ' + hm(t);
};
const dayLabel = (k: string) => {
  const [y, m, d] = k.split('-').map(Number);
  const t = new Date(y, m - 1, d);
  return Number.isNaN(t.getTime()) ? '' : t.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' });
};
const ROW = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 4px' } as const;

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

const GRID2 = { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 } as const;
const FILTER_LABEL = { fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--muted)' } as const;

export default function DailySlips() {
  const { addLeg, addMonitored, addMonitoredBatch, removeMonitored, removeMonitoredBatch, isMonitored, picks, monitored, lessons, sharedResults, notify } = useApp();
  const [scan, setScan] = useState<Scan | null>(cache?.scan ?? null);
  const [saved, setSaved] = useState<{ legs: DailyLeg[]; draws: DailyLeg[] }>({ legs: cache?.games ?? [], draws: cache?.drawGames ?? [] });
  const [progress, setProgress] = useState<{ n: number; m: number; found: number; d: number; k: number } | null>(null);
  const [refining, setRefining] = useState<'' | 'news' | 'odds'>('');
  const [msg, setMsg] = useState('');
  const [guardSkipMsg, setGuardSkipMsg] = useState('');
  const [guardPrefs, setGuardPrefs] = useState<GuardPrefs>(DEFAULT_GUARD_PREFS);
  const [anomalyPrefs, setAnomalyPrefs] = useState<AnomalyPrefs>(DEFAULT_ANOMALY_PREFS);
  const [form, setForm] = useState<Form>(cache?.form ?? FORM0);
  const [prices, setPrices] = useState<Record<string, Price | null>>({});
  const [manualOdds, setManualOdds] = useState<Record<string, number>>({});
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editVal, setEditVal] = useState('');
  const [results, setResults] = useState<Record<string, LegOutcome>>({});
  const [bankPrefs, setBankPrefs] = useState<BankrollPrefs>({});
  useEffect(() => {
    const s = loadSettings();
    setBankPrefs({ bankroll: s.bankroll, unitSize: s.unitSize });
    setGuardPrefs(loadGuardPrefs());
    setAnomalyPrefs(loadAnomalyPrefs());
  }, []);
  const guardReport = useMemo(() => {
    const ownKeys = new Set(extractFacts(picks).map((f) => `${f.matchKey}|${f.market}|${f.side}|${f.line ?? ''}`));
    const extra = sharedResults.filter((f) => !ownKeys.has(`${f.matchKey}|${f.market}|${f.side}|${f.line ?? ''}`));
    return analyzeLossGuard(picks, monitored, (id) => getCompetition(id)?.name ?? id.toUpperCase(), extra);
  }, [picks, monitored, sharedResults]);
  const activeMonKeys = useMemo(() => activeMonitoredMatchKeys(monitored), [monitored]);
  const filterByGuard = (
    ls: DailyLeg[],
    priceMap: Record<string, Price | null> = prices,
    anomOn: boolean = anomalyPrefs.enabled,
  ): { kept: DailyLeg[]; skipped: number; reasons: string[] } => {
    const kept: DailyLeg[] = [];
    const reasonCounts = new Map<string, number>();
    let skipped = 0;
    for (const l of ls) {
      const ev = evaluateLegGuard(l, guardReport, guardPrefs, activeMonKeys);
      if (ev.blocked) {
        skipped++;
        const r = ev.reason ?? 'Loss Guard';
        reasonCounts.set(r, (reasonCounts.get(r) ?? 0) + 1);
        continue;
      }
      if (anomOn) {
        const an = evaluatePreMatchAnomaly(l, priceMap[priceKey(l)], lessons);
        if (an.severe) {
          skipped++;
          const r = an.reasons[0] ?? 'Pre-match anomaly';
          reasonCounts.set(r, (reasonCounts.get(r) ?? 0) + 1);
          continue;
        }
      }
      kept.push(l);
    }
    const reasons = Array.from(reasonCounts.entries()).map(([r, n]) => `${r} (${n})`);
    return { kept, skipped, reasons };
  };
  const toggleAnomalyGuard = () => {
    const next: AnomalyPrefs = { enabled: !anomalyPrefs.enabled };
    setAnomalyPrefs(next);
    saveAnomalyPrefs(next);
    if (scan && saved.legs.length > 0) {
      const updatedRaw = attachBookOdds(saved.legs, prices, manualOdds);
      const guarded = filterByGuard(updatedRaw, prices, next.enabled);
      setGuardSkipMsg(guarded.skipped > 0 ? `Guard skipped ${guarded.skipped} ${guarded.skipped === 1 ? 'leg' : 'legs'}: ${guarded.reasons.join(' · ')}` : '');
      const rebuilt: Scan = { ...scan, slips: buildSlips(guarded.kept, scan.filters), legs: guarded.kept.length };
      saveStored(DAILY_KEY, remember({ scan: rebuilt, games: updatedRaw }));
      setScan(rebuilt);
    }
  };
  const [checkingResults, setCheckingResults] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const cancelled = useRef(false);
  const ctl = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoCheckedAt = useRef<number>(0);
  const seen = useRef(form);
  const scannable = allCompetitions().filter((c) => espnSlug(c.id));

  const set = (p: Partial<Form>) => setForm((f) => ({ ...f, ...p }));

  // On the client only: when nothing is held in memory, load the last saved scan, games and form.
  useEffect(() => {
    if (cache) return;
    const s = loadStored<Partial<Store>>(DAILY_KEY);
    if (!s) return;
    const raw: unknown = s.scan;
    const sc = okScan(raw) ? { ...raw, filters: normalizeFilters(raw.filters), scanned: normalizeFilters(raw.scanned), drawSlips: raw.drawSlips ?? [] } : null;
    const st = remember({ builtAt: sc ? sc.builtAt : 0, scan: sc, games: legsOf(s.games), drawGames: legsOf(s.drawGames), form: mergeForm(s.form) });
    setScan(st.scan);
    setSaved({ legs: st.games, draws: st.drawGames });
    seen.current = st.form;
    setForm(st.form);
  }, []);
  // Form changes are kept in memory at once and written to storage 400 ms later (or when the screen closes).
  const flush = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (cache) saveStored(DAILY_KEY, cache);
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

  function displayedLegs(targetScan: Scan | null, allLegs: DailyLeg[]): DailyLeg[] {
    if (!targetScan) return [];
    const out: DailyLeg[] = [];
    const seenKeys = new Set<string>();
    const push = (l: DailyLeg) => {
      const k = resultKey(l);
      if (seenKeys.has(k)) return;
      seenKeys.add(k);
      out.push(l);
    };
    const mode = targetScan.filters.rankMode ?? 'safe';
    const margin = targetScan.filters.estMargin ?? DEFAULT_EST_MARGIN;
    for (const l of topSinglesOf(allLegs, mode, margin, 5)) push(l);
    for (const s of targetScan.slips) for (const l of s.legs) push(l);
    for (const s of targetScan.drawSlips) for (const l of s.legs) push(l);
    return out;
  }

  async function checkResults(targetScan: Scan | null = scan, allLegs: DailyLeg[] = saved.legs, silent = false) {
    const legs = displayedLegs(targetScan, allLegs);
    if (legs.length === 0) return;
    setCheckingResults(true);
    try {
      const res = await apiFetch('/api/results', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ legs }),
      });
      if (!res.ok) {
        if (!silent) setMsg('Could not check results right now. Try again in a moment.');
        return;
      }
      const j = (await res.json()) as { results?: Record<string, LegOutcome> };
      const map = j.results ?? {};
      setResults((prev) => ({ ...prev, ...map }));
      if (!silent) {
        const values = Object.values(map);
        const settled = values.filter((v) => v.status === 'won' || v.status === 'lost' || v.status === 'void').length;
        const live = values.filter((v) => v.status === 'live').length;
        if (settled === 0 && live === 0) {
          setMsg('Checked scores — no finished or live games on these slips yet.');
        } else {
          setMsg(`Updated results: ${settled} finished${live ? `, ${live} live` : ''}.`);
        }
      }
    } catch {
      if (!silent) setMsg('Could not reach the score feed. Try again.');
    } finally {
      setCheckingResults(false);
    }
  }

  // Automatically check scores once when loading a saved scan with started/past games.
  useEffect(() => {
    if (!scan || autoCheckedAt.current === scan.builtAt) return;
    const legs = displayedLegs(scan, saved.legs);
    const hasStarted = legs.some((l) => {
      const ms = Date.parse(l.kickoff);
      return Number.isFinite(ms) && ms <= Date.now();
    });
    const isOld = Date.now() - scan.builtAt > 90 * 60000;
    if (hasStarted || isOld) {
      autoCheckedAt.current = scan.builtAt;
      void checkResults(scan, saved.legs, true);
    }
  }, [scan, saved.legs]);

  function outcomeBadge(l: DailyLeg, showNotStarted = false) {
    const out = results[resultKey(l)];
    if (!out || out.status === 'pending') {
      if (!showNotStarted) return null;
      return <span className="badge" style={{ fontSize: 10, padding: '1px 7px', flex: 'none', color: 'var(--muted)' }}>Not started</span>;
    }
    if (out.status === 'live') {
      return (
        <span className="badge accent" style={{ fontSize: 10, padding: '1px 7px', flex: 'none' }} title={out.detail}>
          {out.badge}
        </span>
      );
    }
    if (out.status === 'won' || out.status === 'lost' || out.status === 'void') {
      const verdictCls = out.status === 'won' ? 'badge ok' : out.status === 'lost' ? 'badge bad' : 'badge';
      return (
        <>
          {showNotStarted && <span className="badge" style={{ fontSize: 10, padding: '1px 7px', flex: 'none' }}>Finished</span>}
          <span className={verdictCls} style={{ fontSize: 10, padding: '1px 7px', flex: 'none' }} title={out.detail}>
            {out.badge}
          </span>
        </>
      );
    }
    return (
      <>
        {showNotStarted && <span className="badge" style={{ fontSize: 10, padding: '1px 7px', flex: 'none' }}>Finished</span>}
        <span className="badge" style={{ fontSize: 10, padding: '1px 7px', flex: 'none' }} title={out.detail}>
          {out.badge}
        </span>
      </>
    );
  }

  function outcomeDetail(l: DailyLeg) {
    const out = results[resultKey(l)];
    if (!out || !out.detail || out.status === 'pending' || out.status === 'live' || out.status === 'unknown') return null;
    return <span className="label" style={{ display: 'block', color: out.status === 'won' ? 'var(--ok)' : out.status === 'lost' ? 'var(--bad)' : 'var(--muted)' }}>{out.detail}</span>;
  }

  function toggleMonitorLeg(l: DailyLeg) {
    const id = monitorIdOf(l);
    if (isMonitored(id)) {
      removeMonitored(id);
      notify('Removed from Monitor');
      return;
    }
    const r = addMonitored(monitoredFromDailyLeg(l));
    if (r === 'full') {
      notify('Monitor list is full (100 legs)');
      return;
    }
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
    const { ticketId, games } = monitoredFromTicket(title, legs, ticketOdds, ticketProb);
    const ids = games.map((g) => g.id);
    if (ids.every((id) => isMonitored(id))) {
      removeMonitoredBatch(ids);
      notify(`Removed ${title} from Monitor`);
      return;
    }
    const r = addMonitoredBatch(games);
    if (r.full && r.added === 0) {
      notify('Monitor list is full (100 legs)');
      return;
    }
    notify(r.full ? `Added ${r.added} legs (Monitor list full)` : `Monitoring full ticket: ${title} (${games.length} ${games.length === 1 ? 'leg' : 'legs'})`);
    void ticketId;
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

  function monitorButton(l: DailyLeg) {
    const watching = isMonitored(monitorIdOf(l));
    return (
      <button
        type="button"
        className={watching ? 'btn ghost sm' : 'btn secondary sm'}
        onClick={() => toggleMonitorLeg(l)}
        style={{ minHeight: 26, padding: '0 8px', fontSize: 11, flex: 'none' }}
      >
        {watching ? 'Monitoring' : 'Add and monitor'}
      </button>
    );
  }

  function monitorTicketButton(title: string, legs: DailyLeg[], ticketOdds: number, ticketProb: number) {
    const watching = isTicketMonitored(title, legs);
    return (
      <button
        type="button"
        className={watching ? 'btn ghost' : 'btn secondary'}
        onClick={() => toggleMonitorTicket(title, legs, ticketOdds, ticketProb)}
        style={{ flex: 1, minWidth: 160 }}
      >
        {watching ? 'Saved (remove)' : 'Save & watch'}
      </button>
    );
  }

  function slipSummaryBadge(legs: DailyLeg[]) {
    let won = 0;
    let lost = 0;
    let pushed = 0;
    let live = 0;
    for (const l of legs) {
      const st = results[resultKey(l)]?.status;
      if (st === 'won') won++;
      else if (st === 'lost') lost++;
      else if (st === 'void') pushed++;
      else if (st === 'live') live++;
    }
    const graded = won + lost + pushed;
    if (graded === 0 && live === 0) return null;
    if (lost > 0 && graded === legs.length) {
      return <span className="badge bad" style={{ fontSize: 11, padding: '2px 8px' }}>Lost · {won}/{legs.length - pushed}</span>;
    }
    if (lost === 0 && won > 0 && graded === legs.length) {
      return <span className="badge ok" style={{ fontSize: 11, padding: '2px 8px' }}>Won · {won}/{legs.length - pushed}</span>;
    }
    if (lost > 0) {
      return <span className="badge bad" style={{ fontSize: 11, padding: '2px 8px' }}>{won}W · {lost}L{live ? ` · ${live} live` : ''}</span>;
    }
    if (won > 0) {
      return <span className="badge ok" style={{ fontSize: 11, padding: '2px 8px' }}>{won}/{legs.length} won{live ? ` · ${live} live` : ''}</span>;
    }
    return <span className="badge accent" style={{ fontSize: 11, padding: '2px 8px' }}>{live} live</span>;
  }

  // Max legs left at its default (or empty) is sent as "not given", so a custom target above 15 can use 40 legs.
  const toFilters = (offsets: number[], tv: number, win?: { from: string; to: string }): DailyFilters =>
    normalizeFilters({
      minP: num(form.minP) / 100, maxP: num(form.maxP) / 100, markets: form.markets, ouSide: form.ouSide,
      leagues: form.allLeagues ? [] : form.leagues, dayOffsets: offsets,
      maxLegs: form.maxLegs.trim() === '' || form.maxLegs.trim() === FORM0.maxLegs ? undefined : num(form.maxLegs),
      minLegOdds: num(form.minOdds), fullStatsOnly: form.full,
      targetOdds: tv, onlyTarget: form.onlyTarget, strictTarget: form.strictTarget,
      estMargin: Number.isFinite(num(form.estMargin)) ? num(form.estMargin) / 100 : DEFAULT_EST_MARGIN,
      rankMode: form.rankMode, skipLowSample: form.skipLowSample,
      mixDays: form.mix,
      includeDraws: form.draws, drawMinP: num(form.drawMin) / 100, drawMaxP: num(form.drawMax) / 100,
      maxShared: num(form.shared),
      from: win?.from, to: win?.to,
    });

  const attachBookOdds = (ls: DailyLeg[], priceMap: Record<string, Price | null>, overrides: Record<string, number>): DailyLeg[] =>
    ls.map((l) => {
      const k = priceKey(l);
      const ov = overrides[k];
      const pr = priceMap[k];
      const devigOdd = pr && typeof pr.devigOdd === 'number' && pr.devigOdd > 1 ? pr.devigOdd : undefined;
      if (typeof ov === 'number' && Number.isFinite(ov) && ov >= 1.02 && ov <= 100) {
        return { ...l, bookOdds: ov, bookName: 'Manual', devigOdd };
      }
      if (pr && pr.odd >= 1.02 && pr.odd <= 100) {
        return { ...l, bookOdds: pr.odd, bookName: pr.book, devigOdd };
      }
      return { ...l, bookOdds: undefined, bookName: undefined, devigOdd: undefined };
    });

  function switchRankMode(mode: RankMode) {
    set({ rankMode: mode });
    if (scan && saved.legs.length > 0) {
      const nextFilters: DailyFilters = { ...scan.filters, rankMode: mode };
      const updatedLegs = attachBookOdds(saved.legs, prices, manualOdds);
      const rebuilt: Scan = { ...scan, slips: buildSlips(updatedLegs, nextFilters), filters: nextFilters };
      saveStored(DAILY_KEY, remember({ scan: rebuilt, games: updatedLegs }));
      setScan(rebuilt);
    }
  }

  function addSingle(l: DailyLeg) {
    addLeg({ id: `daily-${l.competitionId}-${l.home}-${l.away}-${l.label}`, match: l.match, label: l.label, probability: l.probability } as SlipLeg);
    notify(`Added ${l.label} to Slips → My slip`);
  }

  // Checks the form and returns the filters for a scan or a rebuild; null (with a message) when something is wrong.
  function prepare() {
    const tv = form.target.trim() === '' ? 0 : Number(form.target);
    const tz = -new Date().getTimezoneOffset(); // minutes east of UTC, as fetchFixtures expects
    // Custom window: converted from the user's local time to ISO UTC.
    let win: { from: string; to: string } | undefined;
    const hasF = form.from.trim() !== '';
    const hasT = form.to.trim() !== '';
    if (hasF || hasT) {
      if (!(hasF && hasT)) { setMsg('Fill in both From and To, or clear the window.'); return null; }
      const a = new Date(form.from).getTime();
      const b = new Date(form.to).getTime();
      if (!Number.isFinite(a) || !Number.isFinite(b)) { setMsg('Check the From and To dates.'); return null; }
      if (a >= b) { setMsg('From must be before To.'); return null; }
      if (b <= Date.now()) { setMsg('To must be in the future.'); return null; }
      if (b - a > MAX_WINDOW_MS) { setMsg('The window can be 7 days at most.'); return null; }
      win = { from: new Date(a).toISOString(), to: new Date(b).toISOString() };
    }
    const offsets = win ? windowOffsets(win.from, win.to, tz) : offsetsOf(form.days);
    if (offsets.length === 0) { setMsg(win ? 'No games kick off in this window' : 'Tick at least one day.'); return null; }
    if (!form.allLeagues && form.leagues.length === 0) { setMsg('Tick at least one league.'); return null; }
    if (form.markets.length === 0) { setMsg('Tick at least one market.'); return null; }
    if (tv !== 0 && !(tv >= 1.5 && tv <= 100)) { setMsg('My target odds must be between 1.5 and 100.'); return null; }
    if (form.onlyTarget && tv === 0) { setMsg('Fill in My target odds to use Only my target.'); return null; }
    return { f: toFilters(offsets, tv, win), tz, win, offsets };
  }

  async function run() {
    if (progress) return;
    const p = prepare();
    if (!p) return;
    const { f, tz, win, offsets } = p;
    const leagues = scannable.filter((c) => f.leagues.length === 0 || f.leagues.includes(c.id));
    // All days share one pool: one leg per home|away (the highest probability wins). Draw legs get their own pool.
    const merged = new Map<string, DailyLeg>();
    const mergedD = new Map<string, DailyLeg>();
    let games = 0;
    const merge = (ls: DailyLeg[], into: Map<string, DailyLeg> = merged) => {
      for (const l of ls) {
        if (!l || typeof l.probability !== 'number') continue;
        const k = `${l.home}|${l.away}`.trim().toLowerCase();
        const cur = into.get(k);
        if (!cur || l.probability > cur.probability) into.set(k, l);
      }
    };
    cancelled.current = false;
    setMsg('');
    let failedLeagues = 0;
    sweep: for (let d = 0; d < offsets.length; d++) {
      for (let i = 0; i < leagues.length; i++) {
        if (cancelled.current) break sweep;
        setProgress({ n: i + 1, m: leagues.length, found: merged.size, d: d + 1, k: offsets.length });
        try {
          ctl.current = new AbortController();
          const res = await apiFetch('/api/daily', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ competitionId: leagues[i].id, tz, filters: f, dayOffset: offsets[d], ...(win ?? {}) }),
            signal: ctl.current.signal,
          });
          if (res.status === 429) {
            const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
            setMsg(errJson?.error || 'Rate limit reached. Wait a moment and try again.');
            break sweep;
          }
          if (res.ok) {
            const j = (await res.json()) as { legs?: DailyLeg[]; games?: number; drawLegs?: DailyLeg[] };
            if (Array.isArray(j.legs)) merge(j.legs);
            if (f.includeDraws && Array.isArray(j.drawLegs)) merge(j.drawLegs, mergedD);
            if (typeof j.games === 'number') games += j.games;
          } else {
            failedLeagues++;
          }
        } catch {
          failedLeagues++;
        }
      }
    }
    setProgress(null);
    if (cancelled.current) { setMsg('Scan cancelled. Showing the previous result.'); return; }

    let workingLegs = Array.from(merged.values());
    const drawLegs = Array.from(mergedD.values());
    const matchKey = (l: Pick<DailyLeg, 'competitionId' | 'home' | 'away'>) => `${l.competitionId}|${l.home}|${l.away}`.trim().toLowerCase();
    const orderByPriority = (list: DailyLeg[]) => {
      const draftSlips = buildSlips(list, f);
      const priorityKeys = new Set<string>();
      for (const s of draftSlips) for (const l of s.legs) priorityKeys.add(matchKey(l));
      for (const l of topSinglesOf(list, f.rankMode ?? 'safe', f.estMargin ?? DEFAULT_EST_MARGIN, 5)) priorityKeys.add(matchKey(l));
      return [...list].sort((a, b) => {
        const pa = priorityKeys.has(matchKey(a)) ? 1 : 0;
        const pb = priorityKeys.has(matchKey(b)) ? 1 : 0;
        return pb - pa || b.probability - a.probability;
      });
    };

    let mergedPrices = prices;
    if (workingLegs.length > 0 && !cancelled.current) {
      // Stage 2: Check news, lineups, injuries & referees FIRST so swaps/drops apply before odds are fetched.
      setRefining('news');
      const newsShortlist = orderByPriority(workingLegs).slice(0, 12);
      try {
        ctl.current = new AbortController();
        const priorLessons = selectRelevantLessons(lessons, { markets: f.markets }, 6);
        const nr = await apiFetch('/api/daily-news', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ legs: newsShortlist, filters: f, ...(priorLessons.length > 0 ? { lessons: priorLessons } : {}) }),
          signal: ctl.current.signal,
        });
        if (nr.ok) {
          const newsUpdates = ((await nr.json()) as { updates?: Record<string, NewsPatch> }).updates ?? {};
          const nextLegs: DailyLeg[] = [];
          for (const l of workingLegs) {
            const up = newsUpdates[matchKey(l)];
            if (up?.dropped) continue;
            if (up) {
              nextLegs.push({
                ...l,
                ...(up.probability !== undefined ? { probability: up.probability } : {}),
                ...(up.fairOdds !== undefined ? { fairOdds: up.fairOdds } : {}),
                ...(up.label !== undefined ? { label: up.label } : {}),
                ...(up.group !== undefined ? { group: up.group } : {}),
                ...(up.market !== undefined ? { market: up.market } : {}),
                ...(up.side !== undefined ? { side: up.side } : {}),
                ...(up.line !== undefined ? { line: up.line } : {}),
                ...(up.shift !== undefined ? { shift: up.shift } : {}),
                ...(up.newsNote !== undefined ? { newsNote: up.newsNote } : {}),
                ...(up.referee !== undefined ? { referee: up.referee } : {}),
                newsChecked: up.newsChecked,
                ...(up.injuriesCount !== undefined ? { injuriesCount: up.injuriesCount } : {}),
                ...(up.lineupsCount !== undefined ? { lineupsCount: up.lineupsCount } : {}),
              });
            } else {
              nextLegs.push(l);
            }
          }
          workingLegs = nextLegs;
        }
      } catch {
        // Keep stats-only legs if news lookup fails or is aborted.
      }

      if (cancelled.current) {
        setRefining('');
        setMsg('Scan cancelled. Showing the previous result.');
        return;
      }

      // Stage 3: Fetch real bookmaker odds for the refined post-news shortlist (so swapped legs get priced correctly).
      if (workingLegs.length > 0) {
        setRefining('odds');
        const oddsShortlist = orderByPriority(workingLegs).slice(0, 20);
        try {
          const gotPrices = await fetchPrices(oddsShortlist);
          if (Object.values(gotPrices).some((v) => !!v && v.odd >= 1.02)) {
            mergedPrices = { ...prices, ...gotPrices };
            setPrices(mergedPrices);
          }
        } catch {
          // Fall back to estimated bookable odds when live quotes fail.
        }
      }
      setRefining('');
    }

    if (cancelled.current) { setMsg('Scan cancelled. Showing the previous result.'); return; }

    // Stage 4: Apply Loss Guard + active-Monitor match deduplication, then build and show final slips.
    const legsAll = attachBookOdds(workingLegs, mergedPrices, manualOdds);
    const guarded = filterByGuard(legsAll, mergedPrices, anomalyPrefs.enabled);
    setGuardSkipMsg(guarded.skipped > 0 ? `Guard skipped ${guarded.skipped} ${guarded.skipped === 1 ? 'leg' : 'legs'}: ${guarded.reasons.join(' · ')}` : '');
    const next: Scan = { slips: buildSlips(guarded.kept, f), legs: guarded.kept.length, games, builtAt: Date.now(), filters: f, drawSlips: f.includeDraws ? buildDrawSlips(drawLegs, f) : [], draws: drawLegs.length, scanned: f };
    saveStored(DAILY_KEY, remember({ builtAt: next.builtAt, scan: next, games: legsAll, drawGames: drawLegs }));
    setScan(next);
    setSaved({ legs: legsAll, draws: drawLegs });
    if (failedLeagues > 0) setMsg(`Finished scan (${failedLeagues} league request${failedLeagues === 1 ? '' : 's'} skipped or timed out).`);
  }

  // Builds the slips again from the saved games with the current filters. No network call.
  function rebuild() {
    if (progress || !scan) return;
    const p = prepare();
    if (!p) return;
    const f = p.f;
    if (changed(f, scan.scanned, scan.builtAt)) { setMsg('Filters changed beyond the saved scan. Tap Build to scan again.'); return; }
    const was = scan.scanned;
    const groupOf = (l: DailyLeg): string => {
      if (l.group && ALL_MARKETS.includes(l.group)) return l.group;
      const map: Record<string, string> = {
        goals_ou: 'goals', btts: 'btts', '1x2': 'result', double_chance: 'doublechance',
        fh_goals_ou: 'firsthalf', sh_goals_ou: 'secondhalf', corners_ou: 'corners',
        cards_ou: 'cards', handicap: 'handicap', fh_double_chance: 'fhdc', sh_double_chance: 'shdc',
      };
      return l.market ? (map[l.market] ?? '') : '';
    };
    const keep = (l: DailyLeg) => {
      const g = groupOf(l);
      const marketOk = !g || f.markets.includes(g);
      const sideOk = matchesOuSide(g || l.group, l.side, f.ouSide);
      const leagueOk = f.leagues.length === 0 || f.leagues.includes(l.competitionId);
      const oddsOk = f.minLegOdds <= was.minLegOdds || (l.probability > 0 && 1 / l.probability >= f.minLegOdds - 1e-9);
      return marketOk && sideOk && leagueOk && oddsOk;
    };
    const filteredRaw = attachBookOdds(saved.legs.filter(keep), prices, manualOdds);
    const guarded = filterByGuard(filteredRaw, prices, anomalyPrefs.enabled);
    setGuardSkipMsg(guarded.skipped > 0 ? `Guard skipped ${guarded.skipped} ${guarded.skipped === 1 ? 'leg' : 'legs'}: ${guarded.reasons.join(' · ')}` : '');
    const next: Scan = { ...scan, slips: buildSlips(guarded.kept, f), legs: guarded.kept.length, filters: f, drawSlips: f.includeDraws ? buildDrawSlips(saved.draws, f) : [] };
    saveStored(DAILY_KEY, remember({ scan: next, games: attachBookOdds(saved.legs, prices, manualOdds) }));
    setScan(next);
    setMsg(`Rebuilt from ${guarded.kept.length} matching saved ${guarded.kept.length === 1 ? 'leg' : 'legs'}.`);
  }



  function applyManualOdd(leg: DailyLeg, raw: string) {
    const k = priceKey(leg);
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
      const updatedLegs = attachBookOdds(saved.legs, prices, nextOverrides);
      const rebuilt: Scan = { ...scan, slips: buildSlips(updatedLegs, scan.filters) };
      saveStored(DAILY_KEY, remember({ scan: rebuilt, games: updatedLegs }));
      setSaved((s) => ({ ...s, legs: updatedLegs }));
      setScan(rebuilt);
    }
  }

  function cancel() {
    cancelled.current = true;
    ctl.current?.abort();
  }

  function addSlip(s: DailySlip) {
    for (const l of s.legs) {
      addLeg({ id: `daily-${l.competitionId}-${l.home}-${l.away}-${l.label}`, match: l.match, label: l.label, probability: l.probability } as SlipLeg);
    }
    notify(`Added ${s.legs.length} ${s.legs.length === 1 ? 'leg' : 'legs'} to Slips → My slip`);
  }

  async function copySlip(s: DailySlip, title: string) {
    const margin = scan?.filters.estMargin ?? DEFAULT_EST_MARGIN;
    const total = s.legs.reduce((a, l) => a * bookOddOf(l, margin).odd, 1);
    const lines = [
      `${title} (~${total.toFixed(2)} est. odds · ${winText(s)}% chance)`,
      ...s.legs.map((l, i) => `${i + 1}. ${l.match} — ${l.label} (${Math.round(l.probability * 100)}%)`),
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      notify('Copied — paste in your betting app');
    } catch {
      notify('Could not copy — tap Add to slip instead');
    }
  }

  const dy = form.days;
  const win = form.from.trim() !== '' && form.to.trim() !== '';
  const buildLabel = win ? 'Build slips for this window' : dy.range ? `Build slips for the next ${dy.range} days` : dy.tomorrow && !dy.today ? "Build tomorrow's slips" : dy.tomorrow ? 'Build slips for today and tomorrow' : "Build today's slips";
  const todayOnly = !scan || (scan.filters.dayOffsets.length === 1 && scan.filters.dayOffsets[0] === 0);
  const winFrom = scan?.filters.from;
  const winTo = scan?.filters.to;
  const hasGames = saved.legs.length > 0 || saved.draws.length > 0;
  const mins = scan ? Math.max(0, Math.floor((now - scan.builtAt) / 60000)) : 0;
  const ageTxt = mins < 1 ? 'just now' : mins < 60 ? `${mins} min ago` : `${Math.floor(mins / 60)} h ago`;
  const stale = !!scan && now - scan.builtAt > 3600000;
  const activePreset = PRESETS.find((p) => p.ouSide === form.ouSide && sameSet(p.markets, form.markets))?.id ?? '';
  const marketSummary = activePreset
    ? PRESETS.find((p) => p.id === activePreset)?.label ?? 'Custom'
    : `${form.markets.length === ALL_MARKETS.length ? 'All markets' : `${form.markets.length} market${form.markets.length === 1 ? '' : 's'}`}${form.ouSide !== 'all' ? ` · ${form.ouSide === 'over' ? 'Overs' : 'Unders'}` : ''}`;
  const whenSummary = win ? 'Custom' : dy.range ? `${dy.range} days` : dy.tomorrow && !dy.today ? 'Tomorrow' : dy.tomorrow ? '2 days' : 'Today';
  const selectWhen = (v: 'today' | 'tomorrow' | '3' | '7') => {
    const days: Days = v === '3' ? { today: false, tomorrow: false, range: 3 } : v === '7' ? { today: false, tomorrow: false, range: 7 } : v === 'tomorrow' ? { today: false, tomorrow: true, range: 0 } : { today: true, tomorrow: false, range: 0 };
    set({ days, from: '', to: '' });
  };
  const whenValue = win ? '' : dy.range === 3 ? '3' : dy.range === 7 ? '7' : dy.tomorrow && !dy.today ? 'tomorrow' : dy.today && !dy.tomorrow ? 'today' : '';
  const smallInput = { minHeight: 40, fontSize: 15, padding: '0 10px' } as const;
  return (
    <div className="card stack">
      <div className="stack" style={{ gap: 2 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <span className="h2">Daily slips</span>
          {scan && <span className="label">Built {new Date(scan.builtAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ({ageTxt})</span>}
        </div>
        <span className="label">1. Tap Build &nbsp;·&nbsp; 2. Tap Copy to book (or Add to slip)</span>
      </div>
      {stale && <div className="muted" style={{ color: '#b45309', fontWeight: 600 }}>Older than an hour. Games may have started. Refresh before you play.</div>}
      <details className="acc">
        <summary>
          <span>Filters</span>
          <span className="label" style={{ fontWeight: 600, marginLeft: 'auto', marginRight: 8 }}>{marketSummary} · {whenSummary} · {form.minP}–{form.maxP}%</span>
        </summary>
        <div className="acc-body stack" style={{ gap: 14 }}>
          <div className="stack" style={{ gap: 6 }}>
            <div style={FILTER_LABEL}>What to bet</div>
            <div className="row" style={{ gap: 6 }}>
              {PRESETS.map((p) => (
                <Pill key={p.id} active={activePreset === p.id} onClick={() => set({ markets: [...p.markets], ouSide: p.ouSide })}>{p.label}</Pill>
              ))}
            </div>
          </div>

          <div className="stack" style={{ gap: 6 }}>
            <div style={FILTER_LABEL}>When</div>
            <div className="seg" role="group" aria-label="Days to scan" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', width: '100%' }}>
              {([['today', 'Today'], ['tomorrow', 'Tomorrow'], ['3', '3 days'], ['7', '7 days']] as const).map(([v, label]) => (
                <button key={v} type="button" aria-pressed={whenValue === v} onClick={() => selectWhen(v)} style={{ minHeight: 36, padding: '0 6px', fontSize: 13 }}>{label}</button>
              ))}
            </div>
            {win && <div className="label">Using custom date window</div>}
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
            {(() => {
              const minPVal = num(form.minP) / 100;
              const maxPVal = num(form.maxP) / 100;
              if (Number.isFinite(minPVal) && Number.isFinite(maxPVal) && minPVal > maxPVal) {
                return <Notice tone="warn">Min % is higher than Max % — they will be swapped automatically.</Notice>;
              }
              return null;
            })()}
          </div>

          <details style={{ borderTop: '1px solid var(--border)', paddingTop: 10 }}>
            <summary style={{ cursor: 'pointer', fontSize: 13, fontWeight: 600, color: 'var(--muted)' }}>Advanced (custom markets, leagues, margin, draws)</summary>
            <div className="stack" style={{ paddingTop: 12, gap: 14 }}>
              <div className="stack" style={{ gap: 8 }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span style={FILTER_LABEL}>Custom markets</span>
                  <div className="seg" role="group" aria-label="Over or Under filter">
                    {([['all', 'Both'], ['over', 'Over'], ['under', 'Under']] as const).map(([v, label]) => (
                      <button key={v} type="button" aria-pressed={form.ouSide === v} onClick={() => set({ ouSide: v })} style={{ minHeight: 30, padding: '0 10px', fontSize: 12 }}>{label}</button>
                    ))}
                  </div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  {OU_MARKETS.map((m) => (
                    <Pill key={m} active={form.markets.includes(m)} onClick={() => set({ markets: flip(form.markets, m) })}>{MARKET_LABELS[m] ?? m}</Pill>
                  ))}
                  {OTHER_MARKETS.map((m) => (
                    <Pill key={m} active={form.markets.includes(m)} onClick={() => set({ markets: flip(form.markets, m) })}>{MARKET_LABELS[m] ?? m}</Pill>
                  ))}
                </div>
                {form.ouSide !== 'all' && <div className="label">Over/Under setting applies to goals, halves, corners &amp; cards.</div>}
              </div>

              <div className="stack" style={{ gap: 6 }}>
                <div style={FILTER_LABEL}>Slip limits &amp; margin</div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
                  <label className="stack" style={{ gap: 4 }}>
                    <span className="label">Margin %</span>
                    <input className="input" type="number" inputMode="decimal" min={0} max={15} step={0.5} style={smallInput} value={form.estMargin} onChange={(e) => set({ estMargin: e.target.value })} />
                  </label>
                  <label className="stack" style={{ gap: 4 }}>
                    <span className="label">Max legs</span>
                    <input className="input" type="number" inputMode="numeric" min={1} max={MAX_LEGS_LIMIT} step={1} style={smallInput} value={form.maxLegs} onChange={(e) => set({ maxLegs: e.target.value })} />
                  </label>
                  <label className="stack" style={{ gap: 4 }}>
                    <span className="label">Shared legs</span>
                    <input className="input" type="number" inputMode="numeric" min={0} max={10} step={1} style={smallInput} value={form.shared} onChange={(e) => set({ shared: e.target.value })} />
                  </label>
                </div>
                <div className="label">Margin % is only used when live bookmaker odds aren&apos;t available.</div>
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
                <div className="row" style={{ gap: 6 }}>
                  <Pill active={form.full} onClick={() => set({ full: !form.full })}>Full-stats leagues only</Pill>
                  <Pill active={form.skipLowSample} onClick={() => set({ skipLowSample: !form.skipLowSample })}>Skip low-sample (&lt; 6g)</Pill>
                </div>
              </div>

              <div className="stack" style={{ gap: 6 }}>
                <div style={FILTER_LABEL}>Custom dates</div>
                <div style={GRID2}>
                  <label className="stack" style={{ gap: 4 }}>
                    <span className="label">From</span>
                    <input className="input" type="datetime-local" style={smallInput} value={form.from} onChange={(e) => set({ from: e.target.value })} />
                  </label>
                  <label className="stack" style={{ gap: 4 }}>
                    <span className="label">To</span>
                    <input className="input" type="datetime-local" style={smallInput} value={form.to} onChange={(e) => set({ to: e.target.value })} />
                  </label>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <Pill active={form.mix} onClick={() => set({ mix: !form.mix })}>Mix games across days</Pill>
                  {win && <button type="button" className="btn ghost sm" onClick={() => set({ from: '', to: '' })}>Clear window</button>}
                </div>
              </div>

              <div className="stack" style={{ gap: 6 }}>
                <div className="row"><Pill active={form.draws} onClick={() => set({ draws: !form.draws })}>Include draw slips (separate)</Pill></div>
                {form.draws && (
                  <div style={GRID2}>
                    <label className="stack" style={{ gap: 4 }}>
                      <span className="label">Draw min %</span>
                      <input className="input" type="number" inputMode="decimal" min={HARD_DRAW_MIN * 100} max={HARD_DRAW_MAX * 100} step={1} style={smallInput} value={form.drawMin} onChange={(e) => set({ drawMin: e.target.value })} />
                    </label>
                    <label className="stack" style={{ gap: 4 }}>
                      <span className="label">Draw max %</span>
                      <input className="input" type="number" inputMode="decimal" min={HARD_DRAW_MIN * 100} max={HARD_DRAW_MAX * 100} step={1} style={smallInput} value={form.drawMax} onChange={(e) => set({ drawMax: e.target.value })} />
                    </label>
                  </div>
                )}
              </div>

              <div className="stack" style={{ gap: 6, paddingTop: 6, borderTop: '1px solid var(--border)' }}>
                <div style={FILTER_LABEL}>Protection &amp; saved scan</div>
                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  <Pill active={anomalyPrefs.enabled} onClick={toggleAnomalyGuard}>
                    {anomalyPrefs.enabled ? 'Auto-skip risky odds/anomalies' : 'Skip risky odds/anomalies: off'}
                  </Pill>
                  {hasGames && !progress && !refining && (
                    <button type="button" className="btn ghost sm" onClick={rebuild}>Rebuild saved scan</button>
                  )}
                </div>
              </div>
            </div>
          </details>

          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="label">Limits: {Math.round(HARD_MIN_P * 100)}%–{Math.round(HARD_MAX_P * 100)}%</span>
            <button type="button" className="btn ghost sm" onClick={() => { setForm(FORM0); setMsg(''); }}>Reset</button>
          </div>
        </div>
      </details>

      <div className="stack" style={{ gap: 8 }}>
        <div style={GRID2}>
          <label className="stack" style={{ gap: 4 }}>
            <span className="label">My target odds</span>
            <input className="input" type="number" inputMode="decimal" min={1.5} max={100} step={0.1} placeholder="e.g. 5" style={smallInput} value={form.target} onChange={(e) => set({ target: e.target.value })} />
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
        {(() => {
          const minPVal = num(form.minP) / 100;
          const minOddsVal = num(form.minOdds);
          const maxPossibleFair = Number.isFinite(minPVal) && minPVal > 0 ? 1 / minPVal : 0;
          if (maxPossibleFair > 0 && Number.isFinite(minOddsVal) && minOddsVal > maxPossibleFair + 0.005) {
            return <Notice tone="warn">Min odds per leg ({minOddsVal.toFixed(2)}) is higher than possible at Min {Math.round(minPVal * 100)}% (max {maxPossibleFair.toFixed(2)}). Lower it or lower Min % in Filters.</Notice>;
          }
          return null;
        })()}
      </div>

      <div className="row">
        <button type="button" className="btn" disabled={!!progress || !!refining} onClick={run}>{buildLabel}</button>
        {scan && hasGames && !progress && !refining && (
          <button type="button" className="btn ghost" disabled={checkingResults} onClick={() => void checkResults()}>
            {checkingResults ? 'Checking…' : 'Check results'}
          </button>
        )}
        {(progress || refining) && <button type="button" className="btn ghost" onClick={cancel}>Cancel</button>}
      </div>
      {progress && <div className="muted">Scanning {progress.n} of {progress.m} leagues{progress.k > 1 ? `, day ${progress.d} of ${progress.k}` : ''}... {progress.found} matches found</div>}
      {!progress && refining === 'news' && <div className="label" style={{ color: 'var(--accent)' }}>Checking team news &amp; lineups…</div>}
      {!progress && refining === 'odds' && <div className="label" style={{ color: 'var(--accent)' }}>Checking live bookmaker odds…</div>}
      {msg && <Notice tone="info">{msg}</Notice>}
      {guardSkipMsg && (
        <Notice tone="warn">
          <details>
            <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Auto-protection skipped some matches (tap for details)</summary>
            <div className="label" style={{ marginTop: 4 }}>
              {guardSkipMsg}{' '}
              <Link href="/log?tab=stats" style={{ textDecoration: 'underline', fontWeight: 600 }}>View in Log →</Link>
            </div>
          </details>
        </Notice>
      )}
      {scan && scan.legs === 0 && (
        <EmptyState title={winFrom ? (scan.games === 0 ? 'No games kick off in this window' : 'No games with qualifying picks in this window') : `No games with qualifying picks ${todayOnly ? 'today' : 'for these days'}`} />
      )}
      {scan && scan.legs > 0 && (() => {
        const mode = scan.filters.rankMode ?? form.rankMode;
        const margin = scan.filters.estMargin ?? DEFAULT_EST_MARGIN;
        const singles = topSinglesOf(
          attachBookOdds(saved.legs, prices, manualOdds).filter((l) => !scan.filters.skipLowSample || typeof l.sampleSize !== 'number' || l.sampleSize >= 6),
          mode,
          margin,
          5,
        );
        return (
          <div className="stack" style={{ gap: 12 }}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="h2">Top singles</span>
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
                const edgePct = (info.edgeVsDevig ?? info.ev) * 100;
                const badgeCls = conf.level === 'high' ? 'badge ok' : conf.level === 'medium' ? 'badge' : 'badge warn';
                return (
                  <div key={`single-${l.match}-${l.label}`} style={ROW}>
                    <div style={{ minWidth: 0 }}>
                      <div className="row" style={{ gap: 6, marginBottom: 2, flexWrap: 'wrap' }}>
                        <span className="label">{l.match}</span>
                        <span className={badgeCls} style={{ fontSize: 10, padding: '1px 6px' }}>{conf.label}</span>
                        {outcomeBadge(l, isMonitored(monitorIdOf(l)))}
                      </div>
                      <div style={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{l.label}</div>
                      {outcomeDetail(l)}
                      <div className="label">
                        {Math.round(l.probability * 100)}% · Fair {fair.toFixed(2)} · {info.real ? `Book ${info.odd.toFixed(2)}` : `Est ${info.odd.toFixed(2)}`}
                        {info.real && (
                          <span style={{ color: edgePct >= 3 ? 'var(--ok)' : edgePct < 0 ? 'var(--warn)' : undefined, fontWeight: 600 }}>
                            {` · ${edgePct >= 0 ? '+' : '−'}${Math.abs(edgePct).toFixed(1)}% ${info.edgeVsDevig !== null ? 'no-vig' : 'EV'}`}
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
                          return flat > 0 ? <div className="label" style={{ color: 'var(--muted)' }}>Flat unit: {formatAmt(flat)} (add book odd for 1/4 Kelly)</div> : null;
                        }
                        return null;
                      })()}
                      {(l.newsNote || l.shift || l.referee) && (
                        <div className="label" style={{ color: 'var(--muted)' }}>
                          {typeof l.shift === 'number' && Math.abs(l.shift) >= 0.005 ? `News ${l.shift > 0 ? '+' : '−'}${Math.round(Math.abs(l.shift) * 100)}%: ${l.newsNote ?? 'squad/form note'}` : l.newsNote ? `News: ${l.newsNote}` : ''}
                          {(l.newsNote || (typeof l.shift === 'number' && Math.abs(l.shift) >= 0.005)) && l.referee ? ' · ' : ''}
                          {l.referee ? `Ref: ${l.referee}` : ''}
                        </div>
                      )}
                      <div className="row" style={{ gap: 6, marginTop: 6 }}>
                        {monitorButton(l)}
                      </div>
                    </div>
                    <button type="button" className="btn secondary sm" style={{ flex: 'none' }} onClick={() => addSingle(l)}>+ Slip</button>
                  </div>
                );
              })}
              <div className="label" style={{ paddingTop: 4 }}>
                {mode === 'value'
                  ? 'Value mode prioritizes real-priced +EV picks weighted by data confidence. Singles avoid multiplied bookie margin.'
                  : 'Safe % mode ranks highest model probability first. Singles avoid multiplied bookie margin.'}
              </div>
            </div>
          </div>
        );
      })()}
      {scan && scan.legs > 0 && scan.slips.map((s) => (
        <div key={`${s.day ?? ''}-${s.target}`} className="card flat stack">
          {s.day ? <div className="label">{dayLabel(s.day)}</div> : null}
          {winFrom && winTo ? <div className="label">Games from {wstamp(winFrom)} to {wstamp(winTo)}</div> : null}
          {s.legs.length === 0 ? (
            <>
              <div className="h2">Target ~{s.target}</div>
              <div className="muted">{s.note}</div>
            </>
          ) : (
            <>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="h2">Target ~{s.target}</span>
                <div className="row" style={{ gap: 6 }}>
                  {slipSummaryBadge(s.legs)}
                  <span className="badge">{s.legs.length} {s.legs.length === 1 ? 'leg' : 'legs'}</span>
                </div>
              </div>
              <div className="row" style={{ gap: 24, flexWrap: 'wrap' }}>
                {(() => {
                  const margin = scan.filters.estMargin ?? DEFAULT_EST_MARGIN;
                  const liveProd = s.legs.reduce((a, l) => a * bookOddOf(l, margin).odd, 1);
                  const realCount = s.legs.filter((l) => bookOddOf(l, margin).real).length;
                  const hitsTarget = liveProd >= s.target - 0.01;
                  const srcLabel = realCount === s.legs.length
                    ? 'Bookmaker odds'
                    : realCount > 0
                      ? `Mixed (${realCount}/${s.legs.length} real)`
                      : `Est. bookable (~${Math.round(margin * 100)}% margin)`;
                  return (
                    <Stat
                      label={srcLabel}
                      value={liveProd.toFixed(2)}
                      tone={hitsTarget ? 'ok' : 'warn'}
                      sub={hitsTarget ? `Meets ≥ ${s.target.toFixed(2)} target` : `Below ${s.target.toFixed(2)} target`}
                    />
                  );
                })()}
                <Stat label="Fair odds" value={s.odds.toFixed(2)} />
                <Stat label="Win chance" value={`${winText(s)}%`} tone={s.probability < 0.5 ? 'warn' : 'ok'} />
              </div>
              <div className="muted">About 1 in {oneIn(s)}</div>
              {(() => {
                const margin = scan.filters.estMargin ?? DEFAULT_EST_MARGIN;
                const liveProd = s.legs.reduce((a, l) => a * bookOddOf(l, margin).odd, 1);
                const allReal = s.legs.every((l) => bookOddOf(l, margin).real);
                if (allReal) {
                  const st = suggestStake(s.probability, liveProd, bankPrefs);
                  return <div className="label" style={{ color: st.positiveEdge ? 'var(--ok)' : 'var(--muted)', fontWeight: 600 }}>{st.text}</div>;
                }
                const flat = bankPrefs.unitSize ?? (bankPrefs.bankroll ? bankPrefs.bankroll * 0.01 : 0);
                if (flat > 0) {
                  return <div className="label" style={{ color: 'var(--muted)' }}>Flat unit: {formatAmt(flat)} · Tap Est odds for 1/4 Kelly sizing</div>;
                }
                return null;
              })()}
              <div className="muted">{s.note}</div>
              {s.legs.length >= 9 && (
                <div className="label" style={{ color: 'var(--warn)' }}>
                  Tip: {s.legs.length} legs compounds bookie margin. Lower Max % slightly to hit ~{s.target} in fewer legs.
                </div>
              )}
              {(s.sharedWith ?? []).filter((x) => x.count > 0).map((x) => (
                <div key={x.target} className="muted" style={{ color: '#b45309', fontWeight: 600 }}>Shares {x.count} {x.count === 1 ? 'leg' : 'legs'} with the ~{x.target} slip</div>
              ))}
              <div className="label">Legs between {pc(scan.filters.minP)}% and {pc(scan.filters.maxP)}%</div>
              {s.from && s.to && <div className="label">{stamp(s.from)} to {stamp(s.to)}</div>}
              <div className="muted">This slip settles after the last game</div>
              <div>
                {s.legs.map((l) => {
                  const margin = scan.filters.estMargin ?? DEFAULT_EST_MARGIN;
                  const pk = priceKey(l);
                  const bInfo = bookOddOf(l, margin);
                  const fair = l.probability > 0 ? 1 / l.probability : 0;
                  const edge = fair > 0 ? (bInfo.odd / fair - 1) * 100 : 0;
                  const isEditing = editingKey === pk;
                  return (
                    <div key={l.match + l.label} style={ROW}>
                      <div style={{ minWidth: 0 }}>
                        <div className="row" style={{ gap: 6, marginBottom: 2, flexWrap: 'wrap' }}>
                          <span className="label">{l.match}</span>
                          {outcomeBadge(l, isTicketMonitored(`Target ~${s.target}`, s.legs))}
                          {(() => {
                            const ev = evaluateLegGuard(l, guardReport, guardPrefs, activeMonKeys);
                            const an = anomalyPrefs.enabled ? evaluatePreMatchAnomaly(l, prices[pk], lessons) : null;
                            const tags = [...(ev.blocked ? [] : ev.warnings), ...(an && !an.severe ? an.tags : [])];
                            if (tags.length === 0) return null;
                            return (
                              <span className="badge warn" style={{ fontSize: 10, padding: '1px 6px' }} title={[...ev.warnings, ...(an?.reasons ?? [])].join(' · ')}>
                                {tags[0]}
                              </span>
                            );
                          })()}
                        </div>
                        <div style={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{l.label}</div>
                        {outcomeDetail(l)}
                        {(l.newsNote || l.shift || l.referee) && (
                          <div className="label" style={{ color: 'var(--muted)' }}>
                            {typeof l.shift === 'number' && Math.abs(l.shift) >= 0.005 ? `News ${l.shift > 0 ? '+' : '−'}${Math.round(Math.abs(l.shift) * 100)}%: ${l.newsNote ?? 'adjusted'}` : l.newsNote ? `News: ${l.newsNote}` : ''}
                            {(l.newsNote || (typeof l.shift === 'number' && Math.abs(l.shift) >= 0.005)) && l.referee ? ' · ' : ''}
                            {l.referee ? `Ref: ${l.referee}` : ''}
                          </div>
                        )}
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
                                title="Tap to enter your bookmaker's exact odd"
                                style={{ background: 'none', border: 0, padding: 0, color: bInfo.real ? 'var(--text)' : 'var(--muted)', font: 'inherit', textDecoration: 'underline dotted', cursor: 'pointer' }}
                              >
                                {bInfo.real ? `${l.bookName === 'Manual' ? 'You' : 'Book'} ${bInfo.odd.toFixed(2)}` : `Est ${bInfo.odd.toFixed(2)}`}
                              </button>
                            </span>
                            {bInfo.real && (
                              <span className="label" style={{ display: 'block', color: edge >= 5 ? 'var(--ok)' : edge < 0 ? 'var(--warn)' : undefined }}>
                                {edge >= 0 ? '+' : '−'}{Math.abs(edge).toFixed(1)}%{l.bookName && l.bookName !== 'Manual' ? ` · ${l.bookName}` : ''}
                              </span>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className="btn" style={{ flex: 1, minWidth: 130 }} onClick={() => void copySlip(s, `Daily ~${s.target}`)}>Copy to book</button>
                <button type="button" className="btn secondary" style={{ flex: 1, minWidth: 115 }} onClick={() => addSlip(s)}>+ My slip</button>
                {monitorTicketButton(
                  `Target ~${s.target}`,
                  s.legs,
                  s.legs.reduce((a, l) => a * bookOddOf(l, scan.filters.estMargin ?? DEFAULT_EST_MARGIN).odd, 1),
                  s.probability,
                )}
              </div>
            </>
          )}
          <div className="muted">Tap any leg&apos;s Est/Book odd to type your sportsbook&apos;s exact price and rebuild live. No guarantees.</div>
        </div>
      ))}
      {scan && scan.legs > 0 && (scan.filters.maxShared ?? 0) === 0 && (
        <div className="muted">{"Each leg is used in one slip only, so one failed leg can't sink the others."}</div>
      )}
      {scan && scan.filters.includeDraws && (
        <div className="stack">
          <span className="h2">Draw slips</span>
          {scan.drawSlips.every((s) => s.legs.length === 0) ? (
            <div className="muted">No draw legs today (found {scan.draws})</div>
          ) : scan.drawSlips.map((s) => (
            <div key={`draw-${s.day ?? ''}-${s.target}`} className="card flat stack">
              {s.day ? <div className="label">{dayLabel(s.day)}</div> : null}
              {s.legs.length === 0 ? (
                <>
                  <div className="h2">All draws</div>
                  <div className="muted">{s.note}</div>
                </>
              ) : (
                <>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <span className="h2">All draws</span>
                    <div className="row" style={{ gap: 6 }}>
                      {slipSummaryBadge(s.legs)}
                      <span className="badge">{s.legs.length} {s.legs.length === 1 ? 'leg' : 'legs'}</span>
                    </div>
                  </div>
                  <div className="row" style={{ gap: 24 }}>
                    <Stat label="Total odds" value={s.odds.toFixed(2)} />
                    <Stat label="Win chance" value={`${winText(s)}%`} tone="warn" />
                  </div>
                  <div className="muted">About 1 in {oneIn(s)}</div>
                  <div className="muted">{s.note}</div>
                  {s.from && s.to && <div className="label">{stamp(s.from)} to {stamp(s.to)}</div>}
                  <div>
                    {s.legs.map((l) => (
                      <div key={l.match + l.label} style={ROW}>
                        <div style={{ minWidth: 0 }}>
                        <div className="row" style={{ gap: 6, marginBottom: 2, flexWrap: 'wrap' }}>
                          <span className="label">{l.match}</span>
                          {outcomeBadge(l, isTicketMonitored(s.day ? `All draws (${dayLabel(s.day)})` : 'All draws', s.legs))}
                        </div>
                        <div style={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{l.label}</div>
                        {outcomeDetail(l)}
                      </div>
                      <span className="num" style={{ fontWeight: 700, textAlign: 'right' }}>{Math.round(l.probability * 100)}%</span>
                    </div>
                  ))}
                </div>
                <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" className="btn" style={{ flex: 1, minWidth: 130 }} onClick={() => void copySlip(s, s.day ? `All draws (${dayLabel(s.day)})` : 'All draws')}>Copy to book</button>
                  <button type="button" className="btn secondary" style={{ flex: 1, minWidth: 115 }} onClick={() => addSlip(s)}>+ My slip</button>
                  {monitorTicketButton(s.day ? `All draws (${dayLabel(s.day)})` : 'All draws', s.legs, s.odds, s.probability)}
                </div>
                </>
              )}
              <div className="muted">Fair odds from the model, not bookmaker prices. No guarantees.</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
