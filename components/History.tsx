'use client';

import { useState } from 'react';
import type { Pick } from '@/lib/types';
import { useApp } from '@/components/AppProvider';
import { betLabel } from '@/lib/label';
import { clvOfPick, pnlOfPick, stakeOf } from '@/lib/stats';
import { EmptyState, Field, Segmented } from '@/components/ui';

type Filter = 'all' | 'won' | 'lost' | 'void';
const FILTERS = ['all', 'won', 'lost', 'void'] as const;
const PAGE = 20;
const pct = (x: number) => `${Math.round(x * 100)}%`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const signed = (x: number) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(2)}u`;
const stamp = (p: Pick) => p.settledAt ?? p.analysis.createdAt;
const BADGE = { won: 'badge ok', lost: 'badge bad', void: 'badge' } as const;
const ROW = { width: '100%', minHeight: 52, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 4px', color: 'var(--text)', font: 'inherit', textAlign: 'left', cursor: 'pointer' } as const;

function HistoryEditor({ pick, onSave, onReopen, onDelete }: {
  pick: Pick;
  onSave: (patch: Partial<Pick>) => void;
  onReopen: () => void;
  onDelete: () => void;
}) {
  const [odds, setOdds] = useState(pick.odds !== undefined ? String(pick.odds) : '');
  const [closingOdds, setClosingOdds] = useState(pick.closingOdds !== undefined ? String(pick.closingOdds) : '');
  const [stake, setStake] = useState(pick.stake !== undefined ? String(pick.stake) : String(stakeOf(pick)));
  const save = () => {
    const o = parseFloat(odds);
    const c = parseFloat(closingOdds);
    const s = parseFloat(stake);
    const patch: Partial<Pick> = {};
    if (Number.isFinite(o) && o >= 1.01) patch.odds = Math.round(o * 100) / 100;
    if (Number.isFinite(c) && c >= 1.01) patch.closingOdds = Math.round(c * 100) / 100;
    if (Number.isFinite(s) && s > 0) patch.stake = Math.round(s * 100) / 100;
    if (Object.keys(patch).length > 0) onSave(patch);
  };
  return (
    <div className="stack" style={{ padding: '8px 4px 12px' }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(92px, 1fr))', gap: 10 }}>
        <Field label="Odds taken">
          <input className="input" type="number" inputMode="decimal" step="0.01" min="1.01" placeholder="e.g. 1.85" value={odds} onChange={(e) => setOdds(e.target.value)} />
        </Field>
        <Field label="Closing odds">
          <input className="input" type="number" inputMode="decimal" step="0.01" min="1.01" placeholder="Optional" value={closingOdds} onChange={(e) => setClosingOdds(e.target.value)} />
        </Field>
        <Field label="Stake (units)">
          <input className="input" type="number" inputMode="decimal" step="0.1" min="0.01" placeholder="1.0" value={stake} onChange={(e) => setStake(e.target.value)} />
        </Field>
      </div>
      <div className="row">
        <button type="button" className="btn secondary sm" onClick={save}>Save</button>
        <button type="button" className="btn ghost sm" onClick={onReopen}>Reopen</button>
        <button type="button" className="btn ghost sm" onClick={onDelete}>Delete</button>
      </div>
    </div>
  );
}

export default function History({ picks }: { picks: Pick[]; onChange?: () => void }) {
  const { notify, patchPickRecord, deletePickRecord } = useApp();
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [shown, setShown] = useState(PAGE);
  const [openId, setOpenId] = useState('');
  const settled = picks
    .filter((p) => p.result !== undefined)
    .sort((a, b) => stamp(b).localeCompare(stamp(a)));
  const count = (f: Filter) => (f === 'all' ? settled.length : settled.filter((p) => p.result === f).length);
  const q = query.trim().toLowerCase();
  const rows = settled.filter((p) => {
    if (filter !== 'all' && p.result !== filter) return false;
    if (!q) return true;
    const hay = `${p.analysis.query.home} ${p.analysis.query.away} ${betLabel(p.analysis.query)} ${p.analysis.query.raw} ${(p.analysis.drivers ?? []).join(' ')}`.toLowerCase();
    return hay.includes(q);
  });
  const reopen = (p: Pick) => {
    patchPickRecord(p.id, { result: undefined, settledAt: undefined });
    setOpenId('');
    notify('Moved back to Open');
  };
  const del = (p: Pick) => {
    if (!window.confirm('Delete this pick?')) return;
    deletePickRecord(p.id);
  };
  if (settled.length === 0) return <EmptyState title="No settled picks yet" body="Won, lost and void picks collect here." />;
  return (
    <div className="stack">
      <div style={{ overflowX: 'auto', padding: '4px 0' }}>
        <Segmented<Filter>
          ariaLabel="Result filter"
          value={filter}
          onChange={(f) => { setFilter(f); setShown(PAGE); }}
          options={FILTERS.map((f) => ({ value: f, label: cap(f), count: count(f) }))}
        />
      </div>
      <input className="input" type="search" placeholder="Search team or bet" aria-label="Search picks" value={query} onChange={(e) => { setQuery(e.target.value); setShown(PAGE); }} />
      {rows.length === 0 && <p className="muted" style={{ margin: 0 }}>No picks match.</p>}
      <div>
        {rows.slice(0, shown).map((p) => {
          const a = p.analysis;
          const pnl = pnlOfPick(p);
          const clv = clvOfPick(p);
          const isTicket = a.base.method === 'monitor-ticket';
          return (
            <div key={p.id}>
              <button type="button" className="card flat" style={ROW} aria-expanded={openId === p.id} onClick={() => setOpenId(openId === p.id ? '' : p.id)}>
                <span style={{ minWidth: 0 }}>
                  <span style={{ display: 'block', fontWeight: 700, overflowWrap: 'anywhere' }}>
                    {isTicket ? a.query.home : betLabel(a.query)}
                    {isTicket && <span className="badge accent" style={{ marginLeft: 8 }}>Ticket</span>}
                    {p.live && <span className="badge accent" style={{ marginLeft: 8 }}>Live</span>}
                  </span>
                  <span className="muted" style={{ display: 'block' }}>{isTicket ? a.query.away : `${a.query.home} vs ${a.query.away}`}</span>
                  {p.live && <span className="label" style={{ display: 'block' }}>{`Saved at ${p.live.minute}' · ${p.live.homeGoals}-${p.live.awayGoals}`}</span>}
                </span>
                <span style={{ flex: 'none', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                  <span className={p.result ? BADGE[p.result] : 'badge'}>{cap(p.result ?? '')}</span>
                  <span className="row" style={{ gap: 8 }}>
                    <span className="num">{pct(a.probability)}</span>
                    {p.odds !== undefined && <span className="num">@ {p.odds.toFixed(2)}</span>}
                  </span>
                  {(pnl !== null || clv !== null) && (
                    <span className="row" style={{ gap: 8 }}>
                      {pnl !== null && (
                        <span className="num label" style={{ fontWeight: 700, color: pnl > 0 ? 'var(--ok)' : pnl < 0 ? 'var(--bad)' : undefined }}>
                          {signed(pnl)}
                        </span>
                      )}
                      {clv !== null && (
                        <span className="num label" style={{ color: clv > 0 ? 'var(--ok)' : clv < 0 ? 'var(--bad)' : 'var(--muted)' }}>
                          CLV {clv >= 0 ? '+' : '−'}{Math.abs(clv * 100).toFixed(1)}%
                        </span>
                      )}
                    </span>
                  )}
                </span>
              </button>
              {openId === p.id && (
                <>
                  {isTicket && a.drivers?.length > 0 && (
                    <div className="stack" style={{ padding: '6px 4px 0', gap: 3 }}>
                      <span className="label" style={{ fontWeight: 700 }}>Ticket legs</span>
                      {a.drivers.map((d, i) => (
                        <span key={i} className="label" style={{ overflowWrap: 'anywhere' }}>{d}</span>
                      ))}
                    </div>
                  )}
                  <HistoryEditor
                    pick={p}
                    onSave={(patch) => { patchPickRecord(p.id, patch); notify('Updated odds/stake'); }}
                    onReopen={() => reopen(p)}
                    onDelete={() => del(p)}
                  />
                </>
              )}
            </div>
          );
        })}
      </div>
      {rows.length > shown && <button type="button" className="btn ghost block" onClick={() => setShown(shown + PAGE)}>Show more</button>}
    </div>
  );
}
