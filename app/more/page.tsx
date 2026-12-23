'use client';

import AccountPanel from '@/components/AccountPanel';
import Slip from '@/components/Slip';
import Coverage from '@/components/Coverage';
import { useApp } from '@/components/AppProvider';
import { Notice, PageHeader, Section } from '@/components/ui';

export default function MorePage() {
  const { slip, removeLeg, clearSlip } = useApp();
  return (
    <main>
      <PageHeader eyebrow="More" title="Account, slip &amp; info" />
      <Section title="Account">
        <AccountPanel />
      </Section>
      <Section title="Slip">
        <Slip legs={slip} onRemove={removeLeg} onClear={clearSlip} />
      </Section>
      <Section title="Data coverage">
        <Coverage />
      </Section>
      <Section title="About">
        <Notice tone="info">Probabilities come from team stats, optionally nudged by news (at most 8 points). Bookmaker odds can be checked automatically when API-Football odds data is configured, or entered manually to check edge vs fair odds.</Notice>
        <Notice tone="info">A backtest on 366 Premier League matches found goals lines close to league base rates; only match results showed a small edge. Treat these numbers as a screening tool.</Notice>
        <p className="muted" style={{ margin: 0 }}>When signed in, your picks, slip, settings, and bankroll sync to your cloud account. Use Export JSON on the Log tab anytime for a backup.</p>
      </Section>
    </main>
  );
}
