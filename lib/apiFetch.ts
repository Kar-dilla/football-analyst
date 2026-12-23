'use client';

import { auth } from '@/lib/firebase';

/**
 * Wraps fetch() and attaches the current Firebase ID token as a Bearer header
 * whenever a user is signed in.
 */
export async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const user = auth.currentUser;
  if (user) {
    try {
      const token = await user.getIdToken();
      if (token) headers.set('Authorization', `Bearer ${token}`);
    } catch {
      // Proceed without header; server returns 401 cleanly
    }
  }
  return fetch(input, { ...init, headers });
}
