'use client';

import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { getRedirectResult, onAuthStateChanged, signInWithPopup, signInWithRedirect, signOut as fbSignOut } from 'firebase/auth';
import type { User } from 'firebase/auth';
import { auth, googleProvider } from '@/lib/firebase';
import { ensureUserProfile, updateUserBankroll } from '@/lib/cloudStore';
import type { UserProfile } from '@/lib/cloudStore';
import { apiFetch } from '@/lib/apiFetch';

export interface AccountUsagePayload {
  uid: string;
  email: string;
  plan: 'free' | 'pro';
  role: 'user' | 'admin';
  limits: Record<string, number>;
  usage: Record<string, number>;
}

export interface AuthState {
  user: User | null;
  profile: UserProfile | null;
  account: AccountUsagePayload | null;
  authReady: boolean;
  signingIn: boolean;
  authError: string;
  isAdmin: boolean;
  isPro: boolean;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
  refreshAccount: () => Promise<void>;
  saveBankroll: (bankroll?: number, unitSize?: number) => Promise<void>;
}

const AuthCtx = createContext<AuthState | null>(null);

export function useAuth(): AuthState {
  const ctx = useContext(AuthCtx);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [account, setAccount] = useState<AccountUsagePayload | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState('');

  const refreshAccount = useCallback(async () => {
    if (!auth.currentUser) {
      setAccount(null);
      return;
    }
    try {
      const r = await apiFetch('/api/account', { cache: 'no-store' });
      if (r.ok) {
        const data = (await r.json()) as AccountUsagePayload;
        setAccount(data);
      }
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (u) => {
      setUser(u);
      setAuthError('');
      if (!u) {
        setProfile(null);
        setAccount(null);
        setAuthReady(true);
        return;
      }
      try {
        const p = await ensureUserProfile(u);
        setProfile(p);
      } catch (e) {
        console.error('[AuthProvider] profile error:', e);
        setAuthError('Could not load your cloud profile. Please retry.');
      }
      await refreshAccount();
      setAuthReady(true);
    });
    return () => unsub();
  }, [refreshAccount]);

  useEffect(() => {
    void getRedirectResult(auth).catch(() => {
      setAuthError('Google sign-in could not complete in this browser. All app features work without signing in.');
    });
  }, []);

  const signInWithGoogle = useCallback(async () => {
    setSigningIn(true);
    setAuthError('');
    try {
      const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
      const isMobile = /Android|iPhone|iPad|iPod|Mobile|MiuiBrowser|WebView/i.test(ua);
      if (isMobile) {
        await signInWithRedirect(auth, googleProvider);
        return;
      }
      await signInWithPopup(auth, googleProvider);
    } catch (e) {
      const code = (e as { code?: string })?.code ?? '';
      if (code === 'auth/popup-blocked') {
        try {
          await signInWithRedirect(auth, googleProvider);
          return;
        } catch {
          setAuthError('Pop-up blocked in this browser. You can keep using the app without signing in.');
        }
      } else if (code !== 'auth/popup-closed-by-user' && code !== 'auth/cancelled-popup-request') {
        setAuthError('Sign-in failed in this browser. You can keep using the app without signing in.');
      }
    } finally {
      setSigningIn(false);
    }
  }, []);

  const signOut = useCallback(async () => {
    setAuthError('');
    await fbSignOut(auth);
  }, []);

  const saveBankroll = useCallback(
    async (bankroll?: number, unitSize?: number) => {
      if (!user) return;
      await updateUserBankroll(user.uid, bankroll, unitSize);
      setProfile((prev) =>
        prev
          ? {
              ...prev,
              ...(bankroll !== undefined ? { bankroll } : {}),
              ...(unitSize !== undefined ? { unitSize } : {}),
            }
          : prev
      );
    },
    [user]
  );

  const isAdmin = profile?.role === 'admin' || account?.role === 'admin';
  const isPro = isAdmin || profile?.plan === 'pro' || account?.plan === 'pro';

  const value: AuthState = {
    user,
    profile,
    account,
    authReady,
    signingIn,
    authError,
    isAdmin,
    isPro,
    signInWithGoogle,
    signOut,
    refreshAccount,
    saveBankroll,
  };

  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}
