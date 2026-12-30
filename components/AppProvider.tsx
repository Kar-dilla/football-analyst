'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { loadPicks, removePick, savePick, updatePick } from '@/lib/store';
import { loadSlip, saveSlip } from '@/lib/slip';
import type { SlipLeg } from '@/lib/slip';
import { useAuth } from '@/components/AuthProvider';
import { apiFetch } from '@/lib/apiFetch';
import {
  deleteCloudMonitored,
  deleteCloudPick,
  listSharedLessons,
  listSharedResults,
  loadCloudMonitored,
  loadCloudPicks,
  loadCloudSlip,
  publishSharedLesson,
  publishSharedResult,
  saveCloudMonitored,
  saveCloudPick,
  saveCloudSlip,
  updateCloudPick,
} from '@/lib/cloudStore';
import type { SharedResultRecord } from '@/lib/cloudStore';
import {
  extractAuditableLegsFromPicks,
  loadLossLessons,
  mergeLesson,
  mergeLessonLists,
  saveLossLessons,
} from '@/lib/lossLessons';
import type { LossLesson, LostLegCandidate } from '@/lib/lossLessons';
import type { LossPostMortem } from '@/lib/gemini';
import { getCompetition } from '@/lib/registry';
import { loadMonitored, MAX_MONITORED, saveMonitored } from '@/lib/monitor';
import type { MonitoredGame } from '@/lib/monitor';
import type { MenuItem } from '@/lib/best';
import type { Analysis, GapFacts, ParsedQuery, Pick } from '@/lib/types';

const MAX_LEGS = 30;
const SEP = ' \u2014 ';
const OU = ['goals_ou', 'fh_goals_ou', 'sh_goals_ou', 'corners_ou', 'cards_ou'];
const NAME: Record<string, string> = { goals_ou: 'goals', fh_goals_ou: '1H goals', sh_goals_ou: '2H goals', corners_ou: 'corners', cards_ou: 'cards', btts: 'BTTS', '1x2': 'Result', double_chance: 'Double chance', window_goals: 'Goal window', fh_subs: '1H sub' };

export type LegResult = 'added' | 'duplicate' | 'full';

export interface AppState {
  analysis: Analysis | null; threshold: number; raw: string; competitionId: string; usedGapFill: boolean;
  analyzeError: string; picks: Pick[]; picksReady: boolean; slip: SlipLeg[]; monitored: MonitoredGame[];
  sharedLessons: LossLesson[];
  lessons: LossLesson[];
  sharedResults: SharedResultRecord[];
  analystQueueStatus: {
    running: boolean;
    currentMatch: string;
    remaining: number;
    lastNotice: string;
    lastError: string;
  };
  analyzeLegNow: (c: LostLegCandidate) => Promise<boolean>;
  runAnalystSweep: () => void;
  toggleLessonActive: (id: string) => void;
  removeLesson: (id: string) => void;
  publishLessonToShared: (lesson: LossLesson) => Promise<void>;
  publishOutcomeToShared: (item: Parameters<typeof publishSharedResult>[1]) => Promise<void>;
  setResult: (analysis: Analysis, threshold: number, raw: string, competitionId: string) => void;
  rerun: (gap: GapFacts) => Promise<void>;
  analyzeItem: (item: MenuItem, competitionId: string) => Promise<boolean>;
  refreshPicks: () => Promise<void>;
  addPickRecord: (pick: Pick) => void;
  patchPickRecord: (id: string, patch: Partial<Pick>) => void;
  deletePickRecord: (id: string) => void;
  addMonitored: (game: MonitoredGame) => LegResult;
  addMonitoredBatch: (games: MonitoredGame[]) => { added: number; full: boolean };
  removeMonitored: (id: string) => void;
  removeMonitoredBatch: (ids: string[]) => void;
  isMonitored: (id: string) => boolean;
  addLeg: (leg: SlipLeg) => LegResult; removeLeg: (id: string) => void; clearSlip: () => void;
  savePickNow: () => void; addAnalysisToSlip: () => LegResult;
  notify: (message: string, undo?: () => void) => void;
  analysisSession: number; sheetOpen: boolean; formResetKey: number;
  openSheet: () => void; closeSheet: () => void; clearAnalysis: () => void;
  finishSave: () => void; finishSlip: () => void; finishBoth: () => void;
}

const Ctx = createContext<AppState | null>(null);

export function useApp(): AppState {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useApp must be used inside AppProvider');
  return ctx;
}

async function post(body: Record<string, unknown>): Promise<Analysis> {
  const res = await apiFetch('/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error((data && data.error) || `Request failed (${res.status})`);
  return data as Analysis;
}

function marketLabel(q: ParsedQuery): string {
  const side = q.side ? q.side.charAt(0).toUpperCase() + q.side.slice(1) : '';
  const line = q.line != null ? String(q.line) : '';
  const name = NAME[q.market] ?? q.market;
  if (OU.includes(q.market)) return [side, line, name].filter(Boolean).join(' ');
  return [name, side, q.windowMinutes ? q.windowMinutes + ' min' : ''].filter(Boolean).join(' ');
}

function legLabel(a: Analysis): string {
  const q = a.query;
  const at = q.raw.indexOf(SEP);
  if (at >= 0) return q.raw.slice(at + SEP.length).trim() || marketLabel(q);
  const lead = q.home + ' vs ' + q.away;
  const s = q.raw.trim();
  const rest = s.slice(0, lead.length).toLowerCase() === lead.toLowerCase() ? s.slice(lead.length) : s;
  return rest.replace(/^[\s,\-\u2013\u2014]+/, '') || marketLabel(q);
}

export function AppProvider({ children }: { children: ReactNode }) {
  const { user, authReady, refreshAccount } = useAuth();
  const uid = user?.uid ?? null;

  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [threshold, setThreshold] = useState(0.85);
  const [raw, setRaw] = useState('');
  const [competitionId, setCompetitionId] = useState('');
  const [usedGapFill, setUsedGapFill] = useState(false);
  const [analyzeError, setAnalyzeError] = useState('');
  const [picks, setPicks] = useState<Pick[]>([]);
  const [picksReady, setPicksReady] = useState(false);
  const [slip, setSlip] = useState<SlipLeg[]>([]);
  const [monitored, setMonitored] = useState<MonitoredGame[]>([]);
  const [sharedLessons, setSharedLessons] = useState<LossLesson[]>([]);
  const [sharedLessonsReady, setSharedLessonsReady] = useState(false);
  const [lessons, setLessons] = useState<LossLesson[]>([]);
  const [sharedResults, setSharedResults] = useState<SharedResultRecord[]>([]);
  const [analystQueueStatus, setAnalystQueueStatus] = useState({
    running: false,
    currentMatch: '',
    remaining: 0,
    lastNotice: '',
    lastError: '',
  });
  const [sweepTick, setSweepTick] = useState(0);
  const lessonsRef = useRef<LossLesson[]>([]);
  const workerBusyRef = useRef(false);
  const attemptCountRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);
  const [toast, setToast] = useState<{ message: string; undo?: () => void } | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [analysisSession, setAnalysisSession] = useState(0);
  const [formResetKey, setFormResetKey] = useState(0);
  const slipRef = useRef<SlipLeg[]>([]);
  const monitoredRef = useRef<MonitoredGame[]>([]);
  const slipSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionRef = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const notify = useCallback((message: string, undo?: () => void) => {
    if (timer.current) clearTimeout(timer.current);
    setToast({ message, undo });
    timer.current = setTimeout(() => setToast(null), 6000);
  }, []);

  const refreshPicks = useCallback(async () => {
    if (uid) {
      try {
        const cloud = await loadCloudPicks(uid);
        setPicks(cloud);
      } catch (e) {
        console.error('[AppProvider] loadCloudPicks failed:', e);
        notify('Could not sync picks from cloud.');
      }
    } else {
      setPicks(loadPicks());
    }
  }, [uid, notify]);

  // Initial load & re-sync whenever auth state resolves or changes
  useEffect(() => {
    if (!authReady) return;
    setPicksReady(false);
    if (uid) {
      void loadCloudPicks(uid)
        .then(setPicks)
        .catch(() => setPicks(loadPicks()))
        .finally(() => setPicksReady(true));
      void loadCloudSlip(uid)
        .then((cloudSlip) => {
          if (cloudSlip !== null) {
            slipRef.current = cloudSlip;
            setSlip(cloudSlip);
          } else {
            const local = loadSlip();
            slipRef.current = local;
            setSlip(local);
            if (local.length > 0) void saveCloudSlip(uid, local).catch(() => undefined);
          }
        })
        .catch(() => {
          const local = loadSlip();
          slipRef.current = local;
          setSlip(local);
        });
      void loadCloudMonitored(uid)
        .then((cloudMon) => {
          if (cloudMon.length > 0) {
            monitoredRef.current = cloudMon;
            setMonitored(cloudMon);
            saveMonitored(cloudMon);
          } else {
            const local = loadMonitored();
            monitoredRef.current = local;
            setMonitored(local);
            for (const g of local.slice(0, 10)) {
              void saveCloudMonitored(uid, g).catch(() => undefined);
            }
          }
        })
        .catch(() => {
          const local = loadMonitored();
          monitoredRef.current = local;
          setMonitored(local);
        });
    } else {
      setPicks(loadPicks());
      setPicksReady(true);
      const s = loadSlip();
      slipRef.current = s;
      setSlip(s);
      const m = loadMonitored();
      monitoredRef.current = m;
      setMonitored(m);
    }
  }, [authReady, uid]);

  useEffect(() => {
    const local = loadLossLessons();
    lessonsRef.current = local;
    setLessons(local);
    void listSharedLessons(80)
      .then((remote) => {
        if (!mountedRef.current) return;
        setSharedLessons(remote);
        const merged = mergeLessonLists(loadLossLessons(), remote);
        lessonsRef.current = merged;
        setLessons(merged);
        saveLossLessons(merged);
      })
      .finally(() => {
        if (mountedRef.current) setSharedLessonsReady(true);
      });
    void listSharedResults(400).then((remote) => {
      if (mountedRef.current && remote.length > 0) setSharedResults(remote);
    });
  }, []);

  const commitLessons = useCallback((next: LossLesson[]) => {
    lessonsRef.current = next;
    setLessons(next);
    saveLossLessons(next);
  }, []);

  const toggleLessonActive = useCallback((id: string) => {
    commitLessons(lessonsRef.current.map((l) => (l.id === id ? { ...l, active: !l.active } : l)));
  }, [commitLessons]);

  const removeLesson = useCallback((id: string) => {
    commitLessons(lessonsRef.current.filter((l) => l.id !== id));
  }, [commitLessons]);

  const publishLessonToShared = useCallback(async (lesson: LossLesson) => {
    if (!uid || !user?.emailVerified) return;
    const ok = await publishSharedLesson(uid, lesson);
    if (ok) {
      setSharedLessons((prev) => [{ ...lesson, shared: true }, ...prev.filter((x) => x.id !== lesson.id)].slice(0, 80));
    }
  }, [uid, user?.emailVerified]);

  const executeLegAudit = useCallback(async (c: LostLegCandidate, silent: boolean): Promise<boolean> => {
    try {
      const compName = getCompetition(c.competitionId)?.name ?? c.competitionId.toUpperCase();
      const res = await apiFetch('/api/loss-audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          outcome: c.outcome,
          home: c.home,
          away: c.away,
          competitionId: c.competitionId,
          competitionName: compName,
          market: c.market,
          side: c.side,
          line: c.line,
          label: c.label,
          modelProb: c.probability,
          settledAt: c.settledAt,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        audit?: LossPostMortem;
        notice?: string;
        error?: string;
      } | null;
      if (!res.ok || !data?.audit) {
        if (mountedRef.current) {
          setAnalystQueueStatus((s) => ({
            ...s,
            lastError: data?.error || `Could not analyze ${c.match}.`,
          }));
        }
        return false;
      }
      const a = data.audit;
      const incoming: LossLesson = {
        id: c.id,
        outcome: c.outcome,
        home: c.home,
        away: c.away,
        match: c.match,
        competitionId: c.competitionId,
        market: c.market,
        side: c.side,
        ...(c.line !== undefined ? { line: c.line } : {}),
        label: c.label,
        summary: a.summary,
        causeType: a.causeType,
        hiddenFactors: a.hiddenFactors,
        lesson: a.lesson,
        appliesTo: a.appliesTo,
        sources: a.sources,
        checkedAt: a.checkedAt,
        active: true,
      };
      const merged = mergeLesson(lessonsRef.current, incoming);
      commitLessons(merged);
      void publishLessonToShared(incoming);
      if (mountedRef.current) {
        setAnalystQueueStatus((s) => ({
          ...s,
          lastError: '',
          lastNotice: data.notice ?? '',
        }));
      }
      if (!silent) {
        notify(`Saved ${c.outcome === 'won' ? 'win' : 'loss'} lesson for ${c.match}`);
      }
      return true;
    } catch {
      if (mountedRef.current) {
        setAnalystQueueStatus((s) => ({ ...s, lastError: `Network error analyzing ${c.match}.` }));
      }
      return false;
    }
  }, [commitLessons, publishLessonToShared, notify]);

  const analyzeLegNow = useCallback(async (c: LostLegCandidate): Promise<boolean> => {
    attemptCountRef.current.set(c.id, (attemptCountRef.current.get(c.id) ?? 0) + 1);
    setAnalystQueueStatus((s) => ({ ...s, running: true, currentMatch: c.match, lastError: '' }));
    const ok = await executeLegAudit(c, false);
    if (mountedRef.current) {
      setAnalystQueueStatus((s) => ({ ...s, running: false, currentMatch: '' }));
    }
    return ok;
  }, [executeLegAudit]);

  const runAnalystSweep = useCallback(() => {
    attemptCountRef.current.clear();
    setSweepTick((t) => t + 1);
  }, []);

  // Steady background Win & Loss Analyst:
  // Once picks and shared memory finish loading, analyzes any unanalyzed settled legs one by one
  // (losses first, then wins) with a gentle 3.5s gap, then rechecks logs automatically.
  useEffect(() => {
    if (!picksReady || !sharedLessonsReady || workerBusyRef.current) return;
    const all = extractAuditableLegsFromPicks(picks);
    const doneIds = new Set(lessonsRef.current.map((l) => l.id));
    const pending = all
      .filter((c) => !doneIds.has(c.id) && (attemptCountRef.current.get(c.id) ?? 0) < 2)
      .sort((a, b) => {
        if (a.outcome !== b.outcome) return a.outcome === 'lost' ? -1 : 1;
        return (b.settledAt ?? '').localeCompare(a.settledAt ?? '');
      });

    if (pending.length === 0) {
      setAnalystQueueStatus((s) => (s.running || s.remaining > 0 ? { ...s, running: false, currentMatch: '', remaining: 0 } : s));
      return;
    }

    workerBusyRef.current = true;
    const next = pending[0];
    attemptCountRef.current.set(next.id, (attemptCountRef.current.get(next.id) ?? 0) + 1);
    setAnalystQueueStatus((s) => ({
      ...s,
      running: true,
      currentMatch: next.match,
      remaining: pending.length,
    }));

    const timerId = setTimeout(() => {
      void executeLegAudit(next, true).finally(() => {
        workerBusyRef.current = false;
        if (!mountedRef.current) return;
        setAnalystQueueStatus((s) => ({
          ...s,
          running: false,
          currentMatch: '',
        }));
        setSweepTick((t) => t + 1);
      });
    }, 3500);

    return () => {
      clearTimeout(timerId);
      workerBusyRef.current = false;
    };
  }, [picksReady, sharedLessonsReady, picks, lessons.length, sweepTick, executeLegAudit]);

  const publishOutcomeToShared = useCallback(async (item: Parameters<typeof publishSharedResult>[1]) => {
    if (!uid || !user?.emailVerified) return;
    const ok = await publishSharedResult(uid, item);
    if (ok) {
      setSharedResults((prev) => {
        const lineKey = item.line !== undefined ? String(item.line).replace('.', 'p') : 'x';
        const key = `${item.matchKey}|${item.market}|${item.side}|${lineKey}`;
        if (prev.some((x) => `${x.matchKey}|${x.market}|${x.side}|${x.line !== undefined ? String(x.line).replace('.', 'p') : 'x'}` === key)) {
          return prev;
        }
        return [
          {
            resultId: `local-${key}`,
            matchKey: item.matchKey,
            matchLabel: item.matchLabel,
            competitionId: item.competitionId,
            market: item.market,
            side: item.side,
            ...(item.line !== undefined ? { line: item.line } : {}),
            probability: item.probability,
            result: item.outcome,
            source: 'ticket' as const,
            ...(item.origin ? { origin: item.origin } : {}),
            label: item.label,
            ...(item.settledAt ? { settledAt: item.settledAt } : {}),
          },
          ...prev,
        ].slice(0, 400);
      });
    }
  }, [uid, user?.emailVerified]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timer.current) clearTimeout(timer.current);
      if (slipSaveTimer.current) clearTimeout(slipSaveTimer.current);
    };
  }, []);

  function bumpSession() { sessionRef.current += 1; setAnalysisSession(sessionRef.current); }

  function commitSlip(next: SlipLeg[]) {
    slipRef.current = next;
    setSlip(next);
    saveSlip(next);
    if (uid) {
      if (slipSaveTimer.current) clearTimeout(slipSaveTimer.current);
      const snapshot = [...next];
      slipSaveTimer.current = setTimeout(() => {
        void saveCloudSlip(uid, snapshot).catch((e) => {
          console.error('[AppProvider] saveCloudSlip failed:', e);
        });
      }, 600);
    }
  }

  function addLeg(leg: SlipLeg): LegResult {
    const cur = slipRef.current;
    if (cur.some((l) => l.id === leg.id)) return 'duplicate';
    if (cur.length >= MAX_LEGS) return 'full';
    commitSlip([...cur, leg]);
    return 'added';
  }
  function removeLeg(id: string) { commitSlip(slipRef.current.filter((l) => l.id !== id)); }
  function clearSlip() { commitSlip([]); }

  function addMonitored(game: MonitoredGame): LegResult {
    const cur = monitoredRef.current;
    if (cur.some((g) => g.id === game.id)) return 'duplicate';
    if (cur.length >= MAX_MONITORED) return 'full';
    const next = [game, ...cur];
    monitoredRef.current = next;
    setMonitored(next);
    saveMonitored(next);
    if (uid) {
      void saveCloudMonitored(uid, game).catch((e) => {
        console.error('[AppProvider] saveCloudMonitored failed:', e);
      });
    }
    return 'added';
  }

  function addMonitoredBatch(games: MonitoredGame[]): { added: number; full: boolean } {
    const cur = monitoredRef.current;
    const existingIds = new Set(cur.map((g) => g.id));
    const toAdd: MonitoredGame[] = [];
    let full = false;
    for (const g of games) {
      if (existingIds.has(g.id)) continue;
      if (cur.length + toAdd.length >= MAX_MONITORED) {
        full = true;
        break;
      }
      existingIds.add(g.id);
      toAdd.push(g);
    }
    if (toAdd.length === 0) return { added: 0, full };
    const next = [...toAdd, ...cur];
    monitoredRef.current = next;
    setMonitored(next);
    saveMonitored(next);
    if (uid) {
      for (const g of toAdd) {
        void saveCloudMonitored(uid, g).catch((e) => {
          console.error('[AppProvider] saveCloudMonitored failed:', e);
        });
      }
    }
    return { added: toAdd.length, full };
  }

  function removeMonitored(id: string) {
    const next = monitoredRef.current.filter((g) => g.id !== id);
    monitoredRef.current = next;
    setMonitored(next);
    saveMonitored(next);
    if (uid) {
      void deleteCloudMonitored(uid, id).catch((e) => {
        console.error('[AppProvider] deleteCloudMonitored failed:', e);
      });
    }
  }

  function removeMonitoredBatch(ids: string[]) {
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    const next = monitoredRef.current.filter((g) => !idSet.has(g.id));
    monitoredRef.current = next;
    setMonitored(next);
    saveMonitored(next);
    if (uid) {
      for (const id of idSet) {
        void deleteCloudMonitored(uid, id).catch((e) => {
          console.error('[AppProvider] deleteCloudMonitored failed:', e);
        });
      }
    }
  }

  function isMonitored(id: string): boolean {
    return monitored.some((g) => g.id === id);
  }

  function addPickRecord(pick: Pick) {
    setPicks((prev) => [pick, ...prev.filter((p) => p.id !== pick.id)]);
    if (uid) {
      void saveCloudPick(uid, pick).catch(() => {
        notify('Could not save pick to cloud. Saved locally.');
        savePick(pick);
      });
    } else {
      savePick(pick);
    }
  }

  function patchPickRecord(id: string, patch: Partial<Pick>) {
    setPicks((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
    if (uid) {
      void updateCloudPick(uid, id, patch).catch(() => {
        notify('Could not update pick in cloud.');
        void refreshPicks();
      });
    } else {
      updatePick(id, patch);
    }
  }

  function deletePickRecord(id: string) {
    setPicks((prev) => prev.filter((p) => p.id !== id));
    if (uid) {
      void deleteCloudPick(uid, id).catch(() => {
        notify('Could not delete pick from cloud.');
        void refreshPicks();
      });
    } else {
      removePick(id);
    }
  }

  function setResult(a: Analysis, t: number, r: string, c: string) {
    setAnalysis(a); setThreshold(t); setRaw(r); setCompetitionId(c); setUsedGapFill(false); setAnalyzeError('');
    setSheetOpen(true); bumpSession();
    void refreshAccount();
  }

  async function rerun(gap: GapFacts): Promise<void> {
    const body: Record<string, unknown> = { raw, threshold, gap };
    if (competitionId) body.competitionId = competitionId;
    const session = sessionRef.current;
    const next = await post(body);
    if (session !== sessionRef.current) return;
    setAnalysis(next);
    setUsedGapFill(true);
    void refreshAccount();
  }

  async function analyzeItem(item: MenuItem, cid: string): Promise<boolean> {
    setAnalyzeError('');
    try {
      setAnalysis(await post({ raw: item.query.raw, threshold, competitionId: cid, query: item.query }));
      setRaw(item.query.raw); setCompetitionId(cid); setUsedGapFill(false);
      setSheetOpen(true); bumpSession();
      void refreshAccount();
      return true;
    } catch (e) {
      setAnalyzeError(e instanceof Error ? e.message : 'Request failed');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return false;
    }
  }

  function savePickNow() {
    if (!analysis) return;
    const fairOdds = analysis.probability > 0 ? Math.round((1 / analysis.probability) * 100) / 100 : undefined;
    addPickRecord({ id: crypto.randomUUID(), analysis, threshold, usedGapFill, ...(fairOdds ? { fairOdds } : {}) });
  }

  function addAnalysisToSlip(): LegResult {
    if (!analysis) return 'duplicate';
    const match = analysis.query.home + ' vs ' + analysis.query.away;
    const label = legLabel(analysis);
    return addLeg({ id: match + '|' + label, match, label, probability: analysis.probability });
  }

  function openSheet() { setSheetOpen(true); }
  function closeSheet() { setSheetOpen(false); }
  function clearAnalysis() {
    setAnalysis(null); setUsedGapFill(false); setRaw(''); setAnalyzeError(''); setSheetOpen(false);
    bumpSession(); setFormResetKey((k) => k + 1);
  }

  function finishSave() {
    if (!analysis) return;
    savePickNow();
    notify('Pick saved');
    clearAnalysis();
  }

  function finishSlip() {
    if (!analysis) return;
    const r = addAnalysisToSlip();
    if (r === 'full') { notify('Slip is full (30 legs)'); return; }
    notify(r === 'duplicate' ? 'Already on your slip' : 'Added to Slips → My slip');
    clearAnalysis();
  }

  function finishBoth() {
    if (!analysis) return;
    savePickNow();
    const r = addAnalysisToSlip();
    notify(r === 'full' ? 'Pick saved. Slip is full (30 legs)' : r === 'duplicate' ? 'Pick saved. Already on your slip' : 'Saved & added to Slips → My slip');
    clearAnalysis();
  }

  const value: AppState = {
    analysis, threshold, raw, competitionId, usedGapFill, analyzeError, picks, picksReady, slip, monitored,
    sharedLessons, lessons, sharedResults, analystQueueStatus,
    analyzeLegNow, runAnalystSweep, toggleLessonActive, removeLesson,
    publishLessonToShared, publishOutcomeToShared,
    setResult, rerun, analyzeItem, refreshPicks, addPickRecord, patchPickRecord, deletePickRecord,
    addMonitored, addMonitoredBatch, removeMonitored, removeMonitoredBatch, isMonitored,
    addLeg, removeLeg, clearSlip, savePickNow, addAnalysisToSlip, notify,
    analysisSession, sheetOpen, formResetKey, openSheet, closeSheet, clearAnalysis, finishSave, finishSlip, finishBoth,
  };
  return (
    <Ctx.Provider value={value}>
      {children}
      {toast && (
        <div className="toast" role="status">
          <span>{toast.message}</span>
          {toast.undo && <button className="btn ghost sm" onClick={() => { toast.undo?.(); setToast(null); }}>Undo</button>}
        </div>
      )}
    </Ctx.Provider>
  );
}
