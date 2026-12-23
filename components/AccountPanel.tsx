'use client';

import { useEffect, useState } from 'react';
import { useAuth } from '@/components/AuthProvider';
import { useApp } from '@/components/AppProvider';
import { adminSetUserPlan, listAllUsersForAdmin, saveCloudPick } from '@/lib/cloudStore';
import type { UserProfile } from '@/lib/cloudStore';
import { loadPicks } from '@/lib/store';
import { Accordion, Field, Meter, Notice } from '@/components/ui';

const QUOTA_LABELS: [string, string][] = [
  ['analysis', 'Analyses / Best Picks'],
  ['extract', 'News Extractions'],
  ['odds', 'Bookmaker Odds Lookups'],
  ['live', 'Live Match Pricing'],
  ['dailyScan', 'Daily Slip League Scans'],
  ['liveScan', 'Live Slip Scans (Pro)'],
];

export default function AccountPanel() {
  const { user, profile, account, authReady, signingIn, authError, isAdmin, isPro, signInWithGoogle, signOut, refreshAccount, saveBankroll } = useAuth();
  const { refreshPicks, notify } = useApp();
  const [bankroll, setBankroll] = useState('');
  const [unitSize, setUnitSize] = useState('');
  const [savingBankroll, setSavingBankroll] = useState(false);
  const [localCount, setLocalCount] = useState(0);
  const [importing, setImporting] = useState(false);
  const [adminUsers, setAdminUsers] = useState<UserProfile[] | null>(null);
  const [adminBusy, setAdminBusy] = useState('');

  useEffect(() => {
    if (profile) {
      setBankroll(profile.bankroll !== undefined ? String(profile.bankroll) : '');
      setUnitSize(profile.unitSize !== undefined ? String(profile.unitSize) : '');
    }
  }, [profile]);

  useEffect(() => {
    setLocalCount(loadPicks().length);
  }, [user]);

  useEffect(() => {
    if (!user || !isAdmin) {
      setAdminUsers(null);
      return;
    }
    void listAllUsersForAdmin().then(setAdminUsers).catch(() => setAdminUsers([]));
  }, [user, isAdmin]);

  async function onSaveBankroll() {
    setSavingBankroll(true);
    try {
      const b = bankroll.trim() === '' ? undefined : Number(bankroll);
      const u = unitSize.trim() === '' ? undefined : Number(unitSize);
      await saveBankroll(
        b !== undefined && Number.isFinite(b) && b >= 0 ? b : undefined,
        u !== undefined && Number.isFinite(u) && u >= 0 ? u : undefined
      );
      notify('Bankroll saved to cloud');
    } catch {
      notify('Could not save bankroll');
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
      notify(`Imported ${count} ${count === 1 ? 'pick' : 'picks'} to your account`);
    } catch {
      notify('Could not import local picks');
    } finally {
      setImporting(false);
    }
  }

  async function togglePlan(target: UserProfile) {
    const nextPlan: 'free' | 'pro' = target.plan === 'pro' ? 'free' : 'pro';
    setAdminBusy(target.uid);
    try {
      await adminSetUserPlan(target.uid, nextPlan);
      setAdminUsers((prev) =>
        prev ? prev.map((u) => (u.uid === target.uid ? { ...u, plan: nextPlan } : u)) : prev
      );
      notify(`Updated ${target.email} to ${nextPlan.toUpperCase()}`);
    } catch {
      notify('Could not update plan');
    } finally {
      setAdminBusy('');
    }
  }

  if (!authReady) {
    return <div className="card muted">Checking sign-in status…</div>;
  }

  if (!user) {
    return (
      <div className="card stack">
        <div className="h2">Sign in to sync &amp; analyze</div>
        <p className="muted" style={{ margin: 0 }}>
          Sign in with Google to save picks, slips, settings, and bankroll across devices and unlock API access.
        </p>
        {authError && <Notice tone="bad">{authError}</Notice>}
        <button type="button" className="btn block" onClick={signInWithGoogle} disabled={signingIn}>
          {signingIn ? 'Signing in…' : 'Sign in with Google'}
        </button>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="card stack">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div style={{ minWidth: 0 }}>
            <div className="h2" style={{ overflowWrap: 'anywhere' }}>{profile?.displayName || user.displayName || 'Account'}</div>
            <div className="label" style={{ overflowWrap: 'anywhere' }}>{user.email}</div>
          </div>
          <div className="row" style={{ gap: 6 }}>
            <span className={isPro ? 'badge ok' : 'badge'}>{isPro ? 'Pro' : 'Free'}</span>
            {isAdmin && <span className="badge accent">Admin</span>}
          </div>
        </div>
        {authError && <Notice tone="bad">{authError}</Notice>}
        <div className="row">
          <button type="button" className="btn secondary sm" onClick={refreshAccount}>Refresh usage</button>
          <button type="button" className="btn ghost sm" onClick={signOut}>Sign out</button>
        </div>
      </div>

      {account && (
        <div className="card stack">
          <div className="eyebrow" style={{ color: 'var(--muted)' }}>Today&apos;s usage (UTC)</div>
          {QUOTA_LABELS.map(([key, label]) => {
            const limit = account.limits[key] ?? 0;
            const used = account.usage[key] ?? 0;
            if (limit <= 0) {
              return (
                <div key={key} className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="label">{label}</span>
                  <span className="badge">Pro plan</span>
                </div>
              );
            }
            return (
              <Meter
                key={key}
                label={label}
                value={Math.min(1, used / limit)}
                display={`${used}/${limit}`}
              />
            );
          })}
        </div>
      )}

      <div className="card stack">
        <div className="eyebrow" style={{ color: 'var(--muted)' }}>Bankroll &amp; unit size</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
          <Field label="Bankroll">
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
      </div>

      {localCount > 0 && (
        <div className="card stack">
          <div className="h2">Local browser picks found</div>
          <p className="muted" style={{ margin: 0 }}>
            This browser has {localCount} saved {localCount === 1 ? 'pick' : 'picks'} stored locally. Copy them into your cloud account so you never lose them.
          </p>
          <button type="button" className="btn secondary" disabled={importing} onClick={importLocal}>
            {importing ? 'Importing…' : `Import ${localCount} ${localCount === 1 ? 'pick' : 'picks'} to cloud`}
          </button>
        </div>
      )}

      {isAdmin && (
        <Accordion title="Admin: Manage user plans" count={adminUsers?.length ?? undefined}>
          {!adminUsers ? (
            <div className="muted">Loading users…</div>
          ) : adminUsers.length === 0 ? (
            <div className="muted">No users found yet.</div>
          ) : (
            <div className="stack">
              {adminUsers.map((u) => (
                <div key={u.uid} className="row" style={{ justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid var(--border)' }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{u.email}</div>
                    <div className="label">{u.role} · {u.plan.toUpperCase()}</div>
                  </div>
                  <button
                    type="button"
                    className="btn secondary sm"
                    disabled={adminBusy === u.uid || u.role === 'admin'}
                    onClick={() => togglePlan(u)}
                  >
                    {u.role === 'admin' ? 'Admin' : u.plan === 'pro' ? 'Set Free' : 'Set Pro'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </Accordion>
      )}
    </div>
  );
}
