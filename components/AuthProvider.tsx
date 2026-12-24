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
    void getRedirectResult(auth).catch((e) => {
      if (auth.currentUser) return;
      const code = (e as { code?: string })?.code ?? '';
      if (code === 'auth/unauthorized-domain') {
        setAuthError(`This domain (${window.location.hostname}) is not authorized in Firebase Auth. Add it in Firebase Console → Authentication → Settings → Authorized domains.`);
      } else if (code && code !== 'auth/no-auth-event') {
        setAuthError(`Google sign-in could not complete (${code}). All app features work without signing in.`);
      }
    });
  }, []);

  const signInWithGoogle = useCallback(async () => {
    setSigningIn(true);
    setAuthError('');
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (e) {
      const code = (e as { code?: string })?.code ?? '';
      if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') {
        try {
          await signInWithRedirect(auth, googleProvider);
          return;
        } catch (redirectErr) {
          const rCode = (redirectErr as { code?: string })?.code ?? '';
          setAuthError(`Pop-up blocked in this browser${rCode ? ` (${rCode})` : ''}. Allow pop-ups for this site and try again.`);
        }
      } else if (code === 'auth/unauthorized-domain') {
        const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
        setAuthError(`Domain "${host}" isn't authorized for Google Sign-In yet. Add it in Firebase Console → Authentication → Settings → Authorized domains.`);
      } else if (code === 'auth/operation-not-allowed') {
        setAuthError('Google Sign-In is disabled in Firebase Console. Enable Google under Authentication → Sign-in method.');
      } else if (code === 'auth/network-request-failed') {
        setAuthError('Network error during sign-in. Check your connection and try again.');
      } else if (code !== 'auth/popup-closed-by-user' && code !== 'auth/cancelled-popup-request') {
        setAuthError(`Sign-in failed${code ? ` (${code})` : ''}. You can keep using all app features without signing in.`);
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
