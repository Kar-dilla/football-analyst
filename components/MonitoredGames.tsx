'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '@/components/AppProvider';
import { apiFetch } from '@/lib/apiFetch';
import { monitoredLiveHref, monitoredLogIdOf, monitoredToResultLeg, pickFromMonitored, pickFromMonitoredTicket, ticketLogIdOf } from '@/lib/monitor';
import type { MonitoredGame } from '@/lib/monitor';
import { formatTicketLegEvidence, matchKeyOf } from '@/lib/lossGuard';
import { resultKey } from '@/lib/settleLeg';
import type { LegOutcome } from '@/lib/settleLeg';
import { IconClose } from '@/components/icons';
import { EmptyState, Notice } from '@/components/ui';

type FilterTab = 'all' | 'pending' | 'live' | 'finished';
type Phase = 'pending' | 'live' | 'finished';
type TicketVerdict = 'won' | 'lost' | 'void' | 'partial' | null;

const ROW = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: 12,
  padding: '10px 4px',
  borderBottom: '1px solid var(--border)',
} as const;

function phaseOf(out: LegOutcome | undefined, kickoff: string): Phase {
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

interface EnrichedItem {
  g: MonitoredGame;
  out: LegOutcome | undefined;
  phase: Phase;
}

interface TicketGroup {
  ticketId: string;
  title: string;
  odds?: number;
  prob?: number;
  addedAt: number;
  items: EnrichedItem[];
  phase: Phase;
  verdict: TicketVerdict;
  wonCount: number;
  lostCount: number;
  voidCount: number;
  liveCount: number;
  pendingCount: number;
}

function summarizeTicket(ticketId: string, items: EnrichedItem[]): TicketGroup {
  const first = items[0].g;
  let wonCount = 0;
  let lostCount = 0;
  let voidCount = 0;
  let liveCount = 0;
  let pendingCount = 0;
  let finishedCount = 0;
  for (const it of items) {
    if (it.phase === 'live') liveCount++;
    else if (it.phase === 'pending') pendingCount++;
    else finishedCount++;
    if (it.out?.status === 'won') wonCount++;
    else if (it.out?.status === 'lost') lostCount++;
    else if (it.out?.status === 'void') voidCount++;
  }
  const total = items.length;
  let phase: Phase = 'pending';
  let verdict: TicketVerdict = null;

  if (lostCount > 0) {
    // An accumulator ticket is dead as soon as any single leg loses
    phase = 'finished';
    verdict = 'lost';
  } else if (finishedCount === total) {
    phase = 'finished';
    if (wonCount > 0) verdict = 'won';
    else if (voidCount === total) verdict = 'void';
  } else if (liveCount > 0) {
    phase = 'live';
    if (wonCount > 0) verdict = 'partial';
  } else if (wonCount > 0) {
    phase = 'pending';
    verdict = 'partial';
  } else {
    phase = 'pending';
  }

  return {
    ticketId,
    title: first.ticketTitle || 'Ticket',
    odds: first.ticketOdds,
    prob: first.ticketProb,
    addedAt: Math.max(...items.map((x) => x.g.addedAt)),
    items,
    phase,
    verdict,
    wonCount,
    lostCount,
    voidCount,
    liveCount,
    pendingCount,
  };
}

export default function MonitoredGames() {
  const { monitored, removeMonitored, removeMonitoredBatch, picks, picksReady, addPickRecord, publishOutcomeToShared, notify } = useApp();
  const [results, setResults] = useState<Record<string, LegOutcome>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [filter, setFilter] = useState<FilterTab>('all');
  const [checkedAt, setCheckedAt] = useState<number>(0);
  const autoLoggedRef = useRef<Set<string>>(new Set());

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

  useEffect(() => {
    if (monitored.length === 0) return;
    void refresh(monitored, true);
  }, [monitored.length, refresh]);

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

  const { tickets, singles } = useMemo(() => {
    const ticketMap = new Map<string, EnrichedItem[]>();
    const singleItems: EnrichedItem[] = [];
    for (const g of monitored) {
      const out = results[resultKey(monitoredToResultLeg(g))];
      const item: EnrichedItem = { g, out, phase: phaseOf(out, g.kickoff) };
      if (g.ticketId) {
        const arr = ticketMap.get(g.ticketId) ?? [];
        arr.push(item);
        ticketMap.set(g.ticketId, arr);
      } else {
        singleItems.push(item);
      }
    }
    const groupedTickets: TicketGroup[] = Array.from(ticketMap.entries())
      .map(([tid, items]) => summarizeTicket(tid, items))
      .sort((a, b) => b.addedAt - a.addedAt);
    return { tickets: groupedTickets, singles: singleItems };
  }, [monitored, results]);

  // Auto-log settled tickets and single picks to the Log tab (History + Stats) once picks have finished loading.
  useEffect(() => {
    if (!picksReady || monitored.length === 0) return;
    const existingIds = new Set(picks.map((p) => p.id));
    let newlyLogged = 0;

    for (const t of tickets) {
      if (t.phase !== 'finished' || (t.verdict !== 'won' && t.verdict !== 'lost' && t.verdict !== 'void')) continue;
      const logId = ticketLogIdOf(t.ticketId);
      if (existingIds.has(logId) || autoLoggedRef.current.has(logId)) continue;
      const legEvidence = t.items
        .filter((x) => x.out && (x.out.status === 'won' || x.out.status === 'lost' || x.out.status === 'void'))
        .map((x) => formatTicketLegEvidence(x.g, x.out!.status as 'won' | 'lost' | 'void'));
      const rec = pickFromMonitoredTicket(t.ticketId, t.title, t.items.map((x) => x.g), t.verdict, t.odds, t.prob, legEvidence);
      if (!rec) continue;
      autoLoggedRef.current.add(logId);
      existingIds.add(logId);
      addPickRecord(rec);
      for (const x of t.items) {
        if (!x.out || (x.out.status !== 'won' && x.out.status !== 'lost')) continue;
        if (!x.g.market || !x.g.side || !x.g.home || !x.g.away) continue;
        void publishOutcomeToShared({
          outcome: x.out.status,
          competitionId: x.g.competitionId || 'unknown',
          market: x.g.market,
          side: x.g.side,
          ...(typeof x.g.line === 'number' && Number.isFinite(x.g.line) ? { line: x.g.line } : {}),
          probability: x.g.probability,
          matchKey: matchKeyOf(x.g.home, x.g.away),
          matchLabel: `${x.g.home} vs ${x.g.away}`,
          label: x.g.label,
          origin: x.g.isLive ? 'live' : 'prematch',
          settledAt: rec.settledAt ?? new Date().toISOString(),
        });
      }
      newlyLogged++;
    }

    for (const s of singles) {
      if (s.phase !== 'finished' || !s.out) continue;
      if (s.out.status !== 'won' && s.out.status !== 'lost' && s.out.status !== 'void') continue;
      const logId = monitoredLogIdOf(s.g);
      if (existingIds.has(logId) || autoLoggedRef.current.has(logId)) continue;
      const rec = pickFromMonitored(s.g, s.out.status);
      if (!rec) continue;
      autoLoggedRef.current.add(logId);
      existingIds.add(logId);
      addPickRecord(rec);
      if ((s.out.status === 'won' || s.out.status === 'lost') && s.g.market && s.g.side && s.g.home && s.g.away) {
        void publishOutcomeToShared({
          outcome: s.out.status,
          competitionId: s.g.competitionId || 'unknown',
          market: s.g.market,
          side: s.g.side,
          ...(typeof s.g.line === 'number' && Number.isFinite(s.g.line) ? { line: s.g.line } : {}),
          probability: s.g.probability,
          matchKey: matchKeyOf(s.g.home, s.g.away),
          matchLabel: `${s.g.home} vs ${s.g.away}`,
          label: s.g.label,
          origin: s.g.isLive ? 'live' : 'prematch',
          settledAt: rec.settledAt ?? new Date().toISOString(),
        });
      }
      newlyLogged++;
    }

    if (newlyLogged > 0) {
      notify(`Auto-logged ${newlyLogged} settled ${newlyLogged === 1 ? 'result' : 'results'} to Log`);
    }
  }, [picksReady, monitored.length, tickets, singles, picks, addPickRecord, publishOutcomeToShared, notify]);

  if (monitored.length === 0) {
    return (
      <EmptyState
        title="No monitored tickets or picks yet"
        body="Tap Add and monitor ticket on any slip in Daily slips or Live slips (or Add and monitor on a single pick) to track Not started, Live, Finished, and auto-log results to the Log tab."
      />
    );
  }

  const allEntries: Array<{ kind: 'ticket'; phase: Phase; won: boolean; lost: boolean } | { kind: 'single'; phase: Phase; won: boolean; lost: boolean }> = [
    ...tickets.map((t) => ({ kind: 'ticket' as const, phase: t.phase, won: t.verdict === 'won', lost: t.verdict === 'lost' })),
    ...singles.map((s) => ({ kind: 'single' as const, phase: s.phase, won: s.out?.status === 'won', lost: s.out?.status === 'lost' })),
  ];

  const totalUnits = allEntries.length;
  const nLive = allEntries.filter((x) => x.phase === 'live').length;
  const nPending = allEntries.filter((x) => x.phase === 'pending').length;
  const nFinished = allEntries.filter((x) => x.phase === 'finished').length;
  const nWon = allEntries.filter((x) => x.won).length;
  const nLost = allEntries.filter((x) => x.lost).length;

  const shownTickets = tickets.filter((t) => filter === 'all' || t.phase === filter);
  const shownSingles = singles.filter((s) => filter === 'all' || s.phase === filter);

  const clearFinished = () => {
    const ids: string[] = [];
    for (const t of tickets) {
      if (t.phase === 'finished') ids.push(...t.items.map((x) => x.g.id));
    }
    for (const s of singles) {
      if (s.phase === 'finished') ids.push(s.g.id);
    }
    if (ids.length === 0) return;
    removeMonitoredBatch(ids);
    notify(`Cleared finished items (${nFinished})`);
  };

  const logSettled = (g: MonitoredGame, status: 'won' | 'lost' | 'void') => {
    const rec = pickFromMonitored(g, status);
    if (!rec) { notify('This market cannot be logged to Stats yet.'); return; }
    if (picks.some((p) => p.id === rec.id)) { notify('Already logged to Stats.'); return; }
    addPickRecord(rec);
    notify(`Logged as ${status.toUpperCase()} — see Log > Stats`);
  };

  const logSettledTicket = (t: TicketGroup) => {
    if (t.verdict !== 'won' && t.verdict !== 'lost' && t.verdict !== 'void') return;
    const legEvidence = t.items
      .filter((x) => x.out && (x.out.status === 'won' || x.out.status === 'lost' || x.out.status === 'void'))
      .map((x) => formatTicketLegEvidence(x.g, x.out!.status as 'won' | 'lost' | 'void'));
    const rec = pickFromMonitoredTicket(t.ticketId, t.title, t.items.map((x) => x.g), t.verdict, t.odds, t.prob, legEvidence);
    if (!rec) { notify('Could not log this ticket.'); return; }
    if (picks.some((p) => p.id === rec.id)) { notify('Ticket already logged to Stats.'); return; }
    addPickRecord(rec);
    notify(`Ticket logged as ${t.verdict.toUpperCase()} — see Log > Stats`);
  };

  const renderPhaseBadge = (phase: Phase, liveLabel?: string) =>
    phase === 'finished' ? (
      <span className="badge" style={{ fontSize: 10, padding: '2px 7px' }}>Finished</span>
    ) : phase === 'live' ? (
      <span className="badge accent" style={{ fontSize: 10, padding: '2px 7px' }}>{liveLabel ?? 'Live'}</span>
    ) : (
      <span className="badge" style={{ fontSize: 10, padding: '2px 7px', color: 'var(--muted)' }}>Not started</span>
    );

  const renderLegVerdict = (out: LegOutcome | undefined, phase: Phase) => {
    if (phase !== 'finished' || !out) return null;
    if (out.status === 'won') return <span className="badge ok" style={{ fontSize: 10, padding: '2px 7px' }}>Won</span>;
    if (out.status === 'lost') return <span className="badge bad" style={{ fontSize: 10, padding: '2px 7px' }}>Lost</span>;
    if (out.status === 'void') return <span className="badge" style={{ fontSize: 10, padding: '2px 7px' }}>Void</span>;
    return <span className="badge" style={{ fontSize: 10, padding: '2px 7px' }}>{out.badge}</span>;
  };

  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="card stack">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div className="stack" style={{ gap: 2 }}>
            <span className="h2">Monitor</span>
            <span className="label">
              {tickets.length > 0 ? `${tickets.length} ${tickets.length === 1 ? 'ticket' : 'tickets'}` : ''}
              {tickets.length > 0 && singles.length > 0 ? ' · ' : ''}
              {singles.length > 0 ? `${singles.length} ${singles.length === 1 ? 'single' : 'singles'}` : ''}
              {nFinished > 0 && (nWon > 0 || nLost > 0) ? ` · ${nWon}W / ${nLost}L` : ''}
              {checkedAt ? ` · Updated ${new Date(checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}
            </span>
          </div>
          <div className="row" style={{ gap: 6 }}>
            {nFinished > 0 && (
              <button type="button" className="btn ghost sm" onClick={clearFinished}>
                Clear finished
              </button>
            )}
            <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void refresh()}>
              {busy ? 'Checking…' : 'Refresh scores'}
            </button>
          </div>
        </div>

        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          {([
            ['all', `All (${totalUnits})`],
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
        <div className="label">Settled wins and losses are automatically saved to the Log tab (History &amp; Stats) and stay here under Finished until you tap Clear finished.</div>
      </div>

      {shownTickets.length === 0 && shownSingles.length === 0 && (
        <div className="card flat muted" style={{ padding: 16 }}>No tickets or singles in this view yet.</div>
      )}

      {shownTickets.map((t) => (
        <div key={t.ticketId} className="card flat stack" style={{ gap: 8 }}>
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
            <div className="stack" style={{ gap: 3, minWidth: 0 }}>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <span className="h2">{t.title}</span>
                {renderPhaseBadge(t.phase, t.liveCount > 0 ? `Live (${t.liveCount})` : 'Live')}
                {t.verdict === 'won' && <span className="badge ok" style={{ fontSize: 10, padding: '2px 7px' }}>Ticket Won</span>}
                {t.verdict === 'lost' && <span className="badge bad" style={{ fontSize: 10, padding: '2px 7px' }}>Ticket Lost</span>}
                {t.verdict === 'void' && <span className="badge" style={{ fontSize: 10, padding: '2px 7px' }}>Ticket Void</span>}
                {t.verdict === 'partial' && (
                  <span className="badge accent" style={{ fontSize: 10, padding: '2px 7px' }}>
                    {t.wonCount}/{t.items.length} won
                  </span>
                )}
              </div>
              <span className="label">
                {t.items.length} {t.items.length === 1 ? 'leg' : 'legs'}
                {typeof t.odds === 'number' ? ` · Odds ${t.odds.toFixed(2)}` : ''}
                {typeof t.prob === 'number' ? ` · Win ${Math.round(t.prob * 100)}%` : ''}
                {t.lostCount > 0 ? ` · ${t.lostCount} lost` : ''}
                {t.wonCount > 0 && t.verdict !== 'won' ? ` · ${t.wonCount} won` : ''}
              </span>
              {t.phase === 'finished' && (t.verdict === 'won' || t.verdict === 'lost' || t.verdict === 'void') && (
                <div className="row" style={{ gap: 6, marginTop: 4, alignItems: 'center' }}>
                  {picks.some((p) => p.id === ticketLogIdOf(t.ticketId)) ? (
                    <>
                      <span className="badge ok" style={{ fontSize: 10, padding: '2px 7px' }}>In Log</span>
                      <Link href="/log?tab=history" className="label" style={{ textDecoration: 'underline', fontWeight: 600 }}>
                        View in Log →
                      </Link>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn secondary sm"
                      style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
                      onClick={() => logSettledTicket(t)}
                    >
                      Log ticket
                    </button>
                  )}
                </div>
              )}
            </div>
            <button
              type="button"
              className="btn ghost sm"
              aria-label={`Remove ticket ${t.title}`}
              title="Remove full ticket"
              onClick={() => {
                removeMonitoredBatch(t.items.map((x) => x.g.id));
                notify(`Removed ticket: ${t.title}`);
              }}
              style={{ flex: 'none', minWidth: 32, minHeight: 32, padding: '0 6px' }}
            >
              <IconClose size={16} />
            </button>
          </div>

          <div>
            {t.items.map(({ g, out, phase }) => (
              <div key={g.id} style={ROW}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 2 }}>
                    <span className="label">{g.match}</span>
                    {renderPhaseBadge(phase, out?.badge)}
                    {renderLegVerdict(out, phase)}
                  </div>
                  <div style={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{g.label}</div>
                  <div className="label" style={{ marginTop: 2 }}>
                    {Math.round(g.probability * 100)}%
                    {typeof g.bookOdds === 'number'
                      ? ` · Book ${g.bookOdds.toFixed(2)}`
                      : typeof g.fairOdds === 'number'
                        ? ` · Fair ${g.fairOdds.toFixed(2)}`
                        : ''}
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
                  {phase === 'live' && (
                    <div className="row" style={{ gap: 6, marginTop: 6 }}>
                      <Link
                        href={monitoredLiveHref(g)}
                        className="btn secondary sm"
                        style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
                      >
                        Re-price live →
                      </Link>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}

      {shownSingles.length > 0 && (
        <div className="card flat stack" style={{ gap: 4 }}>
          <span className="h2">Single picks</span>
          {shownSingles.map(({ g, out, phase }) => (
            <div key={g.id} style={ROW}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 3 }}>
                  <span className="label">{g.match}</span>
                  {renderPhaseBadge(phase, out?.badge)}
                  {renderLegVerdict(out, phase)}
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
                <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 6, alignItems: 'center' }}>
                  {phase === 'live' && (
                    <Link
                      href={monitoredLiveHref(g)}
                      className="btn secondary sm"
                      style={{ minHeight: 30, padding: '0 10px', fontSize: 12 }}
                    >
                      Re-price live →
                    </Link>
                  )}
                  {phase === 'finished' && out && (out.status === 'won' || out.status === 'lost' || out.status === 'void') && (
                    picks.some((p) => p.id === monitoredLogIdOf(g)) ? (
                      <>
                        <span className="badge ok" style={{ fontSize: 10, padding: '2px 7px' }}>In Log</span>
                        <Link href="/log?tab=history" className="label" style={{ textDecoration: 'underline', fontWeight: 600 }}>
                          View in Log →
                        </Link>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn secondary sm"
                        style={{ minHeight: 30, padding: '0 10px', fontSize: 12 }}
                        onClick={() => logSettled(g, out.status as 'won' | 'lost' | 'void')}
                      >
                        Log result
                      </button>
                    )
                  )}
                </div>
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
          ))}
        </div>
      )}
    </div>
  );
}
