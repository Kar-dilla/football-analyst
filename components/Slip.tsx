'use client';

import { useState } from 'react';
import Link from 'next/link';
import { combinedProbability } from '@/lib/slip';
import type { SlipLeg } from '@/lib/slip';
import { IconClose } from '@/components/icons';
import { Notice, Stat } from '@/components/ui';

const pct = (x: number) => (x * 100).toFixed(1);
const ROW = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '12px 4px' } as const;

export default function Slip({ legs, onRemove, onClear, onOpenTab }: {
  legs: SlipLeg[];
  onRemove: (id: string) => void;
  onClear: () => void;
  onOpenTab?: (tab: 'daily' | 'live') => void;
}) {
  const [msg, setMsg] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);

  if (legs.length === 0) {
    return (
      <div className="card stack" style={{ alignItems: 'center', textAlign: 'center', gap: 10 }}>
        <div className="h2">Your slip is empty</div>
        <div className="muted" style={{ maxWidth: 300 }}>
          Build a daily or live slip first, or tap <b>+ Slip</b> on any pick you like.
        </div>
        <div className="row" style={{ gap: 8, justifyContent: 'center', flexWrap: 'wrap', marginTop: 4 }}>
          {onOpenTab ? (
            <>
              <button type="button" className="btn" onClick={() => onOpenTab('daily')}>Build daily slips</button>
              <button type="button" className="btn secondary" onClick={() => onOpenTab('live')}>Build live slips</button>
            </>
          ) : (
            <>
              <Link href="/slips" className="btn" style={{ textDecoration: 'none' }}>Build daily slips</Link>
              <Link href="/slips?tab=live" className="btn secondary" style={{ textDecoration: 'none' }}>Build live slips</Link>
            </>
          )}
        </div>
      </div>
    );
  }

  const n = legs.length;
  const legsText = `${n} ${n === 1 ? 'pick' : 'picks'}`;
  const combined = combinedProbability(legs);
  const warnings: string[] = [];
  if (new Set(legs.map((l) => l.match.trim().toLowerCase())).size < n)
    warnings.push('Legs from the same match are correlated; the combined % is only a rough guide.');
  if (combined < 0.5) warnings.push('Combined chance is below 50%.');
  if (n >= 5) warnings.push('A slip loses if any single leg loses; each extra leg lowers the combined chance.');

  async function copy() {
    const lines = legs.map((l, i) => `${i + 1}. ${l.match} — ${l.label} (${pct(l.probability)}%)`);
    lines.push(`Combined chance: ${pct(combined)}%`);
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setMsg('Copied — paste in your betting app');
    } catch {
      setMsg('Copy failed — select and copy manually');
    }
    setTimeout(() => setMsg(''), 2500);
  }

  function handleClear() {
    if (!confirmClear) {
      setConfirmClear(true);
      setTimeout(() => setConfirmClear(false), 4000);
      return;
    }
    setConfirmClear(false);
    onClear();
  }

  return (
    <div className="stack">
      <div className="card stack" style={{ gap: 6 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <span className="h2">My slip</span>
          <span className="badge">{legsText}</span>
        </div>
        <div className="label">Copy these picks and place them in your betting app.</div>
      </div>

      <div>
        {legs.map((l) => (
          <div key={l.id} className="card flat" style={ROW}>
            <div style={{ minWidth: 0 }}>
              <div className="label">{l.match}</div>
              <div style={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{l.label}</div>
            </div>
            <div className="row" style={{ flex: 'none', flexWrap: 'nowrap' }}>
              <span className="num" style={{ fontWeight: 700 }}>{Math.round(l.probability * 100)}%</span>
              <button type="button" className="btn ghost sm" aria-label="Remove leg" onClick={() => onRemove(l.id)}><IconClose size={18} /></button>
            </div>
          </div>
        ))}
      </div>

      <div className="card">
        <Stat label="Combined chance" value={`${pct(combined)}%`} tone={combined < 0.5 ? 'warn' : 'ok'} sub={`${legsText}, multiplied together`} />
      </div>

      {warnings.map((w) => <Notice key={w} tone="warn">{w}</Notice>)}

      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="btn" style={{ flex: 1, minWidth: 160 }} onClick={copy}>{msg || 'Copy to book'}</button>
        <button type="button" className="btn danger" onClick={handleClear}>
          {confirmClear ? 'Tap again to clear' : 'Clear'}
        </button>
      </div>

      <div className="muted">
        Place these picks inside SportyBet, Betwinner, MSport, or any sportsbook — always confirm the final odds there before placing your stake.
      </div>
    </div>
  );
}
