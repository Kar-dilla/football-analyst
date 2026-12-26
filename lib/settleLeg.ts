import type { DailyLeg } from '@/lib/dailySlips';
import type { ScoreboardResult } from '@/lib/livefeed';

export type LegStatus = 'won' | 'lost' | 'void' | 'live' | 'pending' | 'unknown';

export interface LegOutcome {
  status: LegStatus;
  score?: string;
  minute?: number | null;
  detail?: string;
  badge: string;
}

export const resultKey = (leg: Pick<DailyLeg, 'competitionId' | 'home' | 'away' | 'label'>): string =>
  `${leg.competitionId}|${leg.home}|${leg.away}|${leg.label}`.trim().toLowerCase();

function gradeOverUnder(total: number, side: string | undefined, line: number | undefined): 'won' | 'lost' | 'void' | null {
  if (typeof line !== 'number' || !Number.isFinite(line)) return null;
  if (side !== 'over' && side !== 'under') return null;
  if (Math.abs(total - line) < 1e-9) return 'void';
  return side === 'over' ? (total > line ? 'won' : 'lost') : total < line ? 'won' : 'lost';
}

function gradeOutcome(h: number, a: number, side: string | undefined): 'won' | 'lost' | null {
  switch (side) {
    case '1':
      return h > a ? 'won' : 'lost';
    case 'X':
      return h === a ? 'won' : 'lost';
    case '2':
      return a > h ? 'won' : 'lost';
    case '1X':
      return h >= a ? 'won' : 'lost';
    case 'X2':
      return a >= h ? 'won' : 'lost';
    case '12':
      return h !== a ? 'won' : 'lost';
    default:
      return null;
  }
}

function inferSpec(leg: DailyLeg): { market?: string; side?: string; line?: number } {
  if (leg.market && leg.side) return { market: leg.market, side: leg.side, line: leg.line };
  const s = (leg.label || '').trim();
  if (/^draw$/i.test(s)) return { market: '1x2', side: 'X' };
  const btts = /^both teams to score:\s*(yes|no)$/i.exec(s);
  if (btts) return { market: 'btts', side: btts[1].toLowerCase() };
  const halfOu = /^(1st|2nd)\s+half\s+(over|under)\s+(\d+(?:\.\d+)?)\s+goals?$/i.exec(s);
  if (halfOu) {
    return {
      market: halfOu[1].toLowerCase() === '1st' ? 'fh_goals_ou' : 'sh_goals_ou',
      side: halfOu[2].toLowerCase(),
      line: Number(halfOu[3]),
    };
  }
  const ou = /^(over|under)\s+(\d+(?:\.\d+)?)\s+(goals?|corners?|cards?)$/i.exec(s);
  if (ou) {
    const unit = ou[3].toLowerCase();
    const market = unit.startsWith('corner') ? 'corners_ou' : unit.startsWith('card') ? 'cards_ou' : 'goals_ou';
    return { market, side: ou[1].toLowerCase(), line: Number(ou[2]) };
  }
  return { market: leg.market, side: leg.side, line: leg.line };
}

function badgeFor(status: 'won' | 'lost' | 'void'): string {
  return status === 'won' ? 'Won' : status === 'lost' ? 'Lost' : 'Void';
}

export function gradeLeg(leg: DailyLeg, match: ScoreboardResult): LegOutcome {
  const score = `${match.homeGoals}-${match.awayGoals}`;

  if (match.state === 'pre') {
    return { status: 'pending', badge: 'Upcoming' };
  }

  if (match.state === 'in') {
    const min = match.minute ? `${match.minute}'` : '';
    return {
      status: 'live',
      score,
      minute: match.minute,
      detail: min ? `${min} ${score}` : score,
      badge: min ? `Live ${min} · ${score}` : `Live · ${score}`,
    };
  }

  // Match finished (post)
  if (/postpon|cancel|abandon|suspend/i.test(match.statusDetail)) {
    return { status: 'void', badge: 'Void', detail: match.statusDetail };
  }

  const totalGoals = match.homeGoals + match.awayGoals;
  const spec = inferSpec(leg);
  const { market, side, line } = spec;

  const ft = `FT ${score}`;
  const htStr = match.htHome !== null && match.htAway !== null ? `HT ${match.htHome}-${match.htAway}` : '';
  const shHome = match.htHome !== null ? match.homeGoals - match.htHome : null;
  const shAway = match.htAway !== null ? match.awayGoals - match.htAway : null;
  const shStr = shHome !== null && shAway !== null ? `2H ${shHome}-${shAway}` : '';

  let verdict: 'won' | 'lost' | 'void' | null = null;
  let detail = ft;

  switch (market) {
    case '1x2':
    case 'double_chance':
      verdict = gradeOutcome(match.homeGoals, match.awayGoals, side);
      break;
    case 'goals_ou':
      verdict = gradeOverUnder(totalGoals, side, line);
      detail = `${ft} (${totalGoals} goals)`;
      break;
    case 'btts': {
      const both = match.homeGoals > 0 && match.awayGoals > 0;
      if (side === 'yes') verdict = both ? 'won' : 'lost';
      else if (side === 'no') verdict = !both ? 'won' : 'lost';
      break;
    }
    case 'handicap': {
      // App convention: line is the HOME team's handicap; away side '2' uses -line.
      if (typeof line === 'number' && Number.isFinite(line)) {
        if (side === '1') {
          const diff = match.homeGoals + line - match.awayGoals;
          verdict = Math.abs(diff) < 1e-9 ? 'void' : diff > 0 ? 'won' : 'lost';
        } else if (side === '2') {
          const diff = match.awayGoals - line - match.homeGoals;
          verdict = Math.abs(diff) < 1e-9 ? 'void' : diff > 0 ? 'won' : 'lost';
        }
      }
      break;
    }
    case 'fh_goals_ou': {
      if (match.htHome !== null && match.htAway !== null) {
        const fhTotal = match.htHome + match.htAway;
        verdict = gradeOverUnder(fhTotal, side, line);
        detail = `${htStr} · ${ft}`;
      }
      break;
    }
    case 'sh_goals_ou': {
      if (shHome !== null && shAway !== null) {
        const shTotal = shHome + shAway;
        verdict = gradeOverUnder(shTotal, side, line);
        detail = `${shStr} · ${ft}`;
      }
      break;
    }
    case 'fh_double_chance': {
      if (match.htHome !== null && match.htAway !== null) {
        verdict = gradeOutcome(match.htHome, match.htAway, side);
        detail = `${htStr} · ${ft}`;
      }
      break;
    }
    case 'sh_double_chance': {
      if (shHome !== null && shAway !== null) {
        verdict = gradeOutcome(shHome, shAway, side);
        detail = `${shStr} · ${ft}`;
      }
      break;
    }
    case 'corners_ou': {
      if (match.totalCorners !== null) {
        verdict = gradeOverUnder(match.totalCorners, side, line);
        detail = `${match.totalCorners} corners · ${ft}`;
      } else {
        detail = `${ft} · no corner count`;
      }
      break;
    }
    case 'cards_ou': {
      if (match.totalCards !== null) {
        verdict = gradeOverUnder(match.totalCards, side, line);
        detail = `${match.totalCards} cards · ${ft}`;
      } else {
        detail = `${ft} · no card count`;
      }
      break;
    }
    case 'home_goals_ou':
      verdict = gradeOverUnder(match.homeGoals, side, line);
      detail = `${ft} (${match.home} ${match.homeGoals})`;
      break;
    case 'away_goals_ou':
      verdict = gradeOverUnder(match.awayGoals, side, line);
      detail = `${ft} (${match.away} ${match.awayGoals})`;
      break;
    case 'home_fh_goals_ou':
      if (match.htHome !== null) {
        verdict = gradeOverUnder(match.htHome, side, line);
        detail = `${htStr} · ${ft}`;
      }
      break;
    case 'away_fh_goals_ou':
      if (match.htAway !== null) {
        verdict = gradeOverUnder(match.htAway, side, line);
        detail = `${htStr} · ${ft}`;
      }
      break;
    case 'home_sh_goals_ou':
      if (shHome !== null) {
        verdict = gradeOverUnder(shHome, side, line);
        detail = `${shStr} · ${ft}`;
      }
      break;
    case 'away_sh_goals_ou':
      if (shAway !== null) {
        verdict = gradeOverUnder(shAway, side, line);
        detail = `${shStr} · ${ft}`;
      }
      break;
    case 'home_yellows_ou':
      if (typeof match.homeYellows === 'number') {
        verdict = gradeOverUnder(match.homeYellows, side, line);
        detail = `${match.home} ${match.homeYellows}Y · ${ft}`;
      } else {
        detail = `${ft} · no yellow card count`;
      }
      break;
    case 'away_yellows_ou':
      if (typeof match.awayYellows === 'number') {
        verdict = gradeOverUnder(match.awayYellows, side, line);
        detail = `${match.away} ${match.awayYellows}Y · ${ft}`;
      } else {
        detail = `${ft} · no yellow card count`;
      }
      break;
    case 'home_corners_ou':
      if (typeof match.homeCorners === 'number') {
        verdict = gradeOverUnder(match.homeCorners, side, line);
        detail = `${match.home} ${match.homeCorners} corners · ${ft}`;
      } else {
        detail = `${ft} · no corner count`;
      }
      break;
    case 'away_corners_ou':
      if (typeof match.awayCorners === 'number') {
        verdict = gradeOverUnder(match.awayCorners, side, line);
        detail = `${match.away} ${match.awayCorners} corners · ${ft}`;
      } else {
        detail = `${ft} · no corner count`;
      }
      break;
    default:
      break;
  }

  if (verdict) {
    return { status: verdict, score, detail, badge: badgeFor(verdict) };
  }

  return { status: 'unknown', score, detail, badge: ft };
}
