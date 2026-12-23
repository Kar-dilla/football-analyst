'use client';

import { useAuth } from '@/components/AuthProvider';

export default function AuthGateBanner({ message }: { message?: string }) {
  const { user, authReady, signingIn, signInWithGoogle } = useAuth();
  if (!authReady || user) return null;
  return (
    <div className="card row" style={{ justifyContent: 'space-between', borderColor: 'var(--accent-line)', background: 'var(--accent-soft)' }}>
      <span className="sub" style={{ color: 'var(--text)', flex: 1, minWidth: 180 }}>
        {message ?? 'Sign in with Google to run analyses and sync your picks across devices.'}
      </span>
      <button type="button" className="btn sm" onClick={signInWithGoogle} disabled={signingIn}>
        {signingIn ? 'Signing in…' : 'Sign in'}
      </button>
    </div>
  );
}
