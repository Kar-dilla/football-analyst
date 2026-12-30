'use client';

import { useState } from 'react';
import type { Pick } from '@/lib/types';
import { useApp } from '@/components/AppProvider';
import { getCompetition } from '@/lib/registry';
import { betLabel } from '@/lib/label';
import { matchKeyOf } from '@/lib/lossGuard';
import { stakeOf } from '@/lib/stats';
import Shortlist from '@/components/Shortlist';
import { Accordion, EmptyState, Field } from '@/components/ui';

type Result = 'won' | 'lost' | 'void';
type AppPublishFn = ReturnType<typeof useApp>['publishOutcomeToShared'];
const RESULTS: [Result, string, string | undefined][] = [['won', 'Won', 'var(--ok)'], ['lost', 'Lost', 'var(--bad)'], ['void', 'Void', undefined]];
const SPLIT = { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 } as const;
const GRID_INPUTS = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(92px, 1fr))', gap: 10 } as const;
const pct = (x: number) => `${Math.round(x * 100)}%`;
const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

function age(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diff = Math.round((day(new Date()) - day(d)) / 86400000);
  if (diff === 0) return 'Today ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

function OpenPickCard({ pick, onPatch, onDelete, onPublish, notify }: {
  pick: Pick;
  onPatch: (id: string, patch: Partial<Pick>) => void;
  onDelete: (id: string) => void;
  onPublish: AppPublishFn;
  notify: (msg: string, undo?: () => void) => void;
}) {
  const a = pick.analysis;
  const league = getCompetition(a.query.competitionId ?? '')?.name;
  const [oddsText, setOddsText] = useState(pick.odds !== undefined ? String(pick.odds) : '');
  const [closingText, setClosingText] = useState(pick.closingOdds !== undefined ? String(pick.closingOdds) : '');
  const [stakeText, setStakeText] = useState(pick.stake !== undefined ? String(pick.stake) : '');

  const parsedOdds = () => {
    const v = parseFloat(oddsText);
    return Number.isFinite(v) && v >= 1.01 ? Math.round(v * 100) / 100 : undefined;
  };
  const parsedClosing = () => {
    const v = parseFloat(closingText);
    return Number.isFinite(v) && v >= 1.01 ? Math.round(v * 100) / 100 : undefined;
  };
  const parsedStake = () => {
    const v = parseFloat(stakeText);
    return Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : undefined;
  };

  const commitInputs = () => {
    const o = parsedOdds();
    const c = parsedClosing();
    const s = parsedStake();
    const patch: Partial<Pick> = {};
    if (o !== undefined && o !== pick.odds) patch.odds = o;
    if (c !== undefined && c !== pick.closingOdds) patch.closingOdds = c;
    if (s !== undefined && s !== pick.stake) patch.stake = s;
    if (Object.keys(patch).length > 0) onPatch(pick.id, patch);
  };

  const settle = (result: Result) => {
    // Capture current typed odds, closing odds & stake synchronously so mobile taps never lose them to onBlur races
    const o = parsedOdds();
    const c = parsedClosing();
    const s = parsedStake();
    const patch: Partial<Pick> = {
      result,
      settledAt: new Date().toISOString(),
      ...(o !== undefined ? { odds: o } : {}),
      ...(c !== undefined ? { closingOdds: c } : {}),
      ...(s !== undefined ? { stake: s } : {}),
    };
    onPatch(pick.id, patch);
    if ((result === 'won' || result === 'lost') && a.query.market && a.query.side && a.query.home && a.query.away && (a.base.method !== 'monitor-ticket')) {
      void onPublish({
        outcome: result,
        competitionId: a.query.competitionId || 'unknown',
        market: a.query.market,
        side: a.query.side,
        ...(typeof a.query.line === 'number' && Number.isFinite(a.query.line) ? { line: a.query.line } : {}),
        probability: a.probability,
        matchKey: matchKeyOf(a.query.home, a.query.away),
        matchLabel: `${a.query.home} vs ${a.query.away}`,
        label: betLabel(a.query),
        origin: pick.live ? 'live' : 'prematch',
        settledAt: patch.settledAt,
      });
    }
    notify('Marked ' + result, () => {
      onPatch(pick.id, { result: undefined, settledAt: undefined });
    });
  };

  const fair = pick.fairOdds && pick.fairOdds > 0 ? pick.fairOdds : (a.probability > 0 ? 1 / a.probability : 0);
  const activeOdds = parsedOdds() ?? pick.odds;
  const activeClosing = parsedClosing() ?? pick.closingOdds;
  const activeStake = parsedStake() ?? stakeOf(pick);
  const diff = activeOdds !== undefined && fair > 0 ? activeOdds / fair - 1 : null;
  const clv = activeOdds !== undefined && activeClosing !== undefined ? activeOdds / activeClosing - 1 : null;
  const toWin = activeOdds !== undefined ? activeStake * (activeOdds - 1) : null;

  return (
    <div className="card stack">
      <div style={SPLIT}>
        <span style={{ minWidth: 0, display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <span className="h2" style={{ overflowWrap: 'anywhere' }}>{betLabel(a.query)}</span>
          {pick.live && <span className="badge accent">Live</span>}
        </span>
        <span className="num" style={{ fontSize: 26, fontWeight: 700 }}>{pct(a.probability)}</span>
      </div>
      <div className="muted">{a.query.home} vs {a.query.away}{league ? ` · ${league}` : ''}</div>
      {pick.live && <div className="label">{`Saved at ${pick.live.minute}' · ${pick.live.homeGoals}-${pick.live.awayGoals}`}</div>}
      <div className="row">
        <span className="label">Saved {age(a.createdAt)}</span>
        {fair > 0 && <span className="chip">Fair {fair.toFixed(2)}</span>}
        {pick.usedGapFill && <span className="badge">Used extra info</span>}
      </div>
      <div style={GRID_INPUTS}>
        <Field label="Odds taken">
          <input className="input" type="number" inputMode="decimal" step="0.01" min="1.01" placeholder={fair > 0 ? `e.g. ${fair.toFixed(2)}` : 'e.g. 1.85'} value={oddsText} onChange={(e) => setOddsText(e.target.value)} onBlur={commitInputs} />
        </Field>
        <Field label="Closing odds">
          <input className="input" type="number" inputMode="decimal" step="0.01" min="1.01" placeholder="Optional" value={closingText} onChange={(e) => setClosingText(e.target.value)} onBlur={commitInputs} />
        </Field>
        <Field label="Stake (units)">
          <input className="input" type="number" inputMode="decimal" step="0.1" min="0.01" placeholder="1.0" value={stakeText} onChange={(e) => setStakeText(e.target.value)} onBlur={commitInputs} />
        </Field>
      </div>
      {(activeOdds !== undefined && (diff !== null || clv !== null)) && (
        <div className="row" style={{ gap: 10 }}>
          {diff !== null && (
            <span className="label">
              {diff >= 0 ? '+' : '−'}{Math.abs(diff * 100).toFixed(1)}% vs fair
              {toWin !== null ? ` · Win +${toWin.toFixed(2)}u / Lose −${activeStake.toFixed(2)}u` : ''}
            </span>
          )}
          {clv !== null && (
            <span className="label num" style={{ fontWeight: 700, color: clv > 0 ? 'var(--ok)' : clv < 0 ? 'var(--bad)' : undefined }}>
              CLV {clv >= 0 ? '+' : '−'}{Math.abs(clv * 100).toFixed(1)}%
            </span>
          )}
        </div>
      )}
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        {RESULTS.map(([r, label, color]) => (
          <button key={r} type="button" className="btn secondary" style={{ flex: 1, minWidth: 0, ...(color ? { borderColor: color, color } : {}) }} onClick={() => settle(r)}>{label}</button>
        ))}
      </div>
      <div><button type="button" className="btn ghost sm" onClick={() => { if (window.confirm('Delete this pick?')) onDelete(pick.id); }}>Delete</button></div>
    </div>
  );
}

export default function OpenPicks({ picks }: { picks: Pick[]; onChange?: () => void }) {
  const { notify, patchPickRecord, deletePickRecord, publishOutcomeToShared } = useApp();
  const open = picks
    .filter((p) => p.result === undefined)
    .sort((a, b) => b.analysis.createdAt.localeCompare(a.analysis.createdAt));

  if (open.length === 0) return <EmptyState title="No open picks" body="Save a pick from an analysis and it shows up here until you mark the result." />;
  return (
    <div className="stack">
      {open.length >= 2 && <Accordion title="Highest probability first"><Shortlist picks={picks} /></Accordion>}
      {open.map((p) => (
        <OpenPickCard
          key={p.id}
          pick={p}
          onPatch={patchPickRecord}
          onDelete={deletePickRecord}
          onPublish={publishOutcomeToShared}
          notify={notify}
        />
      ))}
    </div>
  );
}
