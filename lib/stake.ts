// Conservative fractional Kelly & flat-unit stake sizing helper.

export interface BankrollPrefs {
  bankroll?: number;
  unitSize?: number;
}

export interface StakeSuggestion {
  edgePct: number;          // (p * odds - 1) * 100
  kellyPct: number;         // capped fractional Kelly % of bankroll (0..3)
  kellyAmount: number | null;
  flatUnit: number | null;
  positiveEdge: boolean;
  text: string;
}

const DEFAULT_KELLY_SCALE = 0.25; // quarter Kelly
const MAX_PCT_SINGLE = 0.03;      // 3% max per single
const MAX_PCT_LONGSHOT = 0.015;   // 1.5% max when odds >= 4.00 (high variance / multi-leg)

export function suggestStake(
  probability: number,
  odds: number,
  prefs: BankrollPrefs = {},
  kellyScale = DEFAULT_KELLY_SCALE,
): StakeSuggestion {
  const p = Number.isFinite(probability) ? Math.min(0.999, Math.max(0.001, probability)) : 0;
  const o = Number.isFinite(odds) && odds >= 1.01 ? odds : 0;
  const bankroll = typeof prefs.bankroll === 'number' && Number.isFinite(prefs.bankroll) && prefs.bankroll > 0
    ? prefs.bankroll
    : undefined;
  const flatUnit = typeof prefs.unitSize === 'number' && Number.isFinite(prefs.unitSize) && prefs.unitSize > 0
    ? Math.round(prefs.unitSize * 100) / 100
    : bankroll !== undefined
      ? Math.round(bankroll * 0.01 * 100) / 100
      : null;

  if (p <= 0 || o <= 1.0) {
    return { edgePct: 0, kellyPct: 0, kellyAmount: null, flatUnit, positiveEdge: false, text: 'No valid odds' };
  }

  const b = o - 1;
  const q = 1 - p;
  const ev = p * o - 1;
  const edgePct = Math.round(ev * 1000) / 10;

  if (ev <= 0) {
    return {
      edgePct,
      kellyPct: 0,
      kellyAmount: bankroll !== undefined ? 0 : null,
      flatUnit,
      positiveEdge: false,
      text: `No +EV (${edgePct.toFixed(1)}%) — skip or keep minimal`,
    };
  }

  const fullKelly = (b * p - q) / b;
  const cap = o >= 4 ? MAX_PCT_LONGSHOT : MAX_PCT_SINGLE;
  const frac = Math.min(cap, Math.max(0, fullKelly * kellyScale));
  const kellyPct = Math.round(frac * 1000) / 10;
  const kellyAmount = bankroll !== undefined ? Math.round(bankroll * frac * 100) / 100 : null;

  const amtStr = kellyAmount !== null ? ` (${formatAmt(kellyAmount)})` : '';
  const flatStr = flatUnit !== null ? ` · Flat ${formatAmt(flatUnit)}` : '';
  return {
    edgePct,
    kellyPct,
    kellyAmount,
    flatUnit,
    positiveEdge: true,
    text: `1/4 Kelly: ${kellyPct.toFixed(1)}%${amtStr}${flatStr}`,
  };
}

export function formatAmt(n: number): string {
  return n >= 100 ? n.toFixed(0) : n.toFixed(2);
}
