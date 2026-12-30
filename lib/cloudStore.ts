'use client';

import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { db } from '@/lib/firebase';
import { handleFirestoreError, OperationType } from '@/lib/firestoreErrors';
import type { AllowedLines } from '@/lib/best';
import type { SlipLeg } from '@/lib/slip';
import type { Pick } from '@/lib/types';
import type { MonitoredGame } from '@/lib/monitor';
import type { LossLesson } from '@/lib/lossLessons';
import type { SettledLegFact } from '@/lib/lossGuard';

export const BOOTSTRAPPED_ADMIN_EMAIL = 'kardilla302@gmail.com';
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export interface UserProfile {
  uid: string;
  email: string;
  displayName: string;
  plan: 'free' | 'pro';
  role: 'user' | 'admin';
  bankroll?: number;
  unitSize?: number;
}

export interface CloudSettings {
  allowed: AllowedLines;
  maxPct: number;
  defaultLeague?: string;
  bankroll?: number;
  unitSize?: number;
}

function sanitizeId(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 128);
  return SAFE_ID_RE.test(cleaned) ? cleaned : crypto.randomUUID();
}

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v) => stripUndefined(v)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return value;
}

function clampNum(v: unknown, lo: number, hi: number): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  return Math.min(hi, Math.max(lo, v));
}

export async function ensureUserProfile(user: User): Promise<UserProfile> {
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      const d = snap.data();
      return {
        uid: user.uid,
        email: String(d.email ?? user.email ?? ''),
        displayName: String(d.displayName ?? user.displayName ?? ''),
        plan: d.plan === 'pro' ? 'pro' : 'free',
        role: d.role === 'admin' ? 'admin' : 'user',
        ...(typeof d.bankroll === 'number' ? { bankroll: d.bankroll } : {}),
        ...(typeof d.unitSize === 'number' ? { unitSize: d.unitSize } : {}),
      };
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }

  const email = (user.email ?? '').trim().toLowerCase();
  const isAdmin = user.emailVerified && email === BOOTSTRAPPED_ADMIN_EMAIL;
  const profile: UserProfile = {
    uid: user.uid,
    email,
    displayName: (user.displayName ?? email.split('@')[0] ?? 'User').slice(0, 120),
    plan: isAdmin ? 'pro' : 'free',
    role: isAdmin ? 'admin' : 'user',
  };

  try {
    await setDoc(ref, {
      ...profile,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return profile;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateUserBankroll(
  uid: string,
  bankroll?: number,
  unitSize?: number
): Promise<void> {
  const path = `users/${uid}`;
  const patch: Record<string, unknown> = { updatedAt: serverTimestamp() };
  const b = clampNum(bankroll, 0, 10_000_000);
  const u = clampNum(unitSize, 0, 1_000_000);
  if (b !== undefined) patch.bankroll = b;
  if (u !== undefined) patch.unitSize = u;
  try {
    await updateDoc(doc(db, 'users', uid), patch);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function listAllUsersForAdmin(): Promise<UserProfile[]> {
  const path = 'users';
  try {
    const q = query(collection(db, path), limit(100));
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        uid: d.id,
        email: String(data.email ?? ''),
        displayName: String(data.displayName ?? ''),
        plan: data.plan === 'pro' ? 'pro' : 'free',
        role: data.role === 'admin' ? 'admin' : 'user',
        ...(typeof data.bankroll === 'number' ? { bankroll: data.bankroll } : {}),
        ...(typeof data.unitSize === 'number' ? { unitSize: data.unitSize } : {}),
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function adminSetUserPlan(targetUid: string, plan: 'free' | 'pro'): Promise<void> {
  const path = `users/${targetUid}`;
  try {
    await updateDoc(doc(db, 'users', targetUid), {
      plan,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function loadCloudPicks(uid: string): Promise<Pick[]> {
  const path = `users/${uid}/picks`;
  try {
    const q = query(collection(db, path), where('ownerId', '==', uid), limit(200));
    const snap = await getDocs(q);
    const picks: Pick[] = [];
    for (const d of snap.docs) {
      const data = d.data();
      if (!data.analysis || typeof data.analysis !== 'object') continue;
      picks.push({
        id: d.id,
        analysis: data.analysis as Pick['analysis'],
        threshold: typeof data.threshold === 'number' ? data.threshold : 0.85,
        usedGapFill: Boolean(data.usedGapFill),
        ...(typeof data.odds === 'number' ? { odds: data.odds } : {}),
        ...(typeof data.closingOdds === 'number' ? { closingOdds: data.closingOdds } : {}),
        ...(typeof data.stake === 'number' ? { stake: data.stake } : {}),
        ...(typeof data.fairOdds === 'number' ? { fairOdds: data.fairOdds } : {}),
        ...(data.result === 'won' || data.result === 'lost' || data.result === 'void'
          ? { result: data.result }
          : {}),
        ...(typeof data.settledAt === 'string' ? { settledAt: data.settledAt } : {}),
        ...(data.live && typeof data.live === 'object' ? { live: data.live as Pick['live'] } : {}),
      });
    }
    return picks;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

function pickDocPayload(uid: string, pick: Pick, pickId: string) {
  const cleanAnalysis = stripUndefined(pick.analysis);
  const payload: Record<string, unknown> = {
    ownerId: uid,
    pickId,
    threshold: Math.min(1, Math.max(0, Number.isFinite(pick.threshold) ? pick.threshold : 0.85)),
    usedGapFill: Boolean(pick.usedGapFill),
    analysis: cleanAnalysis,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  const odds = clampNum(pick.odds, 1.01, 1000);
  if (odds !== undefined) payload.odds = odds;
  const closingOdds = clampNum(pick.closingOdds, 1.01, 1000);
  if (closingOdds !== undefined) payload.closingOdds = closingOdds;
  const stake = clampNum(pick.stake, 0.01, 1_000_000);
  if (stake !== undefined) payload.stake = stake;
  const fairOdds = clampNum(pick.fairOdds, 1.01, 1000);
  if (fairOdds !== undefined) payload.fairOdds = fairOdds;
  if (pick.result === 'won' || pick.result === 'lost' || pick.result === 'void') {
    payload.result = pick.result;
  }
  if (typeof pick.settledAt === 'string' && pick.settledAt) {
    payload.settledAt = pick.settledAt.slice(0, 40);
  }
  if (pick.live && typeof pick.live === 'object') {
    payload.live = stripUndefined(pick.live);
  }
  return payload;
}

export async function saveCloudPick(uid: string, pick: Pick): Promise<string> {
  const pickId = sanitizeId(pick.id);
  const path = `users/${uid}/picks/${pickId}`;
  try {
    await setDoc(doc(db, 'users', uid, 'picks', pickId), pickDocPayload(uid, pick, pickId));
    return pickId;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateCloudPick(uid: string, pickIdRaw: string, patch: Partial<Pick>): Promise<void> {
  const pickId = sanitizeId(pickIdRaw);
  const path = `users/${uid}/picks/${pickId}`;
  const out: Record<string, unknown> = { updatedAt: serverTimestamp() };
  if ('odds' in patch) {
    const o = clampNum(patch.odds, 1.01, 1000);
    out.odds = o !== undefined ? o : deleteField();
  }
  if ('closingOdds' in patch) {
    const c = clampNum(patch.closingOdds, 1.01, 1000);
    out.closingOdds = c !== undefined ? c : deleteField();
  }
  if ('stake' in patch) {
    const s = clampNum(patch.stake, 0.01, 1_000_000);
    out.stake = s !== undefined ? s : deleteField();
  }
  if ('fairOdds' in patch) {
    const f = clampNum(patch.fairOdds, 1.01, 1000);
    out.fairOdds = f !== undefined ? f : deleteField();
  }
  if ('result' in patch) {
    if (patch.result === 'won' || patch.result === 'lost' || patch.result === 'void') {
      out.result = patch.result;
    } else {
      out.result = deleteField();
    }
  }
  if ('settledAt' in patch) {
    out.settledAt =
      typeof patch.settledAt === 'string' && patch.settledAt
        ? patch.settledAt.slice(0, 40)
        : deleteField();
  }
  try {
    await updateDoc(doc(db, 'users', uid, 'picks', pickId), out);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteCloudPick(uid: string, pickIdRaw: string): Promise<void> {
  const pickId = sanitizeId(pickIdRaw);
  const path = `users/${uid}/picks/${pickId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'picks', pickId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function loadCloudSlip(uid: string): Promise<SlipLeg[] | null> {
  const path = `users/${uid}/slip/current`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'slip', 'current'));
    if (!snap.exists()) return null;
    const legs = snap.data().legs;
    if (!Array.isArray(legs)) return [];
    return legs
      .filter(
        (l): l is SlipLeg =>
          Boolean(l) &&
          typeof l.id === 'string' &&
          typeof l.match === 'string' &&
          typeof l.label === 'string' &&
          typeof l.probability === 'number'
      )
      .slice(0, 30);
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveCloudSlip(uid: string, legs: SlipLeg[]): Promise<void> {
  const path = `users/${uid}/slip/current`;
  const clean = legs.slice(0, 30).map((l) => ({
    id: String(l.id).slice(0, 300),
    match: String(l.match).slice(0, 160),
    label: String(l.label).slice(0, 200),
    probability: Math.min(1, Math.max(0, Number.isFinite(l.probability) ? l.probability : 0.5)),
  }));
  try {
    const ref = doc(db, 'users', uid, 'slip', 'current');
    const snap = await getDoc(ref);
    if (snap.exists()) {
      await updateDoc(ref, { legs: clean, updatedAt: serverTimestamp() });
    } else {
      await setDoc(ref, { ownerId: uid, legs: clean, updatedAt: serverTimestamp() });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function loadCloudSettings(uid: string): Promise<CloudSettings | null> {
  const path = `users/${uid}/settings/preferences`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'settings', 'preferences'));
    if (!snap.exists()) return null;
    const d = snap.data();
    if (!d.allowed || typeof d.allowed !== 'object') return null;
    return {
      allowed: d.allowed as AllowedLines,
      maxPct: typeof d.maxPct === 'number' ? d.maxPct : 100,
      ...(typeof d.defaultLeague === 'string' ? { defaultLeague: d.defaultLeague } : {}),
      ...(typeof d.bankroll === 'number' ? { bankroll: d.bankroll } : {}),
      ...(typeof d.unitSize === 'number' ? { unitSize: d.unitSize } : {}),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveCloudSettings(uid: string, s: CloudSettings): Promise<void> {
  const path = `users/${uid}/settings/preferences`;
  const range = (r: { overMin: number; overMax: number; underMin: number; underMax: number }) => ({
    overMin: Math.min(20, Math.max(0, Number(r.overMin) || 0)),
    overMax: Math.min(20, Math.max(0, Number(r.overMax) || 0)),
    underMin: Math.min(20, Math.max(0, Number(r.underMin) || 0)),
    underMax: Math.min(20, Math.max(0, Number(r.underMax) || 0)),
  });
  const allowed = {
    goals: range(s.allowed.goals),
    firsthalf: range(s.allowed.firsthalf),
    secondhalf: range(s.allowed.secondhalf),
    corners: range(s.allowed.corners),
    cards: range(s.allowed.cards),
  };
  const payload: Record<string, unknown> = {
    allowed,
    maxPct: Math.min(100, Math.max(50, Number(s.maxPct) || 100)),
    updatedAt: serverTimestamp(),
  };
  if (typeof s.defaultLeague === 'string') payload.defaultLeague = s.defaultLeague.slice(0, 40);
  const b = clampNum(s.bankroll, 0, 10_000_000);
  const u = clampNum(s.unitSize, 0, 1_000_000);
  if (b !== undefined) payload.bankroll = b;
  if (u !== undefined) payload.unitSize = u;
  try {
    const ref = doc(db, 'users', uid, 'settings', 'preferences');
    const snap = await getDoc(ref);
    if (snap.exists()) {
      await updateDoc(ref, payload);
    } else {
      await setDoc(ref, { ownerId: uid, ...payload });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function loadCloudMonitored(uid: string): Promise<MonitoredGame[]> {
  const path = `users/${uid}/monitored`;
  try {
    const q = query(collection(db, path), where('ownerId', '==', uid), limit(100));
    const snap = await getDocs(q);
    const items: MonitoredGame[] = [];
    for (const d of snap.docs) {
      const data = d.data();
      if (
        typeof data.competitionId !== 'string' ||
        typeof data.home !== 'string' ||
        typeof data.away !== 'string' ||
        typeof data.match !== 'string' ||
        typeof data.label !== 'string' ||
        typeof data.probability !== 'number'
      ) continue;
      items.push({
        id: d.id,
        competitionId: data.competitionId,
        ...(typeof data.competitionName === 'string' ? { competitionName: data.competitionName } : {}),
        home: data.home,
        away: data.away,
        match: data.match,
        kickoff: typeof data.kickoff === 'string' ? data.kickoff : '',
        label: data.label,
        probability: data.probability,
        ...(typeof data.fairOdds === 'number' ? { fairOdds: data.fairOdds } : {}),
        ...(typeof data.bookOdds === 'number' ? { bookOdds: data.bookOdds } : {}),
        ...(typeof data.market === 'string' ? { market: data.market } : {}),
        ...(typeof data.side === 'string' ? { side: data.side } : {}),
        ...(typeof data.line === 'number' ? { line: data.line } : {}),
        ...(typeof data.ticketId === 'string' && data.ticketId ? { ticketId: data.ticketId } : {}),
        ...(typeof data.ticketTitle === 'string' && data.ticketTitle ? { ticketTitle: data.ticketTitle } : {}),
        ...(typeof data.ticketOdds === 'number' ? { ticketOdds: data.ticketOdds } : {}),
        ...(typeof data.ticketProb === 'number' ? { ticketProb: data.ticketProb } : {}),
        ...(data.isLive === true ? { isLive: true } : {}),
        addedAt: typeof data.addedAt === 'number' ? data.addedAt : Date.now(),
      });
    }
    return items.sort((a, b) => b.addedAt - a.addedAt);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveCloudMonitored(uid: string, g: MonitoredGame): Promise<void> {
  const gameId = sanitizeId(g.id);
  const path = `users/${uid}/monitored/${gameId}`;
  const payload: Record<string, unknown> = {
    ownerId: uid,
    gameId,
    competitionId: String(g.competitionId).slice(0, 64),
    home: String(g.home).slice(0, 100),
    away: String(g.away).slice(0, 100),
    match: String(g.match).slice(0, 210),
    kickoff: String(g.kickoff || '').slice(0, 40),
    label: String(g.label).slice(0, 200),
    probability: Math.min(1, Math.max(0, Number.isFinite(g.probability) ? g.probability : 0.5)),
    addedAt: Number.isFinite(g.addedAt) ? Math.min(9999999999999, Math.max(0, g.addedAt)) : Date.now(),
    createdAt: serverTimestamp(),
  };
  if (typeof g.competitionName === 'string' && g.competitionName) {
    payload.competitionName = g.competitionName.slice(0, 120);
  }
  const fairOdds = clampNum(g.fairOdds, 1.01, 1000);
  if (fairOdds !== undefined) payload.fairOdds = fairOdds;
  const bookOdds = clampNum(g.bookOdds, 1.01, 1000);
  if (bookOdds !== undefined) payload.bookOdds = bookOdds;
  if (typeof g.market === 'string' && g.market) payload.market = g.market.slice(0, 40);
  if (typeof g.side === 'string' && g.side) payload.side = g.side.slice(0, 20);
  const line = clampNum(g.line, -50, 50);
  if (line !== undefined) payload.line = line;
  if (typeof g.ticketId === 'string' && g.ticketId) {
    const cleanTicketId = g.ticketId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 128);
    if (SAFE_ID_RE.test(cleanTicketId)) payload.ticketId = cleanTicketId;
  }
  if (typeof g.ticketTitle === 'string' && g.ticketTitle) {
    payload.ticketTitle = g.ticketTitle.slice(0, 80);
  }
  const ticketOdds = clampNum(g.ticketOdds, 1.01, 100000);
  if (ticketOdds !== undefined) payload.ticketOdds = ticketOdds;
  const ticketProb = clampNum(g.ticketProb, 0, 1);
  if (ticketProb !== undefined) payload.ticketProb = ticketProb;
  if (g.isLive === true) payload.isLive = true;

  try {
    await setDoc(doc(db, 'users', uid, 'monitored', gameId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function deleteCloudMonitored(uid: string, gameIdRaw: string): Promise<void> {
  const gameId = sanitizeId(gameIdRaw);
  const path = `users/${uid}/monitored/${gameId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'monitored', gameId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export interface SharedResultRecord extends SettledLegFact {
  resultId: string;
  label: string;
  settledAt?: string;
}

export async function listSharedLessons(maxItems = 80): Promise<LossLesson[]> {
  try {
    const snap = await getDocs(query(collection(db, 'sharedLessons'), limit(maxItems)));
    const out: LossLesson[] = [];
    for (const d of snap.docs) {
      const x = d.data();
      if (typeof x.lesson !== 'string' || typeof x.home !== 'string' || typeof x.away !== 'string') continue;
      out.push({
        id: String(x.lessonId ?? d.id),
        outcome: x.outcome === 'won' ? 'won' : 'lost',
        home: String(x.home),
        away: String(x.away),
        match: String(x.match ?? `${x.home} vs ${x.away}`),
        competitionId: String(x.competitionId ?? 'unknown'),
        market: String(x.market ?? ''),
        side: String(x.side ?? ''),
        ...(typeof x.line === 'number' ? { line: x.line } : {}),
        label: String(x.label ?? ''),
        summary: String(x.summary ?? ''),
        causeType: String(x.causeType ?? 'variance') as LossLesson['causeType'],
        hiddenFactors: Array.isArray(x.hiddenFactors) ? x.hiddenFactors.filter((v): v is string => typeof v === 'string').slice(0, 4) : [],
        lesson: String(x.lesson),
        appliesTo: (x.appliesTo === 'market' || x.appliesTo === 'league_market' || x.appliesTo === 'team' || x.appliesTo === 'general') ? x.appliesTo : 'market',
        sources: Array.isArray(x.sources) ? x.sources.filter((v): v is string => typeof v === 'string').slice(0, 3) : [],
        checkedAt: String(x.checkedAt ?? ''),
        active: true,
        shared: true,
      });
    }
    return out.sort((a, b) => (b.checkedAt ?? '').localeCompare(a.checkedAt ?? ''));
  } catch {
    return [];
  }
}

export async function publishSharedLesson(uid: string, lesson: LossLesson): Promise<boolean> {
  const lessonId = sanitizeId(lesson.id);
  const payload: Record<string, unknown> = {
    lessonId,
    ownerId: uid,
    outcome: lesson.outcome === 'won' ? 'won' : 'lost',
    home: String(lesson.home).slice(0, 100),
    away: String(lesson.away).slice(0, 100),
    match: String(lesson.match).slice(0, 210),
    competitionId: String(lesson.competitionId || 'unknown').slice(0, 64),
    market: String(lesson.market).slice(0, 40),
    side: String(lesson.side).slice(0, 20),
    label: String(lesson.label).slice(0, 200),
    summary: String(lesson.summary).slice(0, 260),
    causeType: String(lesson.causeType).slice(0, 40),
    hiddenFactors: lesson.hiddenFactors.map((s) => String(s).slice(0, 160)).slice(0, 4),
    lesson: String(lesson.lesson).slice(0, 200),
    appliesTo: lesson.appliesTo,
    sources: lesson.sources.filter((u) => /^https?:\/\//i.test(u)).slice(0, 3),
    checkedAt: String(lesson.checkedAt || new Date().toISOString()).slice(0, 40),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  const line = clampNum(lesson.line, -50, 50);
  if (line !== undefined) payload.line = line;
  try {
    await setDoc(doc(db, 'sharedLessons', lessonId), payload);
    return true;
  } catch {
    return false;
  }
}

export async function listSharedResults(maxItems = 400): Promise<SharedResultRecord[]> {
  try {
    const snap = await getDocs(query(collection(db, 'sharedResults'), limit(maxItems)));
    const out: SharedResultRecord[] = [];
    for (const d of snap.docs) {
      const x = d.data();
      const prob = typeof x.probability === 'number' ? x.probability : NaN;
      if (!Number.isFinite(prob) || prob <= 0 || prob >= 1) continue;
      if (x.outcome !== 'won' && x.outcome !== 'lost') continue;
      out.push({
        resultId: String(x.resultId ?? d.id),
        matchKey: String(x.matchKey ?? ''),
        matchLabel: String(x.matchLabel ?? ''),
        competitionId: String(x.competitionId ?? 'unknown'),
        market: String(x.market ?? ''),
        side: String(x.side ?? ''),
        ...(typeof x.line === 'number' ? { line: x.line } : {}),
        probability: prob,
        result: x.outcome,
        source: 'ticket',
        ...(x.origin === 'live' || x.origin === 'prematch' ? { origin: x.origin } : {}),
        label: String(x.label ?? ''),
        ...(typeof x.settledAt === 'string' && x.settledAt ? { settledAt: x.settledAt } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export async function publishSharedResult(
  uid: string,
  item: {
    outcome: 'won' | 'lost';
    competitionId: string;
    market: string;
    side: string;
    line?: number;
    probability: number;
    matchKey: string;
    matchLabel: string;
    label: string;
    origin?: 'prematch' | 'live';
    settledAt?: string;
  },
): Promise<boolean> {
  if (!Number.isFinite(item.probability) || item.probability <= 0 || item.probability >= 1) return false;
  const lineKey = item.line !== undefined ? String(item.line).replace('.', 'p') : 'x';
  const resultId = sanitizeId(`sr-${uid.slice(0, 12)}-${item.matchKey}-${item.market}-${item.side}-${lineKey}`);
  const payload: Record<string, unknown> = {
    resultId,
    ownerId: uid,
    outcome: item.outcome,
    competitionId: String(item.competitionId || 'unknown').slice(0, 64),
    market: String(item.market).slice(0, 40),
    side: String(item.side).slice(0, 20),
    probability: item.probability,
    matchKey: String(item.matchKey).slice(0, 210),
    matchLabel: String(item.matchLabel).slice(0, 210),
    label: String(item.label).slice(0, 200),
    createdAt: serverTimestamp(),
  };
  const line = clampNum(item.line, -50, 50);
  if (line !== undefined) payload.line = line;
  if (item.origin === 'live' || item.origin === 'prematch') payload.origin = item.origin;
  if (item.settledAt) payload.settledAt = String(item.settledAt).slice(0, 40);
  try {
    await setDoc(doc(db, 'sharedResults', resultId), payload);
    return true;
  } catch {
    return false;
  }
}
