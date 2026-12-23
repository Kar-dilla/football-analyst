// Logit temperature calibration fitted against historical closing odds and actual outcomes.
import type { FitResult } from '@/lib/models/strengths';
import { scoreGrid } from '@/lib/models/poisson';

export interface CalibrationRow {
  home: string;
  away: string;
  hg: number;
  ag: number;
  w: number;
  closeH?: number;
  closeD?: number;
  closeA?: number;
}

const MIN_CALIB_TEMP = 0.65;
const MAX_CALIB_TEMP = 1.08;
const DEFAULT_TEMP = 1.0;

const clampProb = (p: number) => Math.min(0.999, Math.max(0.001, p));

export function calibrateProb(p: number, temp?: number): number {
  if (!Number.isFinite(p)) return p;
  if (typeof temp !== 'number' || !Number.isFinite(temp) || Math.abs(temp - 1) < 0.005) {
    return Math.min(1, Math.max(0, p));
  }
  const t = Math.min(MAX_CALIB_TEMP, Math.max(MIN_CALIB_TEMP, temp));
  const c = clampProb(p);
  const logit = Math.log(c / (1 - c));
  const scaled = 1 / (1 + Math.exp(-logit * t));
  return Math.min(1, Math.max(0, scaled));
}

function devig3(h?: number, d?: number, a?: number): [number, number, number] | null {
  if (
    typeof h !== 'number' || typeof d !== 'number' || typeof a !== 'number' ||
    !Number.isFinite(h) || !Number.isFinite(d) || !Number.isFinite(a) ||
    h < 1.02 || d < 1.02 || a < 1.02
  ) {
    return null;
  }
  const s = 1 / h + 1 / d + 1 / a;
  if (!(s > 0.95 && s < 1.3)) return null;
  return [(1 / h) / s, (1 / d) / s, (1 / a) / s];
}

function model1x2(lh: number, la: number): [number, number, number] {
  const g = scoreGrid(lh, la, 8);
  let hw = 0;
  let dr = 0;
  let aw = 0;
  for (let h = 0; h < g.length; h++) {
    for (let a = 0; a < g[h].length; a++) {
      if (h > a) hw += g[h][a];
      else if (h === a) dr += g[h][a];
      else aw += g[h][a];
    }
  }
  const tot = hw + dr + aw;
  return tot > 0 ? [hw / tot, dr / tot, aw / tot] : [1 / 3, 1 / 3, 1 / 3];
}

function tempScale3(probs: [number, number, number], t: number): [number, number, number] {
  const l = probs.map((p) => Math.log(clampProb(p)) * t);
  const m = Math.max(l[0], l[1], l[2]);
  const e0 = Math.exp(l[0] - m);
  const e1 = Math.exp(l[1] - m);
  const e2 = Math.exp(l[2] - m);
  const s = e0 + e1 + e2;
  return [e0 / s, e1 / s, e2 / s];
}

// Fit a gentle temperature scaler per league by minimizing weighted cross-entropy against
// de-vigged Pinnacle/market closing probabilities (when present) and actual outcomes.
// Using closing odds as soft targets drastically cuts noise compared to raw W/D/L alone.
export function fitCalibrationTemp(fit: FitResult, rows: CalibrationRow[]): number {
  if (!rows || rows.length < 100) return DEFAULT_TEMP;
  const sh = Math.sqrt(fit.homeAdv);
  const samples: { probs: [number, number, number]; target: [number, number, number]; w: number }[] = [];

  for (const r of rows) {
    const ha = fit.att.get(r.home);
    const hd = fit.def.get(r.home);
    const aa = fit.att.get(r.away);
    const ad = fit.def.get(r.away);
    if (ha === undefined || hd === undefined || aa === undefined || ad === undefined) continue;
    const lh = fit.mu * sh * ha * ad;
    const la = (fit.mu / sh) * aa * hd;
    if (!Number.isFinite(lh) || !Number.isFinite(la) || lh < 0 || la < 0) continue;

    const probs = model1x2(lh, la);
    const outcome: [number, number, number] =
      r.hg > r.ag ? [1, 0, 0] : r.hg === r.ag ? [0, 1, 0] : [0, 0, 1];
    const close = devig3(r.closeH, r.closeD, r.closeA);
    // Blend 70% de-vigged closing line + 30% actual result when closing odds exist (lower variance)
    const target: [number, number, number] = close
      ? [
          0.7 * close[0] + 0.3 * outcome[0],
          0.7 * close[1] + 0.3 * outcome[1],
          0.7 * close[2] + 0.3 * outcome[2],
        ]
      : outcome;
    samples.push({ probs, target, w: Math.max(0.05, r.w) });
  }

  if (samples.length < 80) return DEFAULT_TEMP;

  let bestT = DEFAULT_TEMP;
  let bestLoss = Infinity;
  for (let t = MIN_CALIB_TEMP; t <= MAX_CALIB_TEMP + 1e-9; t += 0.02) {
    const tc = Math.round(t * 100) / 100;
    let loss = 0;
    let wSum = 0;
    for (const s of samples) {
      const q = tempScale3(s.probs, tc);
      const ce =
        -(s.target[0] * Math.log(clampProb(q[0])) +
          s.target[1] * Math.log(clampProb(q[1])) +
          s.target[2] * Math.log(clampProb(q[2])));
      loss += s.w * ce;
      wSum += s.w;
    }
    const avg = wSum > 0 ? loss / wSum : Infinity;
    // Tiny L2 pull toward 1.0 prevents drifting away from uncalibrated on small leagues
    const reg = avg + 0.008 * (tc - 1) * (tc - 1);
    if (reg < bestLoss) {
      bestLoss = reg;
      bestT = tc;
    }
  }
  return bestT;
}
