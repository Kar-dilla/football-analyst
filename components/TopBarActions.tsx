'use client';

import Link from 'next/link';
import { useApp } from '@/components/AppProvider';

export default function TopBarActions() {
  const { slip } = useApp();
  return (
    <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
      {slip.length > 0 && (
        <Link
          href="/slips?tab=my"
          className="btn sm"
          style={{ minHeight: 34, padding: '0 10px', fontSize: 13, textDecoration: 'none', whiteSpace: 'nowrap' }}
        >
          Slip ({slip.length})
        </Link>
      )}
      <Link
        href="/more"
        className="btn ghost sm"
        style={{ minHeight: 34, padding: '0 10px', fontSize: 13, textDecoration: 'none', whiteSpace: 'nowrap' }}
      >
        Account
      </Link>
    </div>
  );
}
