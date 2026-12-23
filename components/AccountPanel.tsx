'use client';

import { useEffect, useState } from 'react';
import { useAuth } from '@/components/AuthProvider';
import { useApp } from '@/components/AppProvider';
import { saveCloudPick } from '@/lib/cloudStore';
import { loadPicks } from '@/lib/store';
import { Field, Notice } from '@/components/ui';

const LOCAL_BANKROLL_KEY = 'fa_bankroll_v1';

export default function AccountPanel() {
  const { user, profile, authReady, signingIn, authError, signInWithGoogle, signOut, saveBankroll } = useAuth();
  const { refreshPicks, notify } = useApp();
  const [bankroll, setBankroll] = useState('');
  const [unitSize, setUnitSize] = useState('');
  const [savingBankroll, setSavingBankroll] = useState(false);
  const [localCount, setLocalCount] = useState(0);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(LOCAL_BANKROLL_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { bankroll?: number; unitSize?: number };
        if (typeof parsed.bankroll === 'number') setBankroll(String(parsed.bankroll));
        if (typeof parsed.unitSize === 'number') setUnitSize(String(parsed.unitSize));
      }
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    if (profile) {
      if (profile.bankroll !== undefined) setBankroll(String(profile.bankroll));
      if (profile.unitSize !== undefined) setUnitSize(String(profile.unitSize));
    }
  }, [profile]);

  useEffect(() => {
    setLocalCount(loadPicks().length);
  }, [user]);

  async function onSaveBankroll() {
    setSavingBankroll(true);
    try {
      const b = bankroll.trim() === '' ? undefined : Number(bankroll);
      const u = unitSize.trim() === '' ? undefined : Number(unitSize);
      const cleanB = b !== undefined && Number.isFinite(b) && b >= 0 ? b : undefined;
      const cleanU = u !== undefined && Number.isFinite(u) && u >= 0 ? u : undefined;
      try {
        window.localStorage.setItem(LOCAL_BANKROLL_KEY, JSON.stringify({ bankroll: cleanB, unitSize: cleanU }));
      } catch { /* ignore */ }
      if (user) {
        await saveBankroll(cleanB, cleanU);
      }
      notify('Bankroll saved');
    } catch {
      notify('Saved locally');
    } finally {
      setSavingBankroll(false);
    }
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
        <div className="eyebrow" style={{ color: 'var(--muted)' }}>Bankroll &amp; unit size</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
          <Field label="Starting bankroll">
            <input
              className="input"
              type="number"
              inputMode="decimal"
              min={0}
              step="any"
              placeholder="e.g. 1000"
              value={bankroll}
              onChange={(e) => setBankroll(e.target.value)}
            />
          </Field>
          <Field label="Unit size">
            <input
              className="input"
              type="number"
              inputMode="decimal"
              min={0}
              step="any"
              placeholder="e.g. 20"
              value={unitSize}
              onChange={(e) => setUnitSize(e.target.value)}
            />
          </Field>
        </div>
        <button type="button" className="btn secondary" disabled={savingBankroll} onClick={onSaveBankroll}>
          {savingBankroll ? 'Saving…' : 'Save bankroll'}
        </button>
        <div className="label">Stored on this device. All features are open while you test predictions and PNL.</div>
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
