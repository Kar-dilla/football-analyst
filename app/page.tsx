'use client';

import Link from 'next/link';
import BestPick from '@/components/BestPick';
import { useApp } from '@/components/AppProvider';
import { Notice } from '@/components/ui';

export default function PicksPage() {
  const { analyzeItem, addLeg, analyzeError, notify, slip } = useApp();
  return (
    <main className="stack">
      <div className="card flat stack" style={{ gap: 8 }}>
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div className="stack" style={{ gap: 2 }}>
            <span style={{ fontWeight: 700, fontSize: 15 }}>Want a ready-to-book slip?</span>
            <span className="label">Build a daily or live ticket, then tap Copy to book.</span>
          </div>
          {slip.length > 0 && (
            <Link href="/slips?tab=my" className="btn secondary sm" style={{ textDecoration: 'none' }}>
              My slip ({slip.length})
            </Link>
          )}
        </div>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <Link href="/slips" className="btn sm" style={{ flex: 1, minWidth: 130, textDecoration: 'none', textAlign: 'center' }}>
            Build today&apos;s slips
          </Link>
          <Link href="/slips?tab=live" className="btn secondary sm" style={{ flex: 1, minWidth: 110, textDecoration: 'none', textAlign: 'center' }}>
            Live slips
          </Link>
        </div>
      </div>
      {analyzeError && <Notice tone="bad">{analyzeError}</Notice>}
      <BestPick
        onAnalyze={async (item, cid) => { await analyzeItem(item, cid); }}
        onAdd={(item, match) => {
          const r = addLeg({ id: match + '|' + item.label, match, label: item.label, probability: item.probability });
          notify(r === 'added' ? 'Added to Slips → My slip' : r === 'duplicate' ? 'Already on your slip' : 'Slip is full (30 legs)');
        }}
      />
    </main>
  );
}
