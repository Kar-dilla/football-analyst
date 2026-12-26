import type { BaseResult, MarketKind, MatchData, TeamStats } from '@/lib/types';
import { expectedGoals } from '@/lib/models/goals';
import { poissonOver } from '@/lib/models/poisson';

export interface PropLine {
  line: number;
  over: number;
  under: number;
  overOdds: number;
  underOdds: number;
}

export interface PropBlock {
  mean: number;
  lines: PropLine[];
}

export interface TeamPropSet {
  name: string;
  goalsFull: PropBlock;
  goalsFh: PropBlock | null;
  goalsSh: PropBlock | null;
  yellows: PropBlock | null;
  corners: PropBlock | null;
}

export interface TeamProps {
  home: TeamPropSet;
  away: TeamPropSet;
}

const GOAL_LINES = [0.5, 1.5, 2.5, 3.5];
const HALF_GOAL_LINES = [0.5, 1.5];
const YELLOW_LINES = [0.5, 1.5, 2.5, 3.5];
const CORNER_LINES = [2.5, 3.5, 4.5, 5.5, 6.5, 7.5];

const DEFAULT_FH_SHARE = 0.446;

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const r2 = (x: number): number => Math.round(x * 100) / 100;
const r4 = (x: number): number => Math.round(x * 10000) / 10000;
const fairOf = (p: number): number => (p > 0.001 ? Math.min(999, r2(1 / p)) : 999);

function mixProb(mean: number, line: number, spread: number): number {
  if (!(mean >= 0) || !Number.isFinite(mean)) return 0;
  if (spread <= 0) return clamp(poissonOver(mean, line), 0, 1);
  return clamp(
    0.25 * poissonOver(mean * (1 - spread), line)
      + 0.5 * poissonOver(mean, line)
      + 0.25 * poissonOver(mean * (1 + spread), line),
    0,
    1,
  );
}

function buildBlock(mean: number, lines: number[], spread: number): PropBlock {
  const safeMean = Math.max(0, mean);
  return {
    mean: r2(safeMean),
    lines: lines.map((line) => {
      const over = r4(mixProb(safeMean, line, spread));
      const under = r4(clamp(1 - over, 0, 1));
      return { line, over, under, overOdds: fairOf(over), underOdds: fairOf(under) };
    }),
  };
}

function fhShareOf(team: TeamStats, opp: TeamStats, leagueFhShare: number): number {
  const ownTot = team.gf > 0 ? clamp(team.fhGf / team.gf, 0.25, 0.65) : leagueFhShare;
  const oppTot = opp.ga > 0 ? clamp(opp.fhGa / opp.ga, 0.25, 0.65) : leagueFhShare;
  return clamp(0.5 * leagueFhShare + 0.25 * ownTot + 0.25 * oppTot, 0.30, 0.60);
}

function teamYellowMean(
  team: TeamStats,
  opp: TeamStats,
  data: MatchData,
): number | null {
  const lgYellows = data.leagueAvg.yellows;
  if (typeof lgYellows !== 'number' || !(lgYellows > 0)) return null;
  if (typeof team.yellowsFor !== 'number' || !Number.isFinite(team.yellowsFor)) return null;
  const oppDrawn = typeof opp.yellowsAgainst === 'number' && Number.isFinite(opp.yellowsAgainst)
    ? opp.yellowsAgainst
    : team.yellowsFor;
  const raw = (team.yellowsFor + oppDrawn) / 2;
  const lgPerTeam = lgYellows / 2;
  const minGames = Math.max(0, Math.min(team.games || 0, opp.games || 0));
  const wTeam = minGames / (minGames + 8);
  let mean = wTeam * raw + (1 - wTeam) * lgPerTeam;

  // Referee adjustment strictly using yellows/g vs league avg yellows/g
  const ref = data.referee;
  if (ref && typeof ref.yellowsPerGame === 'number' && Number.isFinite(ref.yellowsPerGame) && ref.yellowsPerGame > 0) {
    const rawRef = clamp(ref.yellowsPerGame / lgYellows, 0.75, 1.25);
    const wRef = Math.max(0, ref.games) / (Math.max(0, ref.games) + 10);
    mean *= 1 + (rawRef - 1) * wRef;
  }
  return Number.isFinite(mean) && mean > 0 ? mean : null;
}

function teamCornerMean(
  team: TeamStats,
  opp: TeamStats,
  leagueCorners: number,
): number | null {
  if (!(leagueCorners > 0)) return null;
  if (!(team.cornersFor > 0) && !(opp.cornersAgainst > 0)) return null;
  const raw = (team.cornersFor + opp.cornersAgainst) / 2;
  const lgPerTeam = leagueCorners / 2;
  const minGames = Math.max(0, Math.min(team.games || 0, opp.games || 0));
  const wTeam = minGames / (minGames + 8);
  const mean = wTeam * raw + (1 - wTeam) * lgPerTeam;
  return Number.isFinite(mean) && mean > 0 ? mean : null;
}

export function computeTeamProps(data: MatchData): TeamProps | null {
  const { home, away, leagueAvg, competition } = data;
  if (!home || !away) return null;
  const xg = expectedGoals(data);
  if (!xg) return null;

  const isClub = competition.type !== 'national' && !competition.csvPath?.startsWith('new/');
  const hasHalves = isClub && leagueAvg.goals > 0 && leagueAvg.fhGoals > 0
    && Number.isFinite(home.fhGf) && Number.isFinite(away.fhGf);
  const leagueFhShare = hasHalves ? clamp(leagueAvg.fhGoals / leagueAvg.goals, 0.30, 0.60) : DEFAULT_FH_SHARE;

  const buildSide = (team: TeamStats, opp: TeamStats, fullLambda: number): TeamPropSet => {
    const fhShare = hasHalves ? fhShareOf(team, opp, leagueFhShare) : DEFAULT_FH_SHARE;
    const fhLambda = fullLambda * fhShare;
    const shLambda = Math.max(0, fullLambda - fhLambda);
    const yMean = isClub ? teamYellowMean(team, opp, data) : null;
    const cMean = isClub ? teamCornerMean(team, opp, leagueAvg.corners) : null;

    return {
      name: team.name,
      goalsFull: buildBlock(fullLambda, GOAL_LINES, 0.2),
      goalsFh: hasHalves ? buildBlock(fhLambda, HALF_GOAL_LINES, 0.15) : null,
      goalsSh: hasHalves ? buildBlock(shLambda, HALF_GOAL_LINES, 0.15) : null,
      yellows: yMean !== null ? buildBlock(yMean, YELLOW_LINES, 0.25) : null,
      corners: cMean !== null ? buildBlock(cMean, CORNER_LINES, 0.2) : null,
    };
  };

  return {
    home: buildSide(home, away, xg.lh),
    away: buildSide(away, home, xg.la),
  };
}

export const TEAM_PROP_MARKETS: ReadonlySet<MarketKind> = new Set<MarketKind>([
  'home_goals_ou', 'away_goals_ou',
  'home_fh_goals_ou', 'away_fh_goals_ou',
  'home_sh_goals_ou', 'away_sh_goals_ou',
  'home_yellows_ou', 'away_yellows_ou',
  'home_corners_ou', 'away_corners_ou',
]);

export function teamPropsModel(data: MatchData): BaseResult | null {
  const { market, side, line } = data.query;
  if (!TEAM_PROP_MARKETS.has(market)) return null;
  if (side !== 'over' && side !== 'under') return null;
  if (typeof line !== 'number' || !Number.isFinite(line) || line < 0) return null;
  const props = computeTeamProps(data);
  if (!props || !data.home || !data.away) return null;

  const isHome = market.startsWith('home_');
  const set = isHome ? props.home : props.away;
  let block: PropBlock | null = null;
  let spread = 0.2;
  if (market.endsWith('_fh_goals_ou')) { block = set.goalsFh; spread = 0.15; }
  else if (market.endsWith('_sh_goals_ou')) { block = set.goalsSh; spread = 0.15; }
  else if (market.endsWith('_goals_ou')) { block = set.goalsFull; spread = 0.2; }
  else if (market.endsWith('_yellows_ou')) { block = set.yellows; spread = 0.25; }
  else if (market.endsWith('_corners_ou')) { block = set.corners; spread = 0.2; }

  if (!block) return null;
  const over = mixProb(block.mean, line, spread);
  const probability = side === 'over' ? over : clamp(1 - over, 0, 1);

  return {
    market,
    probability: r4(probability),
    ladder: block.lines.map((l) => ({ line: l.line, over: l.over, under: l.under })),
    method: 'poisson-team-props',
    sampleSize: Math.min(data.home.games, data.away.games),
  };
}
