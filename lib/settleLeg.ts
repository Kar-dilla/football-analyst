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
  const lo = s.toLowerCase();
  const home = (leg.home || '').trim().toLowerCase();
  const away = (leg.away || '').trim().toLowerCase();

  if (/^draw$/i.test(s)) return { market: '1x2', side: 'X' };
  const winM = /^(.+?)\s+to\s+win$/i.exec(s);
  if (winM) {
    const t = winM[1].trim().toLowerCase();
    if (home && t === home) return { market: '1x2', side: '1' };
    if (away && t === away) return { market: '1x2', side: '2' };
  }

  // Half double chance: "Racing Genk or draw (1st half)" / "Lommel SK or draw (2nd half)"
  const hDc = /^(.+?)\s+or\s+draw\s*\((1st|2nd)\s+half\)$/i.exec(s);
  if (hDc) {
    const t = hDc[1].trim().toLowerCase();
    const market = hDc[2].toLowerCase() === '1st' ? 'fh_double_chance' : 'sh_double_chance';
    if (home && (t === home || home.includes(t) || t.includes(home))) return { market, side: '1X' };
    if (away && (t === away || away.includes(t) || t.includes(away))) return { market, side: 'X2' };
  }
  const hDcRev = /^draw\s+or\s+(.+?)\s*\((1st|2nd)\s+half\)$/i.exec(s);
  if (hDcRev) {
    const t = hDcRev[1].trim().toLowerCase();
    const market = hDcRev[2].toLowerCase() === '1st' ? 'fh_double_chance' : 'sh_double_chance';
    if (home && (t === home || home.includes(t) || t.includes(home))) return { market, side: '1X' };
    if (away && (t === away || away.includes(t) || t.includes(away))) return { market, side: 'X2' };
  }

  // Full-match double chance: "Home or draw", "Draw or Away", "Home or Away (no draw)"
  const dcOrDraw = /^(.+?)\s+or\s+draw$/i.exec(s);
  if (dcOrDraw) {
    const t = dcOrDraw[1].trim().toLowerCase();
    if (home && (t === home || home.includes(t) || t.includes(home))) return { market: 'double_chance', side: '1X' };
    if (away && (t === away || away.includes(t) || t.includes(away))) return { market: 'double_chance', side: 'X2' };
  }
  const dcDrawOr = /^draw\s+or\s+(.+)$/i.exec(s);
  if (dcDrawOr) {
    const t = dcDrawOr[1].trim().toLowerCase();
    if (home && (t === home || home.includes(t) || t.includes(home))) return { market: 'double_chance', side: '1X' };
    if (away && (t === away || away.includes(t) || t.includes(away))) return { market: 'double_chance', side: 'X2' };
  }
  if (/\bno\s+draw\b/i.test(lo) || (home && away && lo === `${home} or ${away}`)) {
    return { market: 'double_chance', side: '12' };
  }

  // Handicap: "Arsenal -1.5" / "Chelsea +1.5" (app stores HOME team's line; away side negates line)
  const hcap = /^(.+?)\s+([+-]\d+(?:\.\d+)?)$/.exec(s);
  if (hcap) {
    const t = hcap[1].trim().toLowerCase();
    const val = Number(hcap[2]);
    if (Number.isFinite(val)) {
      if (home && (t === home || home.includes(t) || t.includes(home))) return { market: 'handicap', side: '1', line: val };
      if (away && (t === away || away.includes(t) || t.includes(away))) return { market: 'handicap', side: '2', line: -val };
    }
  }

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

  // Team props: "Home 1st half over 0.5 goals", "Home over 1.5 goals", "Home over 3.5 corners", "Home over 1.5 yellow cards"
  const teamHalfOu = /^(.+?)\s+(1st|2nd)\s+half\s+(over|under)\s+(\d+(?:\.\d+)?)\s+goals?$/i.exec(s);
  if (teamHalfOu) {
    const t = teamHalfOu[1].trim().toLowerCase();
    const isH = home && (t === home || home.includes(t) || t.includes(home));
    const isA = away && (t === away || away.includes(t) || t.includes(away));
    if (isH || isA) {
      const half = teamHalfOu[2].toLowerCase() === '1st' ? 'fh' : 'sh';
      return { market: `${isH ? 'home' : 'away'}_${half}_goals_ou`, side: teamHalfOu[3].toLowerCase(), line: Number(teamHalfOu[4]) };
    }
  }
  const teamOu = /^(.+?)\s+(over|under)\s+(\d+(?:\.\d+)?)\s+(goals?|corners?|yellows?|yellow cards?)$/i.exec(s);
  if (teamOu) {
    const t = teamOu[1].trim().toLowerCase();
    const isH = home && (t === home || home.includes(t) || t.includes(home));
    const isA = away && (t === away || away.includes(t) || t.includes(away));
    if (isH || isA) {
      const unit = teamOu[4].toLowerCase();
      const suffix = unit.startsWith('corner') ? 'corners_ou' : unit.startsWith('yellow') ? 'yellows_ou' : 'goals_ou';
      return { market: `${isH ? 'home' : 'away'}_${suffix}`, side: teamOu[2].toLowerCase(), line: Number(teamOu[3]) };
    }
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
      } else if (totalGoals === 0) {
        verdict = gradeOverUnder(0, side, line);
        detail = `HT 0-0 · ${ft}`;
      } else if (typeof line === 'number' && Number.isFinite(line)) {
        if (side === 'over' && totalGoals <= line) { verdict = 'lost'; detail = `${ft} (max ${totalGoals} 1H goals)`; }
        else if (side === 'under' && totalGoals < line) { verdict = 'won'; detail = `${ft} (max ${totalGoals} 1H goals)`; }
        else detail = `${ft} · no HT score`;
      }
      break;
    }
    case 'sh_goals_ou': {
      if (shHome !== null && shAway !== null) {
        const shTotal = shHome + shAway;
        verdict = gradeOverUnder(shTotal, side, line);
        detail = `${shStr} · ${ft}`;
      } else if (totalGoals === 0) {
        verdict = gradeOverUnder(0, side, line);
        detail = `2H 0-0 · ${ft}`;
      } else if (typeof line === 'number' && Number.isFinite(line)) {
        if (side === 'over' && totalGoals <= line) { verdict = 'lost'; detail = `${ft} (max ${totalGoals} 2H goals)`; }
        else if (side === 'under' && totalGoals < line) { verdict = 'won'; detail = `${ft} (max ${totalGoals} 2H goals)`; }
        else detail = `${ft} · no HT score`;
      }
      break;
    }
    case 'fh_double_chance': {
      if (match.htHome !== null && match.htAway !== null) {
        verdict = gradeOutcome(match.htHome, match.htAway, side);
        detail = `${htStr} · ${ft}`;
      } else if (match.homeGoals === 0 && match.awayGoals === 0) {
        verdict = gradeOutcome(0, 0, side);
        detail = `HT 0-0 · ${ft}`;
      } else if (side === '1X' && match.awayGoals === 0) {
        verdict = 'won';
        detail = `${ft} (away scored 0)`;
      } else if (side === 'X2' && match.homeGoals === 0) {
        verdict = 'won';
        detail = `${ft} (home scored 0)`;
      } else {
        detail = `${ft} · no HT score`;
      }
      break;
    }
    case 'sh_double_chance': {
      if (shHome !== null && shAway !== null) {
        verdict = gradeOutcome(shHome, shAway, side);
        detail = `${shStr} · ${ft}`;
      } else if (match.homeGoals === 0 && match.awayGoals === 0) {
        verdict = gradeOutcome(0, 0, side);
        detail = `2H 0-0 · ${ft}`;
      } else if (side === '1X' && match.awayGoals === 0) {
        verdict = 'won';
        detail = `${ft} (away scored 0)`;
      } else if (side === 'X2' && match.homeGoals === 0) {
        verdict = 'won';
        detail = `${ft} (home scored 0)`;
      } else {
        detail = `${ft} · no HT score`;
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
      } else if (typeof line === 'number' && Number.isFinite(line)) {
        if (match.homeGoals === 0) { verdict = gradeOverUnder(0, side, line); detail = `${ft} (${match.home} 0)`; }
        else if (side === 'over' && match.homeGoals <= line) { verdict = 'lost'; detail = `${ft}`; }
        else if (side === 'under' && match.homeGoals < line) { verdict = 'won'; detail = `${ft}`; }
        else detail = `${ft} · no HT score`;
      }
      break;
    case 'away_fh_goals_ou':
      if (match.htAway !== null) {
        verdict = gradeOverUnder(match.htAway, side, line);
        detail = `${htStr} · ${ft}`;
      } else if (typeof line === 'number' && Number.isFinite(line)) {
        if (match.awayGoals === 0) { verdict = gradeOverUnder(0, side, line); detail = `${ft} (${match.away} 0)`; }
        else if (side === 'over' && match.awayGoals <= line) { verdict = 'lost'; detail = `${ft}`; }
        else if (side === 'under' && match.awayGoals < line) { verdict = 'won'; detail = `${ft}`; }
        else detail = `${ft} · no HT score`;
      }
      break;
    case 'home_sh_goals_ou':
      if (shHome !== null) {
        verdict = gradeOverUnder(shHome, side, line);
        detail = `${shStr} · ${ft}`;
      } else if (typeof line === 'number' && Number.isFinite(line)) {
        if (match.homeGoals === 0) { verdict = gradeOverUnder(0, side, line); detail = `${ft} (${match.home} 0)`; }
        else if (side === 'over' && match.homeGoals <= line) { verdict = 'lost'; detail = `${ft}`; }
        else if (side === 'under' && match.homeGoals < line) { verdict = 'won'; detail = `${ft}`; }
        else detail = `${ft} · no HT score`;
      }
      break;
    case 'away_sh_goals_ou':
      if (shAway !== null) {
        verdict = gradeOverUnder(shAway, side, line);
        detail = `${shStr} · ${ft}`;
      } else if (typeof line === 'number' && Number.isFinite(line)) {
        if (match.awayGoals === 0) { verdict = gradeOverUnder(0, side, line); detail = `${ft} (${match.away} 0)`; }
        else if (side === 'over' && match.awayGoals <= line) { verdict = 'lost'; detail = `${ft}`; }
        else if (side === 'under' && match.awayGoals < line) { verdict = 'won'; detail = `${ft}`; }
        else detail = `${ft} · no HT score`;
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
