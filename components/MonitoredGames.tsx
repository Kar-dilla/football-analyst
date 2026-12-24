'use client';

import { useCallback, useEffect, useState } from 'react';
import { useApp } from '@/components/AppProvider';
import { apiFetch } from '@/lib/apiFetch';
import { monitoredToResultLeg } from '@/lib/monitor';
import type { MonitoredGame } from '@/lib/monitor';
import { resultKey } from '@/lib/settleLeg';
import type { LegOutcome } from '@/lib/settleLeg';
import { IconClose } from '@/components/icons';
import { EmptyState, Notice } from '@/components/ui';

type FilterTab = 'all' | 'pending' | 'live' | 'finished';

const ROW = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: 12,
  padding: '12px 4px',
  borderBottom: '1px solid var(--border)',
} as const;

function phaseOf(out: LegOutcome | undefined, kickoff: string): 'pending' | 'live' | 'finished' {
  if (!out) {
    const ms = Date.parse(kickoff);
    return Number.isFinite(ms) && ms <= Date.now() ? 'live' : 'pending';
  }
  if (out.status === 'live') return 'live';
  if (out.status === 'won' || out.status === 'lost' || out.status === 'void' || out.status === 'unknown') return 'finished';
  return 'pending';
}

function kickoffText(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return '';
  const hm = String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
  return t.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }) + ' · ' + hm;
}

export default function MonitoredGames() {
  const { monitored, removeMonitored } = useApp();
  const [results, setResults] = useState<Record<string, LegOutcome>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [filter, setFilter] = useState<FilterTab>('all');
  const [checkedAt, setCheckedAt] = useState<number>(0);

  const refresh = useCallback(async (items: MonitoredGame[] = monitored, silent = false) => {
    if (items.length === 0) return;
    setBusy(true);
    if (!silent) setErr('');
    try {
      const res = await apiFetch('/api/results', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ legs: items.map(monitoredToResultLeg) }),
      });
      if (!res.ok) {
        if (!silent) setErr('Could not refresh scores right now.');
        return;
      }
      const j = (await res.json()) as { results?: Record<string, LegOutcome> };
      setResults((prev) => ({ ...prev, ...(j.results ?? {}) }));
      setCheckedAt(Date.now());
    } catch {
      if (!silent) setErr('Could not reach the score feed.');
    } finally {
      setBusy(false);
    }
  }, [monitored]);

  // Initial fetch whenever monitored games list changes size
  useEffect(() => {
    if (monitored.length === 0) return;
    void refresh(monitored, true);
  }, [monitored.length, refresh]);

  // Auto-refresh every 45 seconds while any game is live or past kickoff and not yet finished
  useEffect(() => {
    if (monitored.length === 0) return;
    const anyActive = monitored.some((g) => {
      const out = results[resultKey(monitoredToResultLeg(g))];
      return phaseOf(out, g.kickoff) === 'live';
    });
    if (!anyActive) return;
    const id = setInterval(() => {
      void refresh(monitored, true);
    }, 45000);
    return () => clearInterval(id);
  }, [monitored, results, refresh]);

  if (monitored.length === 0) {
    return (
      <EmptyState
        title="No monitored games yet"
        body="Tap Add and monitor on any pick in Daily slips or Best picks to track Not started, Live, Finished, and Won / Lost right here."
      />
    );
  }

  let nPending = 0;
  let nLive = 0;
  let nFinished = 0;
  let nWon = 0;
  let nLost = 0;

  const enriched = monitored.map((g) => {
    const out = results[resultKey(monitoredToResultLeg(g))];
    const phase = phaseOf(out, g.kickoff);
    if (phase === 'pending') nPending++;
    else if (phase === 'live') nLive++;
    else nFinished++;
    if (out?.status === 'won') nWon++;
    if (out?.status === 'lost') nLost++;
    return { g, out, phase };
  });

  const shown = enriched.filter(({ phase }) => filter === 'all' || phase === filter);

  return (
    <div className="card stack">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="stack" style={{ gap: 2 }}>
          <span className="h2">Monitored games</span>
          <span className="label">
            {monitored.length} watched
            {nFinished > 0 && (nWon > 0 || nLost > 0) ? ` · ${nWon}W / ${nLost}L` : ''}
            {checkedAt ? ` · Updated ${new Date(checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}
          </span>
        </div>
        <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void refresh()}>
          {busy ? 'Checking…' : 'Refresh scores'}
        </button>
      </div>

      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        {([
          ['all', `All (${monitored.length})`],
          ['live', `Live (${nLive})`],
          ['pending', `Not started (${nPending})`],
          ['finished', `Finished (${nFinished})`],
        ] as const).map(([id, text]) => (
          <button
            key={id}
            type="button"
            className={filter === id ? 'btn sm' : 'btn ghost sm'}
            aria-pressed={filter === id}
            onClick={() => setFilter(id)}
            style={{ minHeight: 32, padding: '0 10px', fontSize: 12 }}
          >
            {text}
          </button>
        ))}
      </div>

      {err && <Notice tone="warn">{err}</Notice>}

      {shown.length === 0 ? (
        <div className="muted" style={{ padding: '12px 0' }}>No games in this view yet.</div>
      ) : (
        <div>
          {shown.map(({ g, out, phase }) => {
            const stateBadge =
              phase === 'finished' ? (
                <span className="badge" style={{ fontSize: 10, padding: '2px 7px' }}>Finished</span>
              ) : phase === 'live' ? (
                <span className="badge accent" style={{ fontSize: 10, padding: '2px 7px' }}>
                  {out?.badge ?? 'Live'}
                </span>
              ) : (
                <span className="badge" style={{ fontSize: 10, padding: '2px 7px', color: 'var(--muted)' }}>
                  Not started
                </span>
              );

            const verdictBadge =
              phase === 'finished' && out ? (
                out.status === 'won' ? (
                  <span className="badge ok" style={{ fontSize: 10, padding: '2px 7px' }}>Won</span>
                ) : out.status === 'lost' ? (
                  <span className="badge bad" style={{ fontSize: 10, padding: '2px 7px' }}>Lost</span>
                ) : out.status === 'void' ? (
                  <span className="badge" style={{ fontSize: 10, padding: '2px 7px' }}>Void</span>
                ) : (
                  <span className="badge" style={{ fontSize: 10, padding: '2px 7px' }}>{out.badge}</span>
                )
              ) : null;

            return (
              <div key={g.id} style={ROW}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 3 }}>
                    <span className="label">{g.match}</span>
                    {stateBadge}
                    {verdictBadge}
                  </div>
                  <div style={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{g.label}</div>
                  <div className="label" style={{ marginTop: 2 }}>
                    {Math.round(g.probability * 100)}%
                    {typeof g.bookOdds === 'number'
                      ? ` · Book ${g.bookOdds.toFixed(2)}`
                      : typeof g.fairOdds === 'number'
                        ? ` · Fair ${g.fairOdds.toFixed(2)}`
                        : ''}
                    {g.competitionName ? ` · ${g.competitionName}` : ''}
                    {g.kickoff ? ` · ${kickoffText(g.kickoff)}` : ''}
                  </div>
                  {phase === 'finished' && out?.detail && (
                    <div
                      className="label"
                      style={{
                        marginTop: 2,
                        fontWeight: 600,
                        color: out.status === 'won' ? 'var(--ok)' : out.status === 'lost' ? 'var(--bad)' : 'var(--muted)',
                      }}
                    >
                      {out.detail}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="btn ghost sm"
                  aria-label={`Remove ${g.match} from monitor`}
                  title="Stop monitoring"
                  onClick={() => removeMonitored(g.id)}
                  style={{ flex: 'none', minWidth: 32, minHeight: 32, padding: '0 6px' }}
                >
                  <IconClose size={16} />
                </button>
              </div>
            );
          })}
        </div>
      )}
      <div className="label">Scores update automatically while games are live (free ESPN feed). Finished games show Won, Lost, or Void beside each pick.</div>
    </div>
  );
}
