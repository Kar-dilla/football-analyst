'use client';

import { useEffect, useState } from 'react';
import { useAuth } from '@/components/AuthProvider';
import { useApp } from '@/components/AppProvider';
import { saveCloudPick, updateUserBankroll } from '@/lib/cloudStore';
import { loadSettings, saveSettings } from '@/lib/settings';
import { loadPicks } from '@/lib/store';
import { Field, Notice } from '@/components/ui';

export default function AccountPanel() {
  const { user, profile, authReady, signingIn, authError, signInWithGoogle, signOut } = useAuth();
  const { refreshPicks, notify } = useApp();
  const [localCount, setLocalCount] = useState(0);
  const [importing, setImporting] = useState(false);
  const [bankroll, setBankroll] = useState('');
  const [unitSize, setUnitSize] = useState('');
  const [savingBank, setSavingBank] = useState(false);

  useEffect(() => {
    setLocalCount(loadPicks().length);
  }, [user]);

  useEffect(() => {
    const s = loadSettings();
    const b = s.bankroll ?? profile?.bankroll;
    const u = s.unitSize ?? profile?.unitSize;
    if (typeof b === 'number' && b > 0) setBankroll(String(b));
    if (typeof u === 'number' && u > 0) setUnitSize(String(u));
  }, [profile?.bankroll, profile?.unitSize]);

  async function saveBankrollPrefs() {
    setSavingBank(true);
    const bNum = parseFloat(bankroll);
    const uNum = parseFloat(unitSize);
    const cleanB = Number.isFinite(bNum) && bNum > 0 ? Math.min(10_000_000, Math.round(bNum * 100) / 100) : undefined;
    const cleanU = Number.isFinite(uNum) && uNum > 0 ? Math.min(1_000_000, Math.round(uNum * 100) / 100) : undefined;
    const cur = loadSettings();
    saveSettings({
      ...cur,
      ...(cleanB !== undefined ? { bankroll: cleanB } : { bankroll: undefined }),
      ...(cleanU !== undefined ? { unitSize: cleanU } : { unitSize: undefined }),
    });
    if (user) {
      await updateUserBankroll(user.uid, cleanB, cleanU).catch(() => undefined);
    }
    notify('Bankroll & unit size saved');
    setSavingBank(false);
  }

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
      <div className="card stack">
        <div className="eyebrow" style={{ color: 'var(--muted)' }}>Bankroll &amp; stake sizing</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 }}>
          <Field label="Bankroll (optional)" hint="Used for 1/4 Kelly stake amounts">
            <input className="input" type="number" inputMode="decimal" min={0} step="any" placeholder="e.g. 500" value={bankroll} onChange={(e) => setBankroll(e.target.value)} />
          </Field>
          <Field label="Flat unit (optional)" hint="Default: 1% of bankroll">
            <input className="input" type="number" inputMode="decimal" min={0} step="any" placeholder="e.g. 5" value={unitSize} onChange={(e) => setUnitSize(e.target.value)} />
          </Field>
        </div>
        <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button type="button" className="btn secondary sm" disabled={savingBank} onClick={() => void saveBankrollPrefs()}>
            {savingBank ? 'Saving…' : 'Save stake settings'}
          </button>
          <span className="label">Capped at 3% per single · 1.5% on 4.00+ odds</span>
        </div>
      </div>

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
