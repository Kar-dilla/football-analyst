'use client';

import { useEffect, useState } from 'react';
import { useAuth } from '@/components/AuthProvider';
import { useApp } from '@/components/AppProvider';
import { saveCloudPick } from '@/lib/cloudStore';
import { loadPicks } from '@/lib/store';
import { Notice } from '@/components/ui';

export default function AccountPanel() {
  const { user, profile, authReady, signingIn, authError, signInWithGoogle, signOut } = useAuth();
  const { refreshPicks, notify } = useApp();
  const [localCount, setLocalCount] = useState(0);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    setLocalCount(loadPicks().length);
  }, [user]);

  async function importLocal() {
    if (!user || importing) return;
    setImporting(true);
    try {
      const local = loadPicks();
      let count = 0;
      for (const p of local) {
        await saveCloudPick(user.uid, p);
        count += 1;
      }
      await refreshPicks();
      notify(`Backed up ${count} ${count === 1 ? 'pick' : 'picks'} to cloud`);
    } catch {
      notify('Could not back up local picks');
    } finally {
      setImporting(false);
    }
  }

  return (
    <div className="stack">
      {authReady && (
        <div className="card stack">
          <div className="eyebrow" style={{ color: 'var(--muted)' }}>Optional cloud backup</div>
          {!user ? (
            <>
              <p className="muted" style={{ margin: 0 }}>
                You don&apos;t need to sign in to use the app. Sign in only if you want to back up picks across devices.
              </p>
              {authError && <Notice tone="bad">{authError}</Notice>}
              <button type="button" className="btn secondary sm" onClick={signInWithGoogle} disabled={signingIn}>
                {signingIn ? 'Signing in…' : 'Back up with Google (optional)'}
              </button>
            </>
          ) : (
            <>
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{profile?.displayName || user.displayName || 'Signed in'}</div>
                  <div className="label" style={{ overflowWrap: 'anywhere' }}>{user.email}</div>
                </div>
                <button type="button" className="btn ghost sm" onClick={signOut}>Sign out</button>
              </div>
              {localCount > 0 && (
                <button type="button" className="btn secondary sm" disabled={importing} onClick={importLocal}>
                  {importing ? 'Backing up…' : `Back up ${localCount} local ${localCount === 1 ? 'pick' : 'picks'}`}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
