'use client';

import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import DailySlips from '@/components/DailySlips';
import LiveSlips from '@/components/LiveSlips';
import Slip from '@/components/Slip';
import MonitoredGames from '@/components/MonitoredGames';
import { useApp } from '@/components/AppProvider';
import { PageHeader, Section } from '@/components/ui';

type Mode = 'daily' | 'live' | 'my' | 'saved';

function parseMode(raw: string | null): Mode | null {
  if (raw === 'daily' || raw === 'live' || raw === 'my' || raw === 'saved') return raw;
  if (raw === 'monitor') return 'saved';
  return null;
}

function SlipsContent() {
  const params = useSearchParams();
  const [mode, setMode] = useState<Mode>(() => parseMode(params.get('tab')) ?? 'daily');
  const { slip, removeLeg, clearSlip, monitored } = useApp();

  useEffect(() => {
    const m = parseMode(params.get('tab'));
    if (m) setMode(m);
  }, [params]);

  const monitoredCount = new Set(monitored.map((g) => g.ticketId ?? g.id)).size;
  const options: { id: Mode; label: string }[] = [
    { id: 'daily', label: 'Daily' },
    { id: 'live', label: 'Live' },
    { id: 'my', label: slip.length > 0 ? `My slip (${slip.length})` : 'My slip' },
    { id: 'saved', label: monitoredCount > 0 ? `Saved (${monitoredCount})` : 'Saved' },
  ];

  return (
    <main>
      <PageHeader eyebrow="Slips" title="Slips" />
      <div role="group" aria-label="Slip type" style={{ display: 'flex', gap: 4, padding: 4, margin: '0 0 12px', borderRadius: 12, border: '1px solid rgba(128,128,128,0.35)' }}>
        {options.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            aria-pressed={mode === id}
            onClick={() => setMode(id)}
            style={{ flex: 1, padding: '8px 6px', border: 0, borderRadius: 9, font: 'inherit', fontSize: 13, color: 'inherit', cursor: 'pointer', fontWeight: mode === id ? 700 : 500, background: mode === id ? 'rgba(128,128,128,0.25)' : 'transparent', whiteSpace: 'nowrap' }}
          >
            {label}
          </button>
        ))}
      </div>
      {mode === 'daily' ? (
        <Section title="Daily slips">
          <DailySlips />
        </Section>
      ) : mode === 'live' ? (
        <Section title="Live slips">
          <LiveSlips />
        </Section>
      ) : mode === 'my' ? (
        <Section title="Ready to book">
          <Slip legs={slip} onRemove={removeLeg} onClear={clearSlip} onOpenTab={(t) => setMode(t)} />
        </Section>
      ) : (
        <Section title="Saved matches & tickets">
          <MonitoredGames />
        </Section>
      )}
    </main>
  );
}

export default function SlipsPage() {
  return (
    <Suspense fallback={<main><PageHeader eyebrow="Slips" title="Slips" /></main>}>
      <SlipsContent />
    </Suspense>
  );
}
