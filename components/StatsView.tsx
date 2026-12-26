'use client';

import type { Pick } from '@/lib/types';
import { computeStats } from '@/lib/stats';
import type { PnlGroup, PnlPoint } from '@/lib/stats';
import { getCompetition } from '@/lib/registry';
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
  const s = computeStats(picks);
  if (s.settled === 0) return <EmptyState title="No results yet" body="Stats and P&L appear after you mark picks Won or Lost." />;
  const r = s.roi;
  const kinds: [string, Rate][] = [['Pre-match', s.byKind.prematch], ['Live', s.byKind.live]];
  const streakLabel = s.streak.type ? `${s.streak.type}${s.streak.count}` : '-';
  return (
    <div className="stack">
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
        <div style={{ overflowX: 'auto' }}>
          <table className="table">
            <thead><tr><th>Type</th><th>Settled</th><th>Hit rate</th></tr></thead>
            <tbody>
              {kinds.map(([k, v]) => (
                <tr key={k}><td>{k}</td><td className="num">{v.n}</td><td className="num">{v.n ? pct(v.rate) : '-'}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </Accordion>
    </div>
  );
}
