import { getOrSet } from '@/lib/cache';
import { espnSlug } from '@/lib/espnSlug';
import { hasGeminiKey, investigateLossWithGemini } from '@/lib/gemini';
import type { LossAuditInput, LossCauseType, LossPostMortem } from '@/lib/gemini';
import { callJSON } from '@/lib/llm';
import { tavilySearch } from '@/lib/sources/tavily';

export type AuditSourceMode = 'gemini' | 'tavily_llm' | 'espn_stats' | 'stats_only';

export interface AuditTeamStats {
  name: string;
  goals: number;
  shots: number | null;
  shotsOnTarget: number | null;
  possession: number | null;
  fouls: number | null;
  corners: number | null;
  yellows: number | null;
  reds: number | null;
  saves: number | null;
  offsides: number | null;
  penGoals: number | null;
  penShots: number | null;
}

export interface MatchAuditFacts {
  eventId: string;
  espnUrl: string;
  date: string;
  home: AuditTeamStats;
  away: AuditTeamStats;
  htHome: number | null;
  htAway: number | null;
  venue: string | null;
  attendance: number | null;
  referee: string | null;
  redEvents: string[];
  lateGoals: string[];
  lateCards: string[];
  earlySubs: string[];
  ownGoals: string[];
  penEvents: string[];
  headline: string | null;
}

export interface RunMatchAuditInput extends LossAuditInput {
  competitionId?: string;
}

export interface RunMatchAuditResult {
  audit: LossPostMortem;
  sourceMode: AuditSourceMode;
  notice?: string;
}

const VALID_CAUSES = new Set<LossCauseType>([
  'variance', 'red_card', 'lineup_rotation', 'injury_in_game',
  'referee_lenient', 'referee_strict', 'tactical_tempo', 'weather_pitch',
  'late_swing', 'model_blindspot', 'repeatable_edge', 'lucky_variance',
  'lineup_advantage', 'referee_match', 'tactical_edge', 'anomalous_swing',
]);
const VALID_SCOPES = new Set<LossPostMortem['appliesTo']>(['market', 'league_market', 'team', 'general']);

const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

const normTeam = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\b(fc|cf|sc|ac|afc|club|united|utd|city|town|rovers|albion|wanderers|hotspur|athletic|sporting|real)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ').trim();

function teamMatches(a: string, b: string): boolean {
  const x = normTeam(a);
  const y = normTeam(b);
  if (!x || !y) return false;
  if (x === y || x.includes(y) || y.includes(x)) return true;
  const tx = new Set(x.split(' ').filter((w) => w.length >= 3));
  const ty = y.split(' ').filter((w) => w.length >= 3);
  return ty.some((w) => tx.has(w));
}

function parseClockMinute(clock: unknown): number | null {
  const s = String(clock ?? '').replace(/['’\s]/g, '');
  const m = /^(\d+)(?:\+(\d+))?/.exec(s);
  if (!m) return null;
  return Number(m[1]) + Number(m[2] ?? 0);
}

function ymdShift(isoOrDate: string | undefined, dayOffset: number): string {
  const base = isoOrDate ? Date.parse(isoOrDate) : Date.now();
  const d = Number.isFinite(base) ? new Date(base) : new Date();
  d.setUTCDate(d.getUTCDate() + dayOffset);
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

async function fetchJson(url: string): Promise<unknown> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6500);
  try {
    const res = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function mapBoxStats(teamName: string, goals: number, rawStats: unknown): AuditTeamStats {
  const by = new Map<string, number | null>();
  for (const x of arr(rawStats) as { name?: unknown; displayValue?: unknown }[]) {
    const k = str(x?.name);
    if (k && !by.has(k)) by.set(k, num(x?.displayValue));
  }
  return {
    name: teamName,
    goals,
    shots: by.get('totalShots') ?? null,
    shotsOnTarget: by.get('shotsOnTarget') ?? null,
    possession: by.get('possessionPct') ?? null,
    fouls: by.get('foulsCommitted') ?? null,
    corners: by.get('wonCorners') ?? null,
    yellows: by.get('yellowCards') ?? null,
    reds: by.get('redCards') ?? null,
    saves: by.get('saves') ?? null,
    offsides: by.get('offsides') ?? null,
    penGoals: by.get('penaltyKickGoals') ?? null,
    penShots: by.get('penaltyKickShots') ?? null,
  };
}

function parseHalftimeFromText(keyEvents: unknown[]): [number | null, number | null] {
  for (const raw of keyEvents) {
    const ev = raw as { type?: { text?: unknown }; text?: unknown };
    if (!/halftime/i.test(str(ev?.type?.text))) continue;
    const m = /(\d+)\s*,\s*[^0-9]+?(\d+)\s*\.?$/.exec(str(ev?.text));
    if (m) return [Number(m[1]), Number(m[2])];
  }
  return [null, null];
}

export async function fetchEspnMatchAuditFacts(
  home: string,
  away: string,
  competitionId?: string,
  settledAt?: string,
): Promise<MatchAuditFacts | null> {
  const slug = competitionId ? espnSlug(competitionId) : undefined;
  if (!slug) return null;

  const dates = Array.from(new Set([
    ymdShift(settledAt, 0),
    ymdShift(settledAt, -1),
    ymdShift(settledAt, -2),
    ymdShift(settledAt, 1),
  ]));

  let eventId = '';
  let evDate = '';
  let evHome = home;
  let evAway = away;
  let homeGoals = 0;
  let awayGoals = 0;
  let htHome: number | null = null;
  let htAway: number | null = null;

  for (const ymd of dates) {
    try {
      const board = await getOrSet<unknown>(`espn:${slug}:${ymd}`, 10 * 60_000, () =>
        fetchJson(`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard?dates=${ymd}`),
      ) as { events?: unknown };

      for (const raw of arr(board?.events)) {
        const ev = raw as {
          id?: unknown;
          date?: unknown;
          status?: { type?: { state?: unknown } };
          competitions?: unknown;
        };
        if (ev?.status?.type?.state !== 'post') continue;
        const comp = arr(ev.competitions)[0] as { competitors?: unknown } | undefined;
        const sides = arr(comp?.competitors) as {
          homeAway?: unknown;
          score?: unknown;
          linescores?: unknown;
          team?: { displayName?: unknown };
        }[];
        const h = sides.find((s) => s?.homeAway === 'home');
        const a = sides.find((s) => s?.homeAway === 'away');
        const hn = str(h?.team?.displayName);
        const an = str(a?.team?.displayName);
        if (!hn || !an) continue;
        const direct = teamMatches(hn, home) && teamMatches(an, away);
        const swapped = teamMatches(hn, away) && teamMatches(an, home);
        if (!direct && !swapped) continue;

        eventId = str(ev.id) || String(ev.id ?? '');
        evDate = str(ev.date).slice(0, 10);
        evHome = hn;
        evAway = an;
        homeGoals = num(h?.score) ?? 0;
        awayGoals = num(a?.score) ?? 0;
        const lsH = arr(h?.linescores)[0] as { value?: unknown; displayValue?: unknown } | undefined;
        const lsA = arr(a?.linescores)[0] as { value?: unknown; displayValue?: unknown } | undefined;
        htHome = num(lsH?.value ?? lsH?.displayValue);
        htAway = num(lsA?.value ?? lsA?.displayValue);
        break;
      }
      if (eventId) break;
    } catch {
      // try next date
    }
  }

  if (!eventId || !/^\d+$/.test(eventId)) return null;

  try {
    const sum = await getOrSet<unknown>(`espn:audit:${slug}:${eventId}`, 6 * 3_600_000, () =>
      fetchJson(`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/summary?event=${eventId}`),
    ) as {
      boxscore?: { teams?: unknown };
      gameInfo?: { venue?: { fullName?: unknown }; attendance?: unknown; officials?: unknown };
      header?: { competitions?: unknown };
      keyEvents?: unknown;
      article?: { headline?: unknown };
    };

    const bxTeams = arr(sum?.boxscore?.teams) as { team?: { displayName?: unknown }; statistics?: unknown }[];
    const hBox = bxTeams.find((t) => teamMatches(str(t?.team?.displayName), evHome)) ?? bxTeams[0];
    const aBox = bxTeams.find((t) => teamMatches(str(t?.team?.displayName), evAway)) ?? bxTeams[1];

    const keyEvents = arr(sum?.keyEvents);
    if (htHome === null || htAway === null) {
      const [pH, pA] = parseHalftimeFromText(keyEvents);
      if (pH !== null && pA !== null) { htHome = pH; htAway = pA; }
    }

    const redEvents: string[] = [];
    const lateGoals: string[] = [];
    const lateCards: string[] = [];
    const earlySubs: string[] = [];
    const ownGoals: string[] = [];
    const penEvents: string[] = [];

    for (const raw of keyEvents) {
      const ev = raw as {
        type?: { text?: unknown };
        clock?: { displayValue?: unknown };
        team?: { displayName?: unknown };
        text?: unknown;
      };
      const t = str(ev?.type?.text);
      const clockStr = str(ev?.clock?.displayValue);
      const min = parseClockMinute(clockStr);
      const team = str(ev?.team?.displayName);
      const txt = str(ev?.text);
      const tag = [clockStr, team].filter(Boolean).join(' ');

      if (/red card/i.test(t) || /second yellow/i.test(t)) {
        redEvents.push(`${tag || 'Match'}: ${t}`.slice(0, 90));
      } else if (/yellow card/i.test(t) && min !== null && min >= 80) {
        lateCards.push(`${clockStr} ${team}`.trim());
      } else if (/own goal/i.test(t)) {
        ownGoals.push(`${tag || 'Match'}: own goal`.slice(0, 90));
      } else if (/penalty/i.test(t) || /penalty/i.test(txt)) {
        if (/missed|saved|scored|goal/i.test(t) || /penalty/i.test(t)) {
          penEvents.push(`${tag || 'Match'}: ${t || 'penalty'}`.slice(0, 90));
        }
      } else if (/goal/i.test(t) && min !== null && min >= 80) {
        lateGoals.push(`${clockStr} ${team}`.trim());
      } else if (/substitution/i.test(t) && min !== null && min > 0 && min <= 35) {
        earlySubs.push(`${clockStr} ${team} early sub`.trim());
      }
    }

    const officials = arr(sum?.gameInfo?.officials) as { displayName?: unknown; fullName?: unknown }[];
    const headerComp = arr(sum?.header?.competitions)[0] as { officials?: unknown } | undefined;
    const hOfficials = arr(headerComp?.officials) as { displayName?: unknown; fullName?: unknown }[];
    const refObj = officials[0] ?? hOfficials[0];
    const referee = str(refObj?.displayName ?? refObj?.fullName) || null;

    return {
      eventId,
      espnUrl: `https://www.espn.com/soccer/match/_/gameId/${eventId}`,
      date: evDate,
      home: mapBoxStats(evHome, homeGoals, hBox?.statistics),
      away: mapBoxStats(evAway, awayGoals, aBox?.statistics),
      htHome,
      htAway,
      venue: str(sum?.gameInfo?.venue?.fullName) || null,
      attendance: num(sum?.gameInfo?.attendance),
      referee,
      redEvents: redEvents.slice(0, 4),
      lateGoals: lateGoals.slice(0, 4),
      lateCards: lateCards.slice(0, 6),
      earlySubs: earlySubs.slice(0, 3),
      ownGoals: ownGoals.slice(0, 3),
      penEvents: penEvents.slice(0, 3),
      headline: str(sum?.article?.headline) || null,
    };
  } catch {
    return null;
  }
}

export function formatAuditFactsForPrompt(f: MatchAuditFacts): string {
  const ht = f.htHome !== null && f.htAway !== null ? ` (HT ${f.htHome}-${f.htAway})` : '';
  const line = (label: string, a: number | null, b: number | null) =>
    a !== null && b !== null ? `${label}: ${a}-${b}` : '';
  const parts = [
    `Verified ESPN box score (${f.date || 'post-match'}): ${f.home.name} ${f.home.goals}-${f.away.goals} ${f.away.name}${ht}.`,
    [
      line('Shots', f.home.shots, f.away.shots),
      line('SOT', f.home.shotsOnTarget, f.away.shotsOnTarget),
      line('Possession%', f.home.possession, f.away.possession),
      line('Corners', f.home.corners, f.away.corners),
      line('Fouls', f.home.fouls, f.away.fouls),
      line('Yellows', f.home.yellows, f.away.yellows),
      line('Reds', f.home.reds, f.away.reds),
    ].filter(Boolean).join(' · '),
    f.referee ? `Referee: ${f.referee}.` : '',
    f.redEvents.length ? `Red cards: ${f.redEvents.join('; ')}.` : '',
    f.earlySubs.length ? `Early subs (<=35'): ${f.earlySubs.join('; ')}.` : '',
    f.lateGoals.length ? `Late goals (80'+): ${f.lateGoals.join('; ')}.` : '',
    f.ownGoals.length ? `Own goals: ${f.ownGoals.join('; ')}.` : '',
    f.penEvents.length ? `Penalties: ${f.penEvents.join('; ')}.` : '',
    f.venue ? `Venue: ${f.venue}.` : '',
  ];
  return parts.filter(Boolean).join(' ');
}

function add(a: number | null, b: number | null): number | null {
  return a !== null && b !== null ? a + b : null;
}

function clip(s: string, max: number): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, max);
}

export function analyzeMatchFactsDeterministically(
  input: RunMatchAuditInput,
  facts: MatchAuditFacts | null,
): LossPostMortem {
  const outcome: 'won' | 'lost' = input.outcome === 'won' ? 'won' : 'lost';
  const probPct = typeof input.modelProb === 'number' && Number.isFinite(input.modelProb)
    ? Math.round(input.modelProb * 100)
    : null;
  const missPct = probPct !== null ? Math.max(1, 100 - probPct) : null;
  const market = input.market || '';
  const side = input.side || '';

  if (!facts) {
    const isWin = outcome === 'won';
    return {
      outcome,
      summary: clip(
        isWin
          ? `Win logged for ${input.label}${probPct !== null ? ` (${probPct}% model est.)` : ''}. No post-match ESPN box score was available for this fixture.`
          : `Loss logged for ${input.label}${probPct !== null ? ` (${probPct}% model est., ~${missPct}% miss risk)` : ''}. No post-match ESPN box score was available for this fixture.`,
        255,
      ),
      causeType: isWin ? 'repeatable_edge' : 'variance',
      hiddenFactors: probPct !== null
        ? [isWin ? `Model priced this setup at ${probPct}%` : `Even at ${probPct}%, roughly 1 in ${Math.max(2, Math.round(100 / Math.max(1, missPct ?? 25)))} loses`]
        : [],
      lesson: clip(
        isWin
          ? `Keep tracking ${market} setups in ${input.competitionName} to confirm if this edge repeats over 20+ settled legs.`
          : `Don't overreact to one unverified ${market} loss; check if the same league/market misses repeatedly in Loss Guard.`,
        195,
      ),
      appliesTo: 'league_market',
      sources: [],
      checkedAt: new Date().toISOString(),
    };
  }

  const totalGoals = facts.home.goals + facts.away.goals;
  const totalCorners = add(facts.home.corners, facts.away.corners);
  const totalFouls = add(facts.home.fouls, facts.away.fouls);
  const totalYellows = add(facts.home.yellows, facts.away.yellows);
  const totalReds = add(facts.home.reds, facts.away.reds) ?? facts.redEvents.length;
  const totalCards = totalYellows !== null ? totalYellows + totalReds : null;
  const totalShots = add(facts.home.shots, facts.away.shots);
  const htStr = facts.htHome !== null && facts.htAway !== null ? ` (HT ${facts.htHome}-${facts.htAway})` : '';
  const scoreLine = `${facts.home.name} ${facts.home.goals}-${facts.away.goals} ${facts.away.name}${htStr}`;

  const factors: string[] = [];
  if (totalShots !== null && facts.home.shotsOnTarget !== null && facts.away.shotsOnTarget !== null) {
    factors.push(`Shots ${facts.home.shots}-${facts.away.shots} (SOT ${facts.home.shotsOnTarget}-${facts.away.shotsOnTarget})`);
  }
  if (facts.home.possession !== null && facts.away.possession !== null) {
    factors.push(`Possession ${Math.round(facts.home.possession)}%-${Math.round(facts.away.possession)}%`);
  }
  if (totalFouls !== null && totalCards !== null) {
    factors.push(`${totalFouls} fouls · ${totalCards} cards (${facts.home.yellows ?? 0}Y/${facts.away.yellows ?? 0}Y${totalReds ? `, ${totalReds}R` : ''})`);
  } else if (totalCorners !== null) {
    factors.push(`${totalCorners} corners (${facts.home.corners}-${facts.away.corners})`);
  }
  if (facts.redEvents.length > 0 && factors.length < 4) factors.push(facts.redEvents[0]);
  else if (facts.lateGoals.length > 0 && factors.length < 4) factors.push(`Late goal: ${facts.lateGoals.join(', ')}`);
  else if (facts.earlySubs.length > 0 && factors.length < 4) factors.push(facts.earlySubs[0]);
  else if (facts.ownGoals.length > 0 && factors.length < 4) factors.push(facts.ownGoals[0]);

  let causeType: LossCauseType = outcome === 'won' ? 'repeatable_edge' : 'variance';
  let summary = `${scoreLine}.`;
  let lesson = '';
  let appliesTo: LossPostMortem['appliesTo'] = 'league_market';

  const isCardMarket = /card|yellow/i.test(market);
  const isCornerMarket = /corner/i.test(market);
  const isGoalMarket = /goal|btts/i.test(market);

  const isExtremeOwnGoals = facts.ownGoals.length >= 2;
  const isRedPenLateCombo = totalReds > 0 && facts.penEvents.length > 0 && facts.lateGoals.length > 0;
  const isHugeSotInversion =
    facts.home.shotsOnTarget !== null &&
    facts.away.shotsOnTarget !== null &&
    ((facts.home.goals - facts.away.goals >= 2 && facts.away.shotsOnTarget - facts.home.shotsOnTarget >= 4) ||
      (facts.away.goals - facts.home.goals >= 2 && facts.home.shotsOnTarget - facts.away.shotsOnTarget >= 4));

  if (isExtremeOwnGoals || isRedPenLateCombo || isHugeSotInversion) {
    causeType = 'anomalous_swing';
    appliesTo = 'league_market';
    const why = isExtremeOwnGoals
      ? `${facts.ownGoals.length} own goals`
      : isRedPenLateCombo
        ? 'red card + penalty + late goal'
        : `score flipped sharply against SOT (${facts.home.shotsOnTarget}-${facts.away.shotsOnTarget})`;
    summary = `${scoreLine}. Unusual game anomaly (${why}) swung ${input.label}.`;
    lesson = outcome === 'won'
      ? `Win rode an unusual anomaly (${why}); don't raise confidence from outlier matches.`
      : `Unusual match anomaly (${why}) distorted this result — flag volatility in low-tier/cup fixtures, don't blame clean stats.`;
  } else if (totalReds > 0 && facts.redEvents.length > 0) {
    causeType = 'red_card';
    appliesTo = 'market';
    summary = `${scoreLine}. Match swung by red card (${facts.redEvents[0]}).`;
    lesson = outcome === 'won'
      ? `Win had red-card help; don't over-weight ${market} from this result alone.`
      : `Red card disrupted the normal game script; treat this ${market} miss as variance rather than a model bug.`;
  } else if (isCardMarket && totalCards !== null) {
    const foulsPerCard = totalFouls !== null && totalCards > 0 ? totalFouls / totalCards : null;
    if (outcome === 'lost' && side === 'over' && ((totalFouls !== null && totalFouls <= 18) || (foulsPerCard !== null && foulsPerCard >= 8))) {
      causeType = totalFouls !== null && totalFouls <= 18 ? 'tactical_tempo' : 'referee_lenient';
      appliesTo = 'team';
      summary = `${scoreLine}. Only ${totalCards} card(s) from ${totalFouls ?? 'unreported'} fouls — low-booking game.`;
      lesson = `Avoid Over cards when both teams project low fouls or the referee lets early challenges go.`;
    } else if (outcome === 'lost' && side === 'under' && (facts.lateCards.length >= 2 || totalCards >= 6)) {
      causeType = facts.lateCards.length >= 2 ? 'late_swing' : 'referee_strict';
      appliesTo = 'league_market';
      summary = `${scoreLine}. ${totalCards} cards (${facts.lateCards.length} in 80'+) pushed total over the line.`;
      lesson = `Watch for tight late game states and strict refs before taking Under cards.`;
    } else if (outcome === 'lost' && side === 'under' && (input.line === undefined || totalCards > input.line)) {
      causeType = (totalFouls ?? 0) >= 20 ? 'tactical_tempo' : 'referee_strict';
      appliesTo = 'league_market';
      summary = `${scoreLine}. ${totalCards} cards on ${totalFouls ?? 'unreported'} fouls pushed total over ${input.line ?? 'the line'}.`;
      lesson = `Be cautious with low Under card lines when foul counts sit around 20+ per match.`;
    } else if (outcome === 'lost' && side === 'over') {
      causeType = 'referee_lenient';
      appliesTo = 'league_market';
      summary = `${scoreLine}. Only ${totalCards} card(s) on ${totalFouls ?? 'unreported'} fouls stayed below ${input.line ?? 'the line'}.`;
      lesson = `Check recent team foul rates and referee booking tendencies before taking Over cards.`;
    } else if (outcome === 'won') {
      causeType = side === 'over' && (totalFouls ?? 0) >= 20 ? 'referee_match' : 'repeatable_edge';
      appliesTo = 'league_market';
      summary = `${scoreLine}. ${totalCards} card(s) on ${totalFouls ?? 'unreported'} fouls matched the ${input.label} read.`;
      lesson = `Card line aligned with foul volume — keep checking team fouls + referee average together.`;
    }
  } else if (isCornerMarket && totalCorners !== null) {
    if (outcome === 'lost' && side === 'over' && totalCorners <= (input.line ?? 9.5) - 2) {
      causeType = 'tactical_tempo';
      appliesTo = 'team';
      summary = `${scoreLine}. Only ${totalCorners} corners (${facts.home.corners}-${facts.away.corners}) on ${totalShots ?? '?'} shots.`;
      lesson = `Lower Over corners expectations when shot volume stalls or neither side pushes wide early.`;
    } else if (outcome === 'lost' && side === 'under' && totalCorners >= (input.line ?? 10.5) + 2) {
      causeType = 'tactical_tempo';
      appliesTo = 'team';
      summary = `${scoreLine}. ${totalCorners} corners (${facts.home.corners}-${facts.away.corners}) from sustained box pressure (${totalShots ?? '?'} shots).`;
      lesson = `Skip Under corners when a chasing favorite racks up high shot volume.`;
    } else if (outcome === 'won') {
      causeType = 'tactical_edge';
      appliesTo = 'league_market';
      summary = `${scoreLine}. ${totalCorners} corners (${facts.home.corners}-${facts.away.corners}) backed the ${input.label} read.`;
      lesson = `Corner read tracked real shot volume (${totalShots ?? '?'} shots) — keep pairing corners with attack intensity.`;
    }
  } else if (outcome === 'lost' && facts.earlySubs.length > 0) {
    causeType = 'injury_in_game';
    appliesTo = 'market';
    summary = `${scoreLine}. Early substitution (${facts.earlySubs[0]}) disrupted planned shape.`;
    lesson = `Early injury/tactical subs create unpredictability; don't downgrade this market on one disrupted match.`;
  } else if (facts.lateGoals.length > 0 && (isGoalMarket || /1x2|double_chance|handicap/i.test(market))) {
    causeType = outcome === 'won' ? 'lucky_variance' : 'late_swing';
    appliesTo = 'market';
    summary = `${scoreLine}. Late goal(s) at ${facts.lateGoals.join(', ')} decided the ${input.label} outcome.`;
    lesson = outcome === 'won'
      ? `Win relied on late 80'+ scoring; verify shots/SOT before trusting this setup at short odds.`
      : `Late 80'+ goal flipped the result — factor late-goal volatility into thin margins like 1.5/2.5 lines.`;
  } else if (facts.ownGoals.length > 0 && outcome === 'won') {
    causeType = 'lucky_variance';
    appliesTo = 'market';
    summary = `${scoreLine}. Own goal (${facts.ownGoals[0]}) boosted the winning result.`;
    lesson = `Own-goal help inflates results; treat this win cautiously before increasing confidence.`;
  } else if (facts.home.shotsOnTarget !== null && facts.away.shotsOnTarget !== null) {
    const sotH = facts.home.shotsOnTarget;
    const sotA = facts.away.shotsOnTarget;
    const totalSot = sotH + sotA;
    if (outcome === 'won') {
      const strongBacking =
        (side === '1' || side === '1X' ? sotH >= sotA : true) &&
        (side === '2' || side === 'X2' ? sotA >= sotH : true) &&
        (market === 'goals_ou' && side === 'over' ? totalSot >= 7 : true);
      causeType = strongBacking ? 'repeatable_edge' : 'lucky_variance';
      summary = `${scoreLine}. ${strongBacking ? 'Underlying shots/SOT supported' : 'Result outran shot share on'} ${input.label} (SOT ${sotH}-${sotA}).`;
      lesson = strongBacking
        ? `Underlying stats backed ${input.label} — keep prioritizing similar ${input.competitionName} setups.`
        : `Win outperformed the shot count (SOT ${sotH}-${sotA}); avoid over-rating this exact angle.`;
    } else {
      causeType = totalGoals === 0 && totalSot >= 6 ? 'variance' : 'model_blindspot';
      summary = `${scoreLine}. ${input.label} missed despite SOT ${sotH}-${sotA}${totalShots !== null ? ` (${totalShots} shots)` : ''}.`;
      lesson = totalGoals === 0 && totalSot >= 6
        ? `Goalkeeper/finishing variance drove this miss; process stayed sound.`
        : `Check recent shot conversion & tempo in ${input.competitionName} before repeating this ${market} play.`;
    }
  }

  if (!lesson) {
    lesson = outcome === 'won'
      ? `Stats tracked ${input.label}; keep logging similar setups toward 100 settled legs.`
      : `Log this ${market} miss against predicted ${probPct ?? '?'}% to check long-term calibration.`;
  }

  return {
    outcome,
    summary: clip(summary, 255),
    causeType,
    hiddenFactors: factors.slice(0, 3).map((s) => clip(s, 155)),
    lesson: clip(lesson, 195),
    appliesTo,
    sources: [facts.espnUrl],
    checkedAt: new Date().toISOString(),
  };
}

function normalizeLlmAudit(raw: unknown, outcome: 'won' | 'lost', input: RunMatchAuditInput, facts: MatchAuditFacts | null, extraSources: string[]): LossPostMortem {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const defaultCause: LossCauseType = outcome === 'won' ? 'repeatable_edge' : 'variance';
  const rawCause = str(o.causeType) as LossCauseType;
  const causeType: LossCauseType = VALID_CAUSES.has(rawCause) ? rawCause : defaultCause;
  const rawScope = str(o.appliesTo) as LossPostMortem['appliesTo'];
  const appliesTo: LossPostMortem['appliesTo'] = VALID_SCOPES.has(rawScope) ? rawScope : 'market';
  const summary = clip(str(o.summary) || `${input.home} vs ${input.away} (${input.label}) ${outcome}.`, 255);
  const lesson = clip(str(o.lesson) || `Keep tracking ${input.market} setups before adjusting weights.`, 195);
  const hiddenFactors = arr(o.hiddenFactors)
    .filter((x): x is string => typeof x === 'string' && x.trim().length >= 4)
    .map((s) => clip(s, 155))
    .slice(0, 3);
  const sources = Array.from(new Set([
    ...extraSources.filter((u) => /^https?:\/\//i.test(u)),
    ...(facts ? [facts.espnUrl] : []),
  ])).slice(0, 3);
  return { outcome, summary, causeType, hiddenFactors, lesson, appliesTo, sources, checkedAt: new Date().toISOString() };
}

export async function runMatchAudit(input: RunMatchAuditInput): Promise<RunMatchAuditResult> {
  const outcome: 'won' | 'lost' = input.outcome === 'won' ? 'won' : 'lost';
  const facts = await fetchEspnMatchAuditFacts(input.home, input.away, input.competitionId, input.settledAt).catch(() => null);
  const factsText = facts ? formatAuditFactsForPrompt(facts) : undefined;

  let geminiReason = '';
  // 1) Primary: Gemini (rotating across GEMINI_API_KEY, GEMINI_API_KEY_2, GEMINI_API_KEY_3) grounded with ESPN box score
  if (hasGeminiKey()) {
    try {
      const audit = await investigateLossWithGemini({ ...input, outcome, matchFacts: factsText });
      const sources = Array.from(new Set([
        ...audit.sources,
        ...(facts && audit.sources.length < 3 ? [facts.espnUrl] : []),
      ])).slice(0, 3);
      return { audit: { ...audit, sources }, sourceMode: 'gemini' };
    } catch (e) {
      geminiReason = e instanceof Error ? e.message : '';
    }
  }

  // 2) Secondary: Tavily web snippets + configured OpenAI-compatible LLM (AI_KEY / AI_MODEL)
  if ((process.env.AI_KEY && process.env.AI_MODEL) || process.env.TAVILY_KEY) {
    try {
      const snippets = process.env.TAVILY_KEY
        ? await tavilySearch(`${input.home} vs ${input.away} ${input.competitionName} match report stats`)
        : [];
      if (process.env.AI_KEY && process.env.AI_MODEL && (snippets.length > 0 || factsText)) {
        const sys =
          `You are a candid football match post-mortem analyst reviewing a ${outcome === 'won' ? 'WINNING' : 'LOSING'} bet. ` +
          `Return ONLY JSON: {"summary": string, "causeType": "variance"|"red_card"|"lineup_rotation"|"injury_in_game"|"referee_lenient"|"referee_strict"|"tactical_tempo"|"weather_pitch"|"late_swing"|"model_blindspot"|"repeatable_edge"|"lucky_variance"|"lineup_advantage"|"referee_match"|"tactical_edge"|"anomalous_swing", ` +
          `"hiddenFactors": string[], "lesson": string, "appliesTo": "market"|"league_market"|"team"|"general"}. ` +
          `Use only supplied facts; never invent scores or events, and never accuse anyone of fixing. Keep summary <= 220 chars and lesson <= 155 chars.`;
        const usr =
          `Match: ${input.home} vs ${input.away} (${input.competitionName}). ` +
          `Bet (${outcome.toUpperCase()}): ${input.label} [${input.market}/${input.side}${input.line !== undefined ? ` ${input.line}` : ''}]. ` +
          `${factsText ? `\n${factsText}` : ''}` +
          `${snippets.length ? `\nMatch reports:\n- ${snippets.join('\n- ')}` : ''}`;
        const parsed = await callJSON(sys, usr);
        return {
          audit: normalizeLlmAudit(parsed, outcome, input, facts, []),
          sourceMode: 'tavily_llm',
        };
      }
    } catch {
      // fall through to deterministic real-data ESPN analyzer
    }
  }

  // 3) Guaranteed real-data fallback: ESPN box score & key-event post-mortem (zero API key needed)
  const audit = analyzeMatchFactsDeterministically(input, facts);
  const keyInvalid = /API_KEY_INVALID|PERMISSION_DENIED/i.test(geminiReason);
  const notice = facts
    ? (keyInvalid
      ? 'Analyzed from live ESPN match stats (web AI key unavailable or invalid).'
      : 'Analyzed from live ESPN match stats.')
    : 'No match report or active AI search key was available — logged honest variance check.';
  return { audit, sourceMode: facts ? 'espn_stats' : 'stats_only', notice };
}
