'use client';

import Link from 'next/link';
import AccountPanel from '@/components/AccountPanel';
import Coverage from '@/components/Coverage';
import { useApp } from '@/components/AppProvider';
import { Notice, PageHeader, Section } from '@/components/ui';

export default function MorePage() {
  const { slip } = useApp();
  return (
    <main>
      <PageHeader eyebrow="More" title="Account &amp; info" />
      <div className="card row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 12 }}>
        <div className="stack" style={{ gap: 2 }}>
          <span style={{ fontWeight: 700, fontSize: 15 }}>My slip</span>
          <span className="label">
            {slip.length > 0
              ? `${slip.length} ${slip.length === 1 ? 'pick' : 'picks'} ready to copy & book`
              : 'Find and copy your picks in Slips'}
          </span>
        </div>
        <Link href="/slips?tab=my" className="btn secondary sm" style={{ textDecoration: 'none', flex: 'none' }}>
          Open slip
        </Link>
      </div>
      <Section title="Account">
        <AccountPanel />
      </Section>
      <Section title="Data coverage">
        <Coverage />
      </Section>
      <Section title="About">
        <Notice tone="info">Probabilities come from team stats blended with shot quality and recency weighting, calibrated against historical closing odds, and optionally nudged by news (at most 8 points). Bookmaker odds pull automatically from API-Football or The Odds API when configured, or can be entered manually.</Notice>
        <Notice tone="info">Treat model probabilities and EV as a screening tool. Tracking closing odds (CLV) across 30–50 picks reveals edge much faster than win/loss streaks alone.</Notice>
        <p className="muted" style={{ margin: 0 }}>When signed in, your picks, slip, and settings sync to your cloud account. Use Export JSON on the Log tab anytime for a backup.</p>
      </Section>
    </main>
  );
}
