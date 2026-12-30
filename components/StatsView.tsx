'use client';

import { useEffect, useMemo, useState } from 'react';
import type { Pick } from '@/lib/types';
import { computeStats, summarizeSharedOrigin } from '@/lib/stats';
import type { PnlGroup, PnlPoint } from '@/lib/stats';
import { getCompetition } from '@/lib/registry';
import { useApp } from '@/components/AppProvider';
import { activeMonitoredMatchKeys, analyzeLossGuard, DEFAULT_GUARD_PREFS, extractFacts, loadGuardPrefs, saveGuardPrefs } from '@/lib/lossGuard';
import type { GuardPrefs } from '@/lib/lossGuard';
import { CAUSE_LABELS, detectLessonPatterns, extractAuditableLegsFromPicks } from '@/lib/lossLessons';
import type { LostLegCandidate } from '@/lib/lossLessons';
import { Accordion, EmptyState, Notice, Stat } from '@/components/ui';

type Rate = { n: number; rate: number };
const pct = (x: number) => `${Math.round(x * 100)}%`;
const opt = (x: number | null) => (x === null ? '-' : pct(x));
const b3 = (x: number | null) => (x === null ? '-' : x.toFixed(3));
const signed = (x: number, digits: number, suffix = '') => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(digits)}${suffix}`;
const tone = (x: number): 'ok' | 'bad' | undefined => (x > 0 ? 'ok' : x < 0 ? 'bad' : undefined);
const GRID2 = { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 } as const;
const MARKET: Record<string, string> = {
  goals_ou: 'Goals', btts: 'Both teams to score', '1x2': 'Result', double_chance: 'Double chance',
  fh_goals_ou: '1st half goals', sh_goals_ou: '2nd half goals', corners_ou: 'Corners', cards_ou: 'Cards',
  window_goals: 'Goal window', fh_subs: '1st half sub', handicap: 'Handicap',
  fh_double_chance: '1H double chance', sh_double_chance: '2H double chance',
  home_goals_ou: 'Home team goals', away_goals_ou: 'Away team goals',
  home_fh_goals_ou: 'Home 1H goals', away_fh_goals_ou: 'Away 1H goals',
  home_sh_goals_ou: 'Home 2H goals', away_sh_goals_ou: 'Away 2H goals',
  home_yellows_ou: 'Home yellow cards', away_yellows_ou: 'Away yellow cards',
  home_corners_ou: 'Home corners', away_corners_ou: 'Away corners',
  ticket: 'Ticket (multi-leg)',
};

function PnlCurve({ points }: { points: PnlPoint[] }) {
  if (points.length < 2) return null;
  const values = [0, ...points.map((p) => p.cumUnits)];
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = Math.max(0.5, max - min);
  const W = 320;
  const H = 110;
  const pad = 10;
  const xOf = (i: number) => pad + (i / (values.length - 1)) * (W - pad * 2);
  const yOf = (v: number) => pad + (1 - (v - min) / span) * (H - pad * 2);
  const d = values.map((v, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ');
  const last = values[values.length - 1];
  const color = last >= 0 ? 'var(--ok)' : 'var(--bad)';
  const zeroY = yOf(0);
  return (
    <div style={{ width: '100%' }}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={110} role="img" aria-label="Cumulative profit and loss curve">
        <line x1={pad} y1={zeroY} x2={W - pad} y2={zeroY} stroke="var(--border)" strokeDasharray="3 3" strokeWidth="1" />
        <path d={d} fill="none" stroke={color} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx={xOf(values.length - 1)} cy={yOf(last)} r="3.5" fill={color} />
      </svg>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span className="label">Start 0.00u</span>
        <span className="label num" style={{ color, fontWeight: 700 }}>Now {signed(last, 2, 'u')}</span>
      </div>
    </div>
  );
}

function PnlTable({ rows, name }: { rows: Record<string, PnlGroup>; name?: (k: string) => string }) {
  const keys = Object.keys(rows).sort((a, b) => rows[b].units - rows[a].units || rows[b].n - rows[a].n);
  return (
    <div style={{ overflowX: 'auto' }}>
      <table className="table">
        <thead><tr><th>Group</th><th>W-L</th><th>Hit</th><th>P&amp;L</th><th>ROI</th></tr></thead>
        <tbody>
          {keys.map((k) => {
            const g = rows[k];
            return (
              <tr key={k}>
                <td>{name ? name(k) : k}</td>
                <td className="num">{g.won}-{g.lost}</td>
                <td className="num">{g.n ? pct(g.rate) : '-'}</td>
                <td className="num" style={{ color: g.priced ? (g.units > 0 ? 'var(--ok)' : g.units < 0 ? 'var(--bad)' : undefined) : 'var(--muted)' }}>
                  {g.priced ? signed(g.units, 2, 'u') : '-'}
                </td>
                <td className="num">{g.priced ? signed(g.roiPct * 100, 1, '%') : '-'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Rates({ rows, name }: { rows: Record<string, Rate>; name?: (k: string) => string }) {
  return (
    <div style={{ overflowX: 'auto' }}>
      <table className="table">
        <thead><tr><th>Group</th><th>Settled</th><th>Hit rate</th></tr></thead>
        <tbody>
          {Object.keys(rows).map((k) => (
            <tr key={k}><td>{name ? name(k) : k}</td><td className="num">{rows[k].n}</td><td className="num">{rows[k].n ? pct(rows[k].rate) : '-'}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function StatsView({ picks }: { picks: Pick[] }) {
  const {
    monitored,
    lessons,
    sharedResults,
    analystQueueStatus,
    analyzeLegNow,
    runAnalystSweep,
    toggleLessonActive,
    removeLesson,
  } = useApp();
  const [guardPrefs, setGuardPrefs] = useState<GuardPrefs>(DEFAULT_GUARD_PREFS);
  const [memoryScope, setMemoryScope] = useState<'everyone' | 'you'>('everyone');
  const [auditTab, setAuditTab] = useState<'lost' | 'won'>('lost');
  const [auditingId, setAuditingId] = useState<string>('');
  useEffect(() => {
    setGuardPrefs(loadGuardPrefs());
  }, []);

  const auditableCandidates = useMemo(() => extractAuditableLegsFromPicks(picks), [picks]);
  const auditedIds = useMemo(() => new Set(lessons.map((l) => l.id)), [lessons]);
  const unauditedLosses = useMemo(
    () => auditableCandidates.filter((c) => c.outcome === 'lost' && !auditedIds.has(c.id)),
    [auditableCandidates, auditedIds],
  );
  const unauditedWins = useMemo(
    () => auditableCandidates.filter((c) => c.outcome === 'won' && !auditedIds.has(c.id)),
    [auditableCandidates, auditedIds],
  );
  const unaudited = auditTab === 'won' ? unauditedWins : unauditedLosses;
  const lessonPatterns = useMemo(() => detectLessonPatterns(lessons), [lessons]);

  const auditOne = async (c: LostLegCandidate): Promise<boolean> => {
    setAuditingId(c.id);
    try {
      return await analyzeLegNow(c);
    } finally {
      setAuditingId('');
    }
  };

  const auditBatch = async () => {
    const targets = unaudited.slice(0, 3);
    for (const c of targets) {
      await auditOne(c);
    }
  };

  const updatePrefs = (next: GuardPrefs) => {
    setGuardPrefs(next);
    saveGuardPrefs(next);
  };
  const toggleBlocked = (key: string) => {
    const has = guardPrefs.blockedKeys.includes(key);
    const blockedKeys = has ? guardPrefs.blockedKeys.filter((k) => k !== key) : [...guardPrefs.blockedKeys, key];
    const mutedKeys = has ? guardPrefs.mutedKeys : guardPrefs.mutedKeys.filter((k) => k !== key);
    updatePrefs({ ...guardPrefs, blockedKeys, mutedKeys });
  };
  const toggleMuted = (key: string) => {
    const has = guardPrefs.mutedKeys.includes(key);
    const mutedKeys = has ? guardPrefs.mutedKeys.filter((k) => k !== key) : [...guardPrefs.mutedKeys, key];
    const blockedKeys = has ? guardPrefs.blockedKeys : guardPrefs.blockedKeys.filter((k) => k !== key);
    updatePrefs({ ...guardPrefs, blockedKeys, mutedKeys });
  };

  const dedupedExtraFacts = useMemo(() => {
    if (memoryScope !== 'everyone' || sharedResults.length === 0) return undefined;
    const ownKeys = new Set(
      extractFacts(picks).map((f) => `${f.matchKey}|${f.market}|${f.side}|${f.line ?? ''}`),
    );
    return sharedResults.filter((f) => !ownKeys.has(`${f.matchKey}|${f.market}|${f.side}|${f.line ?? ''}`));
  }, [memoryScope, sharedResults, picks]);

  const guard = useMemo(
    () => analyzeLossGuard(picks, monitored, (id) => getCompetition(id)?.name ?? id.toUpperCase(), dedupedExtraFacts),
    [picks, monitored, dedupedExtraFacts],
  );
  const pooledExtrasCount = dedupedExtraFacts?.length ?? 0;
  const activeMonCount = useMemo(() => activeMonitoredMatchKeys(monitored).size, [monitored]);
  const s = computeStats(picks);
  const sharedOrigin = useMemo(() => summarizeSharedOrigin(sharedResults), [sharedResults]);
  const r = s.roi;
  const kinds: [string, Rate][] = [['Pre-match', s.byKind.prematch], ['Live', s.byKind.live]];
  const streakLabel = s.streak.type ? `${s.streak.type}${s.streak.count}` : '-';
  return (
    <div className="stack">
      <div className="card stack" style={{ gap: 10 }}>
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div className="stack" style={{ gap: 2 }}>
            <span className="eyebrow" style={{ color: 'var(--muted)' }}>Protection &amp; Learning</span>
            <span className="label">
              {guard.totalLegs}/100 matches studied
              {memoryScope === 'everyone' && pooledExtrasCount > 0 ? ` (${pooledExtrasCount} shared)` : ''}
              {' '}· Auto-protection runs quietly in the background.
            </span>
          </div>
          {(() => {
            const leakCount = guard.warnings.filter((w) => w.actionable).length;
            return leakCount > 0 ? (
              <span className="badge warn" style={{ fontSize: 11, padding: '2px 8px' }}>
                {leakCount} {leakCount === 1 ? 'pattern' : 'patterns'}
              </span>
            ) : null;
          })()}
        </div>

        {analystQueueStatus.running && (
          <div className="label" style={{ color: 'var(--accent)', fontWeight: 600 }}>
            Checking {analystQueueStatus.currentMatch} in the background
            {analystQueueStatus.remaining > 0 ? ` (${analystQueueStatus.remaining} left)` : ''}…
          </div>
        )}
        {!analystQueueStatus.running && auditableCandidates.length > 0 && unauditedLosses.length === 0 && unauditedWins.length === 0 && (
          <div className="label" style={{ color: 'var(--ok)', fontWeight: 600 }}>
            All {auditableCandidates.length} settled matches are reviewed &amp; saved.
          </div>
        )}

        {guard.warnings.length === 0 ? (
          <div className="label" style={{ color: 'var(--muted)' }}>No repeating leaks detected yet. As tickets and picks settle, weak markets, leagues, and same-match double exposure show up here.</div>
        ) : (
          <div className="stack" style={{ gap: 8 }}>
            {guard.warnings.map((w) => {
              const isBlocked = guardPrefs.blockedKeys.includes(w.key) || (guardPrefs.autoSkipStrong && w.severity === 'strong' && !guardPrefs.mutedKeys.includes(w.key));
              const isMuted = guardPrefs.mutedKeys.includes(w.key);
              return (
                <div key={w.key} className="stack" style={{ gap: 4, padding: '8px 10px', borderRadius: 10, border: '1px solid var(--border)', background: 'var(--surface-2)' }}>
                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <div className="row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                      <span
                        className={w.severity === 'strong' ? 'badge bad' : w.severity === 'early' ? 'badge warn' : 'badge'}
                        style={{ fontSize: 10, padding: '1px 7px' }}
                      >
                        {w.severity === 'strong' ? 'Strong pattern' : w.severity === 'early' ? 'Early signal' : 'Exposure note'}
                      </span>
                      <span style={{ fontWeight: 700, fontSize: 14 }}>{w.title}</span>
                    </div>
                    {w.actionable && (
                      <div className="row" style={{ gap: 6 }}>
                        <button
                          type="button"
                          className={isBlocked ? 'btn sm' : 'btn secondary sm'}
                          style={{ minHeight: 26, padding: '0 9px', fontSize: 11 }}
                          onClick={() => toggleBlocked(w.key)}
                        >
                          {guardPrefs.blockedKeys.includes(w.key) ? 'Avoiding ✓' : isBlocked ? 'Auto-avoiding' : 'Avoid in Slips'}
                        </button>
                        {w.severity === 'strong' && (
                          <button
                            type="button"
                            className="btn ghost sm"
                            style={{ minHeight: 26, padding: '0 8px', fontSize: 11 }}
                            onClick={() => toggleMuted(w.key)}
                          >
                            {isMuted ? 'Unmute' : 'Ignore'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="label">{w.detail}</div>
                </div>
              );
            })}
          </div>
        )}

        {lessonPatterns.length > 0 && (
          <div className="stack" style={{ gap: 6, padding: '8px 10px', borderRadius: 10, border: '1px solid var(--border)', background: 'var(--surface-2)' }}>
            <span className="eyebrow" style={{ color: 'var(--muted)' }}>Recurring patterns (3+ matches)</span>
            {lessonPatterns.map((p) => (
              <div key={p.key} className="stack" style={{ gap: 2 }}>
                <div className="row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span className={p.outcome === 'won' ? 'badge ok' : p.severity === 'strong' ? 'badge bad' : 'badge warn'} style={{ fontSize: 10, padding: '1px 7px' }}>
                    {p.severity === 'strong' ? 'Strong pattern' : 'Early pattern'}
                  </span>
                  <span style={{ fontWeight: 700, fontSize: 13 }}>{p.title}</span>
                </div>
                <div className="label">{p.detail}</div>
                {p.sampleMatches.length > 0 && (
                  <div className="label" style={{ color: 'var(--muted)' }}>e.g. {p.sampleMatches.join(', ')}</div>
                )}
              </div>
            ))}
          </div>
        )}

        <details className="acc" style={{ marginTop: 2 }}>
          <summary>
            <span>Manage protection &amp; match reviews</span>
            <span className="label" style={{ marginLeft: 'auto', marginRight: 8 }}>
              {lessons.length} saved · {unauditedLosses.length + unauditedWins.length} pending
            </span>
          </summary>
          <div className="acc-body stack" style={{ gap: 10 }}>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }} role="group" aria-label="Memory scope">
              <button
                type="button"
                className={memoryScope === 'everyone' ? 'btn sm' : 'btn ghost sm'}
                aria-pressed={memoryScope === 'everyone'}
                onClick={() => setMemoryScope('everyone')}
                style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
              >
                Everyone
              </button>
              <button
                type="button"
                className={memoryScope === 'you' ? 'btn sm' : 'btn ghost sm'}
                aria-pressed={memoryScope === 'you'}
                onClick={() => setMemoryScope('you')}
                style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
              >
                You
              </button>
              <button
                type="button"
                className={guardPrefs.skipMonitoredMatches ? 'btn secondary sm' : 'btn ghost sm'}
                aria-pressed={guardPrefs.skipMonitoredMatches}
                onClick={() => updatePrefs({ ...guardPrefs, skipMonitoredMatches: !guardPrefs.skipMonitoredMatches })}
                style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
              >
                {guardPrefs.skipMonitoredMatches ? 'Skip Monitor duplicates: on' : 'Skip Monitor duplicates: off'}
              </button>
              <button
                type="button"
                className={guardPrefs.autoSkipStrong ? 'btn secondary sm' : 'btn ghost sm'}
                aria-pressed={guardPrefs.autoSkipStrong}
                onClick={() => updatePrefs({ ...guardPrefs, autoSkipStrong: !guardPrefs.autoSkipStrong })}
                style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
              >
                {guardPrefs.autoSkipStrong ? 'Auto-avoid strong leaks: on' : 'Auto-avoid strong leaks: off'}
              </button>
            </div>

            {activeMonCount > 0 && (
              <div className="label" style={{ color: guardPrefs.skipMonitoredMatches ? 'var(--accent)' : 'var(--muted)' }}>
                {guardPrefs.skipMonitoredMatches
                  ? `Skipping ${activeMonCount} active ${activeMonCount === 1 ? 'match' : 'matches'} already in Monitor.`
                  : `${activeMonCount} active ${activeMonCount === 1 ? 'match' : 'matches'} in Monitor (duplicate protection is off).`}
              </div>
            )}

            <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }} role="tablist" aria-label="Audit outcome filter">
                <button
                  type="button"
                  role="tab"
                  aria-selected={auditTab === 'lost'}
                  className={auditTab === 'lost' ? 'btn sm' : 'btn ghost sm'}
                  onClick={() => setAuditTab('lost')}
                  style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
                >
                  Losses ({unauditedLosses.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={auditTab === 'won'}
                  className={auditTab === 'won' ? 'btn sm' : 'btn ghost sm'}
                  onClick={() => setAuditTab('won')}
                  style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
                >
                  Wins ({unauditedWins.length})
                </button>
              </div>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn ghost sm"
                  disabled={analystQueueStatus.running}
                  onClick={runAnalystSweep}
                  style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
                >
                  Recheck logs
                </button>
                {unaudited.length > 0 && (
                  <button
                    type="button"
                    className="btn secondary sm"
                    disabled={!!auditingId}
                    onClick={() => void auditBatch()}
                    style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
                  >
                    {auditingId ? 'Analyzing…' : `Analyze ${Math.min(3, unaudited.length)} ${auditTab === 'won' ? (Math.min(3, unaudited.length) === 1 ? 'win' : 'wins') : (Math.min(3, unaudited.length) === 1 ? 'loss' : 'losses')}`}
                  </button>
                )}
              </div>
            </div>

          {analystQueueStatus.lastError && <Notice tone="warn">{analystQueueStatus.lastError}</Notice>}
          {!analystQueueStatus.lastError && analystQueueStatus.lastNotice && (
            <div className="label" style={{ color: 'var(--muted)' }}>{analystQueueStatus.lastNotice}</div>
          )}

          {unaudited.length > 0 && (
            <div className="stack" style={{ gap: 6 }}>
              {unaudited.slice(0, 4).map((c) => (
                <div key={c.id} className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '6px 10px', borderRadius: 10, border: '1px solid var(--border)', background: 'var(--surface-2)' }}>
                  <div className="stack" style={{ gap: 1, minWidth: 0 }}>
                    <span style={{ fontWeight: 600, fontSize: 13, overflowWrap: 'anywhere' }}>{c.match}</span>
                    <span className="label" style={{ overflowWrap: 'anywhere' }}>
                      {c.outcome === 'won' ? 'Won' : 'Lost'}: {c.label} ({Math.round(c.probability * 100)}%)
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={!!auditingId}
                    onClick={() => void auditOne(c)}
                    style={{ minHeight: 26, padding: '0 8px', fontSize: 11, flex: 'none' }}
                  >
                    {auditingId === c.id ? 'Checking…' : c.outcome === 'won' ? 'Edge?' : 'Why?'}
                  </button>
                </div>
              ))}
            </div>
          )}

          {lessons.length === 0 && unaudited.length === 0 && (
            <div className="label" style={{ color: 'var(--muted)' }}>
              No {auditTab === 'won' ? 'winning' : 'lost'} legs to analyze yet. Once picks or ticket legs settle, tap Analyze here to pull match-report insights and share reusable lessons.
            </div>
          )}

          {lessons.length > 0 && (
            <div className="stack" style={{ gap: 8 }}>
              {lessons.map((l) => {
                const isWin = l.outcome === 'won';
                const badgeClass = isWin
                  ? (l.causeType === 'lucky_variance' ? 'badge' : 'badge ok')
                  : (l.causeType === 'variance' ? 'badge' : 'badge warn');
                return (
                  <div key={l.id} className="stack" style={{ gap: 4, padding: '8px 10px', borderRadius: 10, border: '1px solid var(--border)', background: 'var(--surface-2)', opacity: l.active ? 1 : 0.65 }}>
                    <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <div className="row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        <span className={isWin ? 'badge ok' : 'badge bad'} style={{ fontSize: 10, padding: '1px 7px' }}>
                          {isWin ? 'WIN' : 'LOSS'}
                        </span>
                        <span className={badgeClass} style={{ fontSize: 10, padding: '1px 7px' }}>
                          {CAUSE_LABELS[l.causeType] ?? l.causeType}
                        </span>
                        {l.shared && (
                          <span className="badge" style={{ fontSize: 10, padding: '1px 7px' }}>Shared</span>
                        )}
                        <span style={{ fontWeight: 700, fontSize: 13 }}>{l.match}</span>
                      </div>
                      <div className="row" style={{ gap: 6 }}>
                        <button
                          type="button"
                          className={l.active ? 'btn secondary sm' : 'btn ghost sm'}
                          style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
                          onClick={() => toggleLessonActive(l.id)}
                        >
                          {l.active ? 'Using ✓' : 'Paused'}
                        </button>
                        <button
                          type="button"
                          className="btn ghost sm"
                          style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
                          onClick={() => removeLesson(l.id)}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                    <div className="label" style={{ color: 'var(--text)' }}>{l.summary}</div>
                    {l.hiddenFactors.length > 0 && (
                      <div className="label">Key factors: {l.hiddenFactors.join(' · ')}</div>
                    )}
                    <div className="label" style={{ color: isWin ? 'var(--ok)' : 'var(--accent)', fontWeight: 600 }}>Lesson: {l.lesson}</div>
                    {l.sources.length > 0 && (
                      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                        {l.sources.filter((u) => /^https?:\/\//i.test(u)).map((u, i) => {
                          let host = 'Source';
                          try { host = new URL(u).hostname.replace(/^www\./i, ''); } catch { host = 'Source'; }
                          return (
                            <a key={`${l.id}-s-${i}`} href={u} target="_blank" rel="noopener noreferrer" className="label" style={{ textDecoration: 'underline' }}>
                              {host}
                            </a>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          </div>
        </details>
      </div>

      {s.settled === 0 ? (
        <EmptyState title="No settled picks yet" body="P&L, CLV, and reliability stats appear here once picks settle from Monitor or Log." />
      ) : (
        <>
          {s.early && <Notice tone="warn">Only {s.settled} settled picks so far. Aim for 100+ picks to judge real edge.</Notice>}

      <div className="card stack">
        <div className="eyebrow" style={{ color: 'var(--muted)' }}>Profit &amp; Loss (P&amp;L)</div>
        {r.n > 0 ? (
          <>
            <div style={GRID2}>
              <Stat label="Net P&L" value={signed(r.units, 2, 'u')} tone={tone(r.units)} sub={`Staked ${r.totalStaked.toFixed(2)}u`} />
              <Stat label="ROI" value={signed(r.pct * 100, 1, '%')} tone={tone(r.pct)} sub={`${r.n} priced picks`} />
              <Stat label="Avg odds taken" value={r.avgOdds.toFixed(2)} sub={`Break-even ${opt(r.breakEven)}`} />
              <Stat label="Avg edge vs fair" value={r.avgEdgePct !== null ? signed(r.avgEdgePct * 100, 1, '%') : '-'} tone={r.avgEdgePct !== null ? tone(r.avgEdgePct) : undefined} sub={`Fair avg ${r.avgFairOdds.toFixed(2)}`} />
            </div>
            <PnlCurve points={r.curve} />
            <div className="label">Max drawdown: <span className="num">{r.maxDrawdown.toFixed(2)}u</span> · Default stake is 1.00u when not entered.</div>
          </>
        ) : (
          <EmptyState title="No odds recorded yet" body="Add the odds you took on open or settled picks to track Net P&L and ROI." />
        )}
      </div>

      <div className="card stack">
        <div className="eyebrow" style={{ color: 'var(--muted)' }}>Closing Line Value (CLV)</div>
        {s.clv.n > 0 ? (
          <>
            <div style={GRID2}>
              <Stat
                label="Avg CLV"
                value={s.clv.avgPct !== null ? signed(s.clv.avgPct * 100, 1, '%') : '-'}
                tone={s.clv.avgPct !== null ? tone(s.clv.avgPct) : undefined}
                sub={`${s.clv.n} tracked ${s.clv.n === 1 ? 'pick' : 'picks'}`}
              />
              <Stat
                label="Beat close"
                value={s.clv.beatRate !== null ? pct(s.clv.beatRate) : '-'}
                sub={s.clv.avgClosingOdds !== null ? `Avg close ${s.clv.avgClosingOdds.toFixed(2)}` : undefined}
              />
            </div>
            <div className="label">
              {s.clv.ready
                ? '30+ tracked picks — CLV is now a strong signal of true edge.'
                : `${s.clv.n}/30 picks tracked. Aim for 30–50 picks with closing odds to read edge early.`}
            </div>
          </>
        ) : (
          <div className="label">Add optional Closing odds on Open or History picks (right before kickoff) to measure whether you beat the market in 30–50 picks.</div>
        )}
      </div>

      <div className="card" style={GRID2}>
        <Stat label="Record" value={`${s.won}-${s.lost}${s.voided ? `-${s.voided}` : ''}`} sub={`${s.settled} settled`} />
        <Stat label="Hit rate" value={pct(s.won / s.settled)} sub={`Last 20: ${pct(s.last20.rate)} (${s.last20.n})`} />
        <Stat label="Streak" value={streakLabel} tone={s.streak.type === 'W' ? 'ok' : s.streak.type === 'L' ? 'bad' : undefined} />
        <Stat label="Brier score" value={b3(s.brier)} sub={`Stats only ${b3(s.brierBase)} · lower is better`} />
      </div>

      <Accordion title="P&L by market" defaultOpen>
        <PnlTable rows={s.pnlByMarket} name={(k) => MARKET[k] ?? k} />
      </Accordion>

      <Accordion title="P&L by league">
        <PnlTable rows={s.pnlByLeague} name={(k) => getCompetition(k)?.name ?? (k === 'unknown' ? 'Unassigned' : k)} />
      </Accordion>

      <Accordion title="Reliability: predicted vs actual">
        <div style={{ overflowX: 'auto' }}>
          <table className="table">
            <thead><tr><th>Bucket</th><th>n</th><th>Predicted</th><th>Actual</th></tr></thead>
            <tbody>
              {s.buckets.map((b) => (
                <tr key={b.label} style={b.n < 10 ? { color: 'var(--muted)' } : undefined}>
                  <td>{b.label}</td><td className="num">{b.n}</td>
                  <td className="num">{b.n ? pct(b.predicted) : '-'}</td><td className="num">{b.n ? pct(b.actual) : '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="label" style={{ marginTop: 8 }}>Predicted and actual should stay close. Small buckets are noisy.</div>
      </Accordion>

      <Accordion title="By data tier"><Rates rows={s.hitRateByTier} name={(k) => 'Tier ' + k} /></Accordion>
      <Accordion title="With and without extra info"><Rates rows={{ 'With extra info': s.gapFill.with, 'Without extra info': s.gapFill.without }} /></Accordion>
      <Accordion title="Pre-match vs live">
        <div className="stack" style={{ gap: 10 }}>
          <div style={{ overflowX: 'auto' }}>
            <table className="table">
              <thead><tr><th>Your picks</th><th>Settled</th><th>Hit rate</th></tr></thead>
              <tbody>
                {kinds.map(([k, v]) => (
                  <tr key={k}><td>{k}</td><td className="num">{v.n}</td><td className="num">{v.n ? pct(v.rate) : '-'}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          {sharedResults.length > 0 && (
            <div style={{ overflowX: 'auto' }}>
              <table className="table">
                <thead><tr><th>Shared results</th><th>W-L</th><th>Hit</th><th>Pred</th><th>Brier</th></tr></thead>
                <tbody>
                  {([
                    ['Pre-match', sharedOrigin.prematch],
                    ['Live', sharedOrigin.live],
                    ['Untagged (older)', sharedOrigin.untagged],
                  ] as const).map(([label, st]) => (
                    <tr key={label} style={st.n === 0 ? { color: 'var(--muted)' } : undefined}>
                      <td>{label}</td>
                      <td className="num">{st.n ? `${st.won}-${st.lost}` : '-'}</td>
                      <td className="num">{st.n ? pct(st.rate) : '-'}</td>
                      <td className="num">{opt(st.avgPredicted)}</td>
                      <td className="num">{b3(st.brier)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Accordion>
        </>
      )}
    </div>
  );
}
