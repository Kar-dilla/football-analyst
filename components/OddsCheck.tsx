'use client';

import { useState } from 'react';
import type { Price } from '@/lib/pricesClient';

export default function OddsCheck({
  fairOdds,
  probability,
  live,
}: {
  fairOdds: number;
  probability?: number;
  live?: Price | null;
}) {
  const [text, setText] = useState('');
  const exactFair = probability && probability > 0 ? 1 / probability : fairOdds;
  const known = Number.isFinite(exactFair) && exactFair > 0;
  const displayFair = known ? Math.round(exactFair * 100) / 100 : 0;
  const min = known ? Math.ceil(exactFair * 105 - 1e-9) / 100 : 0;
  const typed = Number.parseFloat(text);
  const odds = Number.isFinite(typed) ? typed : (live?.odd ?? NaN);
  const validOdds = Number.isFinite(odds) && odds >= 1.01;
  const impliedPct = validOdds ? (100 / odds) : null;
  const value = known && validOdds ? odds / exactFair - 1 : null;
  const signed = value === null ? '' : `${value >= 0 ? '+' : '−'}${Math.abs(value * 100).toFixed(1)}%`;
  const [cls, verdict] = value === null
    ? ['', '']
    : value >= 0.05 ? ['badge ok', 'Value (+5%+)']
      : value >= 0 ? ['badge', 'Marginal (about fair)']
        : ['badge warn', 'Skip: below fair'];

  return (
    <div className="stack" style={{ gap: 6 }}>
      {live && (
        <div className="label">
          Best <span className="num" style={{ fontWeight: 700, color: 'var(--text)' }}>{live.odd.toFixed(2)}</span> at {live.book || 'bookmaker'}
          {live.median && live.books && live.books >= 2 ? ` · median ${live.median.toFixed(2)} (${live.books} books)` : ''}
          {live.devigOdd ? ` · no-vig ${live.devigOdd.toFixed(2)}${live.marginPct ? ` (${live.marginPct.toFixed(1)}% margin)` : ''}` : ''}
        </div>
      )}
      <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
        <input
          className="input"
          style={{ width: 155 }}
          type="number"
          inputMode="decimal"
          step={0.01}
          min={1.01}
          placeholder={live ? `Best: ${live.odd.toFixed(2)}` : 'Enter book odds'}
          aria-label="Bookmaker odds"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        {value !== null && (
          <>
            <span className="num" style={{ fontWeight: 700 }}>{signed}</span>
            <span className={cls}>{verdict}</span>
          </>
        )}
      </div>
      {known && (
        <div className="label">
          Fair <span className="num">{displayFair.toFixed(2)}</span> · Min (+5%) <span className="num">{min.toFixed(2)}</span>
          {impliedPct !== null ? ` · Book implies ${impliedPct.toFixed(1)}%` : ''}
        </div>
      )}
    </div>
  );
}
