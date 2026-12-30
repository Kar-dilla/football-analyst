import { getCompetition } from '@/lib/registry';
import { parseQuery } from '@/lib/parse';
import { getOrSet } from '@/lib/cache';
import { sameTeam, loadTeamStats, loadTeamStatsAnywhere, loadLeagueAvg, loadReferee, loadStrengths, loadFixtureReferee, loadMatchesPanel } from '@/lib/sources/csv';
import { loadIntlTeamStats, loadIntlLeagueAvg } from '@/lib/sources/intl';
import { getFixtures, getTable } from '@/lib/sources/fd';
import { getLineupsAndInjuries, getRecentEvents } from '@/lib/sources/apifootball';
import { tavilySearch } from '@/lib/sources/tavily';
import { hasGeminiKey, searchMatchContextWithGemini } from '@/lib/gemini';
import type { MatchSearchContext } from '@/lib/gemini';
import { goalsModel } from '@/lib/models/goals';
import { halvesModel } from '@/lib/models/halves';
import { cornersCardsModel } from '@/lib/models/cornersCards';
import { timingModel } from '@/lib/models/timing';
import { subsModel } from '@/lib/models/subs';
import { extraModel } from '@/lib/models/extra';
import { teamPropsModel, TEAM_PROP_MARKETS } from '@/lib/models/teamProps';
import { safestLine as pickSafestLine } from '@/lib/ladder';
import { computeFlags } from '@/lib/flags';
import { buildNeeds } from '@/lib/needs';
import { adjust } from '@/lib/ai';
import type { Analysis, BaseResult, Competition, Flag, GapFacts, LadderRow, MarketKind, MatchData, ParsedQuery, TeamStats } from '@/lib/types';

type Events = { goalMinutes: number[]; fhSubRate: number } | null;
type Fetched = { data: MatchData; statsComp: Competition };

const wantsEvents = (m: MarketKind) => m === 'window_goals' || m === 'fh_subs';
const withEvents = (s: TeamStats | null, e: Events): TeamStats | null =>
  s && e ? { ...s, goalMinutes: e.goalMinutes, fhSubRate: e.fhSubRate } : s;
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const dayOf = (iso: string) => (Number.isNaN(Date.parse(iso)) ? '' : new Date(iso).toISOString().slice(0, 10));

async function fetchMatch(query: ParsedQuery, competition: Competition, skipNews = false): Promise<Fetched> {
  const { home: h, away: a } = query;
  const missing: string[] = [];
  const national = competition.type === 'national';
  let home: TeamStats | null;
  let away: TeamStats | null;
  let leagueAvg: MatchData['leagueAvg'] | null;
  let statsComp = competition;
  if (national) {
    [home, away, leagueAvg] = await Promise.all([loadIntlTeamStats(h), loadIntlTeamStats(a), loadIntlLeagueAvg()]);
    if (!home) throw new Error('NO_DATA: could not find ' + h + ' in the international results data');
    if (!away) throw new Error('NO_DATA: could not find ' + a + ' in the international results data');
    if (!leagueAvg) throw new Error('NO_DATA: international results data is unavailable');
  } else if (competition.csvPath) {
    [home, away, leagueAvg] = await Promise.all([loadTeamStats(competition, h), loadTeamStats(competition, a), loadLeagueAvg(competition)]);
    if (!home) home = (await loadTeamStatsAnywhere(h))?.stats ?? null;
    if (!away) away = (await loadTeamStatsAnywhere(a))?.stats ?? null;
  } else {
    const [hr, ar] = await Promise.all([loadTeamStatsAnywhere(h), loadTeamStatsAnywhere(a)]);
    home = hr?.stats ?? null;
    away = ar?.stats ?? null;
    if (hr) statsComp = hr.competition;
    leagueAvg = hr ? await loadLeagueAvg(hr.competition) : null;
  }
  const ev = !national && wantsEvents(query.market);
  const wantTable = !national && (competition.tier === 'A' || competition.tier === 'B');
  const wantFx = !national || !!competition.fdCode;
  const wantStr = competition.type === 'club' && !!competition.csvPath;
  const wantRef = competition.type === 'club' && !!competition.csvPath && !competition.csvPath.startsWith('new/');
  const [fxH, fxA, table, news, lu, evH, evA, str, refName] = await Promise.all([
    wantFx ? getFixtures(competition, h) : Promise.resolve(null),
    wantFx ? getFixtures(competition, a) : Promise.resolve(null),
    wantTable ? getTable(competition) : Promise.resolve(null),
    // skipNews: no Tavily/lineups call at all during fast bulk scan; Stage 2 & Analyze fetch full news + lineups
    skipNews ? Promise.resolve([] as Awaited<ReturnType<typeof tavilySearch>>) : tavilySearch(`${h} vs ${a} team news injuries predicted lineup`),
    skipNews ? Promise.resolve(null) : getLineupsAndInjuries({ home: h, away: a }),
    ev ? getRecentEvents(h) : Promise.resolve(null),
    ev ? getRecentEvents(a) : Promise.resolve(null),
    wantStr && home && away ? loadStrengths(competition, home.name, away.name) : Promise.resolve(null),
    wantRef ? loadFixtureReferee(competition, home?.name ?? h, away?.name ?? a) : Promise.resolve(null),
  ]);
  const referee = refName ? await loadReferee(statsComp, refName) : null;
  if (!home) missing.push('home stats', 'No stats found for ' + h);
  if (!away) missing.push('away stats', 'No stats found for ' + a);
  if (!leagueAvg) missing.push('league averages');
  if (wantFx && (!fxH || !fxA)) missing.push('fixtures');
  if (wantTable && !table) missing.push('table');
  if (!lu) missing.push('injuries/lineups');
  if (ev && (!evH || !evA)) missing.push('recent events');
  if (!home || !away || !leagueAvg) {
    if (!competition.csvPath) {
      const notes = missing.filter((m) => m.startsWith('No stats found for'));
      throw new Error('NO_DATA: no stats source for ' + competition.name + ' (teams not found in the supported leagues)' + (notes.length ? '. ' + notes.join('; ') : ''));
    }
    throw new Error('NO_DATA: ' + missing.join('; '));
  }
  // both teams have fixture data but no shared upcoming day -> any news is probably about a past match
  const today = new Date().toISOString().slice(0, 10);
  const upcoming = (xs: string[]) => xs.map(dayOf).filter((d) => d >= today);
  const noSharedUpcoming = !!(fxH && fxA && fxH.length > 0 && fxA.length > 0 && !upcoming(fxA).some((d) => upcoming(fxH).includes(d)));

  const needLineups = !lu || (lu.injuries.length === 0 && lu.expectedLineup.length === 0);
  let geminiCtx: MatchSearchContext | null = null;
  if (!skipNews && !noSharedUpcoming && hasGeminiKey() && (news.length === 0 || (wantRef && !refName) || needLineups)) {
    geminiCtx = await searchMatchContextWithGemini(home.name, away.name, competition.name, {
      needNews: news.length === 0,
      needReferee: wantRef && !refName,
      needLineups,
    });
  }

  let resolvedRef = referee;
  const fallbackRefName = !refName ? geminiCtx?.referee ?? null : null;
  if (!resolvedRef && fallbackRefName) {
    resolvedRef = await loadReferee(statsComp, fallbackRefName);
  }

  let newsOut = news.length > 0 ? news : (geminiCtx?.news ?? []);
  const dedupe = (primary: string[], secondary: string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const s of [...primary, ...secondary]) {
      const k = s.trim().toLowerCase();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(s);
    }
    return out;
  };
  const mergedInjuries = noSharedUpcoming
    ? []
    : dedupe(lu?.injuries ?? [], geminiCtx?.injuries ?? []);
  // Keep API-Football confirmed XIs untouched; only use Gemini predicted/confirmed XIs when API-Football returned none.
  const mergedLineups = noSharedUpcoming
    ? []
    : (lu?.expectedLineup?.length ? lu.expectedLineup : (geminiCtx?.expectedLineup ?? []));
  if (noSharedUpcoming) {
    missing.push('No scheduled match between these teams in the next 14 days; any news found may be outdated');
    newsOut = [];
  }
  const lateNews = fallbackRefName && !resolvedRef ? [`Appointed referee: ${fallbackRefName}`] : [];
  const hasGap = !!lu || mergedInjuries.length > 0 || mergedLineups.length > 0 || lateNews.length > 0;
  const pos = (t: string) => table?.rows.find((r) => sameTeam(r.team, t))?.pos;
  const [hp, ap] = [pos(h), pos(a)];
  const data: MatchData = {
    query, competition, home: withEvents(home, evH), away: withEvents(away, evA), leagueAvg, referee: resolvedRef,
    fixtureDates: { home: fxH ?? [], away: fxA ?? [] },
    table: table && hp !== undefined && ap !== undefined ? { homePos: hp, awayPos: ap, size: table.size } : undefined,
    news: newsOut,
    // weather: '' only satisfies the GapFacts type; an auto-fetched gap has no weather
    gap: hasGap ? { injuries: mergedInjuries, expectedLineup: mergedLineups, weather: '', lateNews } : undefined,
    missing,
  };
  if (str) data.strengths = str;
  return { data, statsComp };
}

// MatchData for one query (15-min cache per match). Used by analyze(), bestPicks() and livePicks().
// statsComp (where referee data lives) is parked in a WeakMap so analyze() can still load referees.
// opts.skipNews: no news search; cached under its own ':nonews' key so it never mixes with the with-news cache.
const statsCompOf = new WeakMap<MatchData, Competition>();
export async function loadMatchData(query: ParsedQuery, competition: Competition, opts?: { skipNews?: boolean }): Promise<MatchData> {
  const market = query.market;
  const skipNews = opts?.skipNews === true;
  // ':ev' stops an events-less cache entry from serving window_goals / fh_subs
  const key = `match:${competition.id}:${query.home}|${query.away}${wantsEvents(market) ? ':ev' : ''}${skipNews ? ':nonews' : ''}`.toLowerCase();
  const { data: cached, statsComp } = await getOrSet<Fetched>(key, 15 * 60 * 1000, () => fetchMatch(query, competition, skipNews));
  // current query overrides the cached one (market differs per request); copy missing so the cache is never mutated
  const data: MatchData = { ...cached, query, gap: cached.gap, missing: [...cached.missing] };
  statsCompOf.set(data, statsComp);
  return data;
}

// Note: lib/label.ts is not part of this change. If it needs the handicap / half double-chance markets, it falls back to query.raw.
function runModel(data: MatchData): BaseResult | null {
  switch (data.query.market) {
    case 'goals_ou': case 'btts': case '1x2': case 'double_chance': return goalsModel(data);
    case 'fh_goals_ou': case 'sh_goals_ou': return halvesModel(data);
    case 'corners_ou': case 'cards_ou': return cornersCardsModel(data);
    case 'window_goals': return timingModel(data);
    case 'fh_subs': return subsModel(data);
    case 'handicap': case 'fh_double_chance': case 'sh_double_chance': return extraModel(data);
    default: return TEAM_PROP_MARKETS.has(data.query.market) ? teamPropsModel(data) : null;
  }
}

export async function analyze(raw: string, threshold: number, gap?: GapFacts, competitionId?: string, presetQuery?: ParsedQuery, lessons?: string[]): Promise<Analysis> {
  const query = presetQuery ? { ...presetQuery } : await parseQuery(raw);
  const forced = competitionId ? getCompetition(competitionId) : null;
  if (forced) query.competitionId = forced.id;
  const competition = getCompetition(query.competitionId ?? '');
  if (!competition) throw new Error('LEAGUE_NOT_FOUND');
  const market = query.market;
  const national = competition.type === 'national';
  if (national && !['goals_ou', 'btts', '1x2', 'double_chance', 'handicap', 'home_goals_ou', 'away_goals_ou'].includes(market)) throw new Error('NO_DATA: national-team matches support goals, team goals, BTTS, 1X2 and double chance only');
  const validSides = ({ btts: ['yes', 'no'], '1x2': ['1', 'X', '2'], double_chance: ['1X', 'X2', '12'], handicap: ['1', '2'], fh_double_chance: ['1X', 'X2'], sh_double_chance: ['1X', 'X2'] } as Record<string, string[]>)[market];
  if (validSides && !validSides.includes(query.side ?? '')) throw new Error('NO_DATA: this market needs a side, e.g. "France 1X double chance", "France to win" or "both teams to score yes"');
  if (competition.csvPath?.startsWith('new/') && ['fh_goals_ou', 'sh_goals_ou', 'corners_ou', 'cards_ou', 'fh_double_chance', 'sh_double_chance', 'home_fh_goals_ou', 'away_fh_goals_ou', 'home_sh_goals_ou', 'away_sh_goals_ou', 'home_yellows_ou', 'away_yellows_ou', 'home_corners_ou', 'away_corners_ou'].includes(market)) throw new Error('NO_DATA: only goals, team goals, early-goal and sub markets are available for ' + competition.name);
  const data = await loadMatchData(query, competition);
  if (gap) data.gap = gap;
  if (gap?.referee) {
    data.referee = await loadReferee(statsCompOf.get(data) ?? competition, gap.referee);
    if (!data.referee) data.missing.push('referee');
  } else if (!data.referee) {
    const name = await loadFixtureReferee(competition, data.query.home, data.query.away);
    if (name) data.referee = await loadReferee(statsCompOf.get(data) ?? competition, name);
  }
  const base = runModel(data);
  if (!base) throw new Error('NO_DATA: not enough data for this market (' + market + '). Corners and cards need a league with full stats; early-goal and first-half-sub markets need API-Football data for the current season.');
  const flags: Flag[] = [...computeFlags(data)];
  for (const item of gap?.injuries ?? []) flags.push({ key: 'injury', label: item, impact: 'down', source: 'user' });
  for (const item of gap?.lateNews ?? []) flags.push({ key: 'news', label: item, impact: 'neutral', source: 'user' });
  const ai = await adjust(data, base, flags, lessons);
  // shift every row of the chosen side by the AI delta so ladder, safe and safestLine agree with the headline probability
  const side = query.side;
  const delta = ai.probability - base.probability;
  let outBase = base;
  let line: number | undefined;
  let evidence = ai.evidence;
  if (base.ladder && (side === 'over' || side === 'under')) {
    const ladder: LadderRow[] = base.ladder.map((row) => {
      const p = r4(Math.min(0.99, Math.max(0.01, row[side] + delta)));
      return side === 'over' ? { line: row.line, over: p, under: r4(1 - p) } : { line: row.line, over: r4(1 - p), under: p };
    });
    outBase = { ...base, ladder };
    line = pickSafestLine(ladder, threshold, side);
    if (delta !== 0) evidence = [...ai.evidence, 'Ladder shifted by the AI adjustment (' + (delta * 100).toFixed(1) + ' pts)'];
  }
  if (national) evidence = [...evidence.slice(0, 4), 'National-team model: recent results weighted by opponent strength (Elo); home advantage not modelled'];
  const analysis: Analysis = {
    query, tier: competition.tier, base: outBase,
    probability: ai.probability, probLow: ai.probLow, probHigh: ai.probHigh, confidence: ai.confidence,
    drivers: ai.drivers, tailRisks: ai.tailRisks, evidence, gaps: ai.gaps,
    safe: ai.probability >= threshold, safestLine: line, flags, needs: buildNeeds(data),
    sources: data.news.slice(0, 5), createdAt: new Date().toISOString(),
  };
  // display-only matches / H2H panel; any failure just leaves analysis.matches undefined
  if (!national) {
    try {
      const m = await loadMatchesPanel(statsCompOf.get(data) ?? competition, query.home, query.away);
      if (m) analysis.matches = m;
    } catch {
      // the panel is optional context
    }
  }
  return analysis;
}
