import { getOrSet } from '@/lib/cache';
import { espnSlug } from '@/lib/espnSlug';
import { getCompetition } from '@/lib/registry';

export { espnSlug };

export interface LiveMatch { home: string; away: string; state: 'pre' | 'in' | 'post'; minute: number | null; homeGoals: number; awayGoals: number; homeReds: number | null; awayReds: number | null; stats: { home: TeamLive; away: TeamLive } | null }
export interface ScoreboardResult {
  eventId?: string;
  home: string;
  away: string;
  state: 'pre' | 'in' | 'post';
  minute: number | null;
  displayClock: string;
  statusDetail: string;
  homeGoals: number;
  awayGoals: number;
  htHome: number | null;
  htAway: number | null;
  totalCorners: number | null;
  totalCards: number | null;
  homeCorners?: number | null;
  awayCorners?: number | null;
  homeYellows?: number | null;
  awayYellows?: number | null;
}
export interface Fixture { home: string; away: string; kickoff: string }
export interface TeamLive { shots: number | null; shotsOnTarget: number | null; corners: number | null; possession: number | null; fouls: number | null; yellows: number | null }   // possession is a percent 0-100

// Loose shape of ESPN's unofficial JSON: every field is optional and re-checked at runtime.
interface Team { id?: unknown; displayName?: unknown }
interface Linescore { value?: unknown; displayValue?: unknown }
interface Side { homeAway?: unknown; score?: unknown; team?: Team; statistics?: unknown; linescores?: unknown }
interface Detail {
  redCard?: unknown;
  yellowCard?: unknown;
  scoringPlay?: unknown;
  ownGoal?: unknown;
  penaltyKick?: unknown;
  clock?: { value?: unknown; displayValue?: unknown };
  type?: { text?: unknown };
  team?: Team;
}
interface Comp { competitors?: unknown; details?: unknown }
interface Ev { id?: unknown; status?: { displayClock?: unknown; type?: { state?: unknown; description?: unknown; shortDetail?: unknown } }; competitions?: unknown }

const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

function minuteOf(ev: Ev): number | null {
  const t = ev.status?.type;
  if (t?.state !== 'in') return null;
  if (t?.description === 'Halftime') return 45;
  const m = /^(\d+)(?:\+(\d+))?/.exec(String(ev.status?.displayClock ?? '').replace(/['’\s]/g, ''));
  return m ? Math.min(120, Math.max(1, Number(m[1]) + Number(m[2] ?? 0))) : null;
}

function redsOf(comp: Comp, h: Side, a: Side): [number | null, number | null] {
  if (!Array.isArray(comp.details)) return [null, null];
  let hr = 0;
  let ar = 0;
  for (const d of comp.details as Detail[]) {
    const isRed = d?.redCard === true || /red card/i.test(String(d?.type?.text ?? ''));
    const id = d?.team?.id;
    if (!isRed || id == null) continue;
    const key = String(id);
    if (key === String(h.team?.id)) hr++;
    else if (key === String(a.team?.id)) ar++;
  }
  return [hr, ar];
}

function statMapOf(side: Side): Map<string, number | null> {
  const by = new Map<string, number | null>();
  for (const s of arr(side.statistics) as { name?: unknown; displayValue?: unknown }[]) {
    const k = str(s?.name);
    if (k && !by.has(k)) by.set(k, num(s?.displayValue));
  }
  return by;
}

function statCardsOf(side: Side): { yellows: number | null; reds: number | null } {
  const by = statMapOf(side);
  const yellows = by.get('yellowCards') ?? null;
  const reds = by.get('redCards') ?? null;
  return { yellows, reds };
}

function totalCardsOf(comp: Comp, h: Side, a: Side, homeGoals: number, awayGoals: number): number | null {
  const hs = statCardsOf(h);
  const as = statCardsOf(a);
  if (hs.yellows !== null && as.yellows !== null) {
    return hs.yellows + as.yellows + (hs.reds ?? 0) + (as.reds ?? 0);
  }
  if (!Array.isArray(comp.details)) return null;
  // Empty details on a match with goals means ESPN did not provide event-level data; do not report 0 cards.
  if (comp.details.length === 0 && homeGoals + awayGoals > 0) return null;
  let count = 0;
  for (const d of comp.details as Detail[]) {
    const text = String(d?.type?.text ?? '');
    if (d?.yellowCard === true || d?.redCard === true || /yellow card|red card/i.test(text)) count++;
  }
  if (count === 0 && comp.details.length === 0) return null;
  return count;
}

function halfScoreOf(side: Side): number | null {
  if (!Array.isArray(side.linescores) || side.linescores.length === 0) return null;
  const first = side.linescores[0] as Linescore | undefined;
  return num(first?.value ?? first?.displayValue);
}

function isFirstHalfClock(clock?: { value?: unknown; displayValue?: unknown }): boolean | null {
  if (!clock) return null;
  const dv = str(clock.displayValue).replace(/['’\s]/g, '');
  const m = /^(\d+)(?:\+(\d+))?/.exec(dv);
  if (m) {
    const base = Number(m[1]);
    if (base <= 45) return true;
    return false;
  }
  const v = num(clock.value);
  if (v !== null && v >= 0) {
    // ESPN soccer clock.value is typically seconds; <= 2700+stoppage in 1H, or compare cleanly.
    const mins = v > 150 ? v / 60 : v;
    return mins <= 45.99;
  }
  return null;
}

function deriveHalfScoresFromDetails(
  comp: Comp,
  h: Side,
  a: Side,
  homeGoals: number,
  awayGoals: number,
): [number | null, number | null] {
  if (homeGoals === 0 && awayGoals === 0) return [0, 0];
  if (!Array.isArray(comp.details) || comp.details.length === 0) return [null, null];
  const hid = h.team?.id != null ? String(h.team.id) : '';
  const aid = a.team?.id != null ? String(a.team.id) : '';
  if (!hid || !aid) return [null, null];

  const plays: Array<{ teamId: string; ownGoal: boolean; is1h: boolean | null }> = [];
  for (const d of comp.details as Detail[]) {
    const text = String(d?.type?.text ?? '');
    const isGoal = d?.scoringPlay === true || (/\bgoal\b/i.test(text) && !/disallowed|no goal|saved|missed/i.test(text));
    if (!isGoal || d?.team?.id == null) continue;
    plays.push({
      teamId: String(d.team.id),
      ownGoal: d?.ownGoal === true || /own goal/i.test(text),
      is1h: isFirstHalfClock(d.clock),
    });
  }
  if (plays.length !== homeGoals + awayGoals || plays.some((p) => p.is1h === null)) {
    return [null, null];
  }

  const tally = (flipOwnGoal: boolean): [number, number, number, number] => {
    let fH = 0; let fA = 0; let hH = 0; let hA = 0;
    for (const p of plays) {
      let side: 'h' | 'a' | null = p.teamId === hid ? 'h' : p.teamId === aid ? 'a' : null;
      if (!side) return [-1, -1, -1, -1];
      if (flipOwnGoal && p.ownGoal) side = side === 'h' ? 'a' : 'h';
      if (side === 'h') { fH++; if (p.is1h) hH++; } else { fA++; if (p.is1h) hA++; }
    }
    return [fH, fA, hH, hA];
  };

  for (const flip of [false, true]) {
    const [fH, fA, hH, hA] = tally(flip);
    if (fH === homeGoals && fA === awayGoals) return [hH, hA];
  }
  return [null, null];
}

function teamLive(side: Side, details: unknown, hasGoals = false): TeamLive {
  const by = statMapOf(side);
  const id = side.team?.id;
  let yellows: number | null = by.get('yellowCards') ?? null;
  if (yellows === null && Array.isArray(details) && id != null && (details.length > 0 || !hasGoals)) {
    if (details.length > 0) {
      yellows = 0;
      for (const d of details as Detail[]) {
        const did = d?.team?.id;
        if (d?.yellowCard === true && did != null && String(did) === String(id)) yellows++;
      }
    }
  }
  return {
    shots: by.get('totalShots') ?? null,
    shotsOnTarget: by.get('shotsOnTarget') ?? null,
    corners: by.get('wonCorners') ?? null,
    possession: by.get('possessionPct') ?? null,
    fouls: by.get('foulsCommitted') ?? null,
    yellows,
  };
}

function parse(data: unknown): LiveMatch[] {
  const out: LiveMatch[] = [];
  for (const raw of arr((data as { events?: unknown } | null)?.events)) {
    try {
      const ev = raw as Ev;
      const s = ev?.status?.type?.state;
      if (s !== 'pre' && s !== 'in' && s !== 'post') continue;
      const state = s as LiveMatch['state'];
      const comp = arr(ev.competitions)[0] as Comp | undefined;
      const sides = arr(comp?.competitors) as Side[];
      const h = sides.find((x) => x?.homeAway === 'home');
      const a = sides.find((x) => x?.homeAway === 'away');
      const home = str(h?.team?.displayName);
      const away = str(a?.team?.displayName);
      if (!comp || !h || !a || !home || !away) continue;
      const [homeReds, awayReds] = redsOf(comp, h, a);
      const stats = Array.isArray(h.statistics) || Array.isArray(a.statistics) ? { home: teamLive(h, comp.details), away: teamLive(a, comp.details) } : null;
      out.push({ home, away, state, minute: minuteOf(ev), homeGoals: Number(h.score) || 0, awayGoals: Number(a.score) || 0, homeReds, awayReds, stats });
    } catch {
      // skip a malformed event
    }
  }
  return out;
}

function parseResults(data: unknown): ScoreboardResult[] {
  const out: ScoreboardResult[] = [];
  for (const raw of arr((data as { events?: unknown } | null)?.events)) {
    try {
      const ev = raw as Ev;
      const s = ev?.status?.type?.state;
      if (s !== 'pre' && s !== 'in' && s !== 'post') continue;
      const state = s as ScoreboardResult['state'];
      const comp = arr(ev.competitions)[0] as Comp | undefined;
      const sides = arr(comp?.competitors) as Side[];
      const h = sides.find((x) => x?.homeAway === 'home');
      const a = sides.find((x) => x?.homeAway === 'away');
      const home = str(h?.team?.displayName);
      const away = str(a?.team?.displayName);
      if (!comp || !h || !a || !home || !away) continue;
      const homeGoals = num(h.score) ?? 0;
      const awayGoals = num(a.score) ?? 0;
      const hasGoals = homeGoals + awayGoals > 0;
      const hStats = teamLive(h, comp.details, hasGoals);
      const aStats = teamLive(a, comp.details, hasGoals);
      const hc = hStats.corners;
      const ac = aStats.corners;
      let htHome = halfScoreOf(h);
      let htAway = halfScoreOf(a);
      if (state === 'post' && (htHome === null || htAway === null)) {
        const [dH, dA] = deriveHalfScoresFromDetails(comp, h, a, homeGoals, awayGoals);
        if (dH !== null && dA !== null) {
          htHome = dH;
          htAway = dA;
        }
      }
      const eventId = ev.id != null && String(ev.id).trim() !== '' ? String(ev.id).trim() : undefined;
      out.push({
        ...(eventId ? { eventId } : {}),
        home,
        away,
        state,
        minute: minuteOf(ev),
        displayClock: str(ev.status?.displayClock),
        statusDetail: str(ev.status?.type?.shortDetail ?? ev.status?.type?.description),
        homeGoals,
        awayGoals,
        htHome,
        htAway,
        totalCorners: hc !== null && ac !== null ? hc + ac : null,
        totalCards: totalCardsOf(comp, h, a, homeGoals, awayGoals),
        homeCorners: hc,
        awayCorners: ac,
        homeYellows: hStats.yellows,
        awayYellows: aStats.yellows,
      });
    } catch {
      // skip a malformed event
    }
  }
  return out;
}

async function fetchScoreboard(slug: string, date?: string): Promise<unknown> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard${date ? `?dates=${date}` : ''}`, { signal: ctl.signal, cache: 'no-store' });
    if (!res.ok) throw new Error(`ESPN ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLive(competitionId: string, includeAll?: boolean): Promise<LiveMatch[]> {
  const slug = espnSlug(competitionId) ?? '';
  if (!slug) return [];
  try {
    const data = await getOrSet<unknown>('espn:' + slug, 20000, () => fetchScoreboard(slug));
    return parse(data).filter((m) => includeAll || m.state === 'in');
  } catch {
    return [];
  }
}

export async function fetchScoreboardResults(competitionId: string, ymdDate: string): Promise<ScoreboardResult[]> {
  const slug = espnSlug(competitionId) ?? '';
  if (!slug || !/^\d{8}$/.test(ymdDate)) return [];
  try {
    const data = await getOrSet<unknown>(`espn:${slug}:${ymdDate}`, 60000, () => fetchScoreboard(slug, ymdDate));
    return parseResults(data);
  } catch {
    return [];
  }
}

export async function fetchEventHalfScores(
  competitionId: string,
  eventId: string,
  homeGoals: number,
  awayGoals: number,
): Promise<[number | null, number | null]> {
  const slug = espnSlug(competitionId) ?? '';
  if (!slug || !/^\d+$/.test(eventId)) return [null, null];
  if (homeGoals === 0 && awayGoals === 0) return [0, 0];
  try {
    const data = await getOrSet<unknown>(`espn:sum:${slug}:${eventId}`, 6 * 3_600_000, async () => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 6000);
      try {
        const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/summary?event=${eventId}`, { signal: ctl.signal, cache: 'no-store' });
        if (!res.ok) throw new Error(`ESPN ${res.status}`);
        return await res.json();
      } finally {
        clearTimeout(timer);
      }
    }) as { header?: { competitions?: unknown }; keyEvents?: unknown; scoringPlays?: unknown } | null;

    const comp = arr(data?.header?.competitions)[0] as Comp | undefined;
    const sides = arr(comp?.competitors) as Side[];
    const h = sides.find((x) => x?.homeAway === 'home');
    const a = sides.find((x) => x?.homeAway === 'away');
    if (!h || !a) return [null, null];

    const lsH = halfScoreOf(h);
    const lsA = halfScoreOf(a);
    if (lsH !== null && lsA !== null) return [lsH, lsA];

    const details = arr(data?.keyEvents).length > 0 ? data?.keyEvents : data?.scoringPlays;
    if (Array.isArray(details) && details.length > 0) {
      return deriveHalfScoresFromDetails({ ...comp, details }, h, a, homeGoals, awayGoals);
    }
    return [null, null];
  } catch {
    return [null, null];
  }
}


const ymd = (ms: number): string => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');

function parseFixtures(data: unknown, from: number, to: number, seen: Set<string>): Fixture[] {
  const out: Fixture[] = [];
  for (const raw of arr((data as { events?: unknown } | null)?.events)) {
    try {
      const ev = raw as Ev & { id?: unknown; date?: unknown };
      const st = ev?.status?.type as { state?: unknown; description?: unknown; name?: unknown } | undefined;
      if (st?.state !== 'pre') continue;
      if (/postpon|cancel|suspend|abandon/i.test(`${str(st.description)} ${str(st.name)}`)) continue;
      const t = Date.parse(str(ev.date));
      if (!Number.isFinite(t) || t < from || t >= to) continue;
      const sides = arr((arr(ev.competitions)[0] as Comp | undefined)?.competitors) as Side[];
      const home = str(sides.find((x) => x?.homeAway === 'home')?.team?.displayName);
      const away = str(sides.find((x) => x?.homeAway === 'away')?.team?.displayName);
      if (!home || !away) continue;
      const key = ev.id != null && ev.id !== '' ? String(ev.id) : `${home}|${away}|${t}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ home, away, kickoff: new Date(t).toISOString() });
    } catch {
      // skip a malformed event
    }
  }
  return out;
}

// ---- fallback: football-data.co.uk fixtures.csv (UK local kickoff times) ----
const lastSunday = (y: number, month0: number): number => {
  const last = new Date(Date.UTC(y, month0 + 1, 0));
  return Date.UTC(y, month0, last.getUTCDate() - last.getUTCDay(), 1);   // 01:00 UTC
};

// UK summer time runs from the last Sunday of March to the last Sunday of October (both 01:00 UTC).
function ukToUtc(y: number, mo: number, d: number, h: number, mi: number): number | null {
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const c = new Date(naive);
  if (c.getUTCFullYear() !== y || c.getUTCMonth() !== mo - 1 || c.getUTCDate() !== d) return null;
  const summer = naive - 3600000;
  return summer >= lastSunday(y, 2) && summer < lastSunday(y, 9) ? summer : naive;
}

export async function csvFixtures(competitionId: string, from: number, to: number): Promise<Fixture[]> {
  try {
    const path = getCompetition(competitionId)?.csvPath;
    if (!path || path.startsWith('new/')) return [];
    const div = (path.split('/').pop() ?? '').replace(/\.csv$/i, '');
    if (!div) return [];
    const text = await getOrSet<string>('fixturescsv', 30 * 60000, async () => {
      const res = await fetch('https://www.football-data.co.uk/fixtures.csv', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    });
    const lines = text.replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n').filter((l) => l.trim());
    if (lines.length < 2) return [];
    const head = lines[0].split(',').map((h) => h.trim());
    const [iDiv, iDate, iTime, iHome, iAway] = ['Div', 'Date', 'Time', 'HomeTeam', 'AwayTeam'].map((n) => head.indexOf(n));
    if ([iDiv, iDate, iTime, iHome, iAway].some((i) => i < 0)) return [];
    const out: Fixture[] = [];
    for (const line of lines.slice(1)) {
      const c = line.split(',').map((x) => x.trim());
      if (c[iDiv] !== div) continue;
      const dm = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/.exec(c[iDate] ?? '');
      const tm = /^(\d{1,2}):(\d{2})$/.exec(c[iTime] ?? '');
      const home = c[iHome];
      const away = c[iAway];
      if (!dm || !tm || !home || !away) continue;
      const year = Number(dm[3]) + (dm[3].length === 2 ? 2000 : 0);
      const t = ukToUtc(year, Number(dm[2]), Number(dm[1]), Number(tm[1]), Number(tm[2]));
      if (t === null || t < from || t >= to) continue;
      out.push({ home, away, kickoff: new Date(t).toISOString() });
    }
    return out.sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
  } catch {
    return [];
  }
}

// dayOffset (optional): whole days after today (0 = today, 1 = tomorrow, 2 = the day after ...). When given it wins over `day`.
export async function fetchFixtures(competitionId: string, day: 'today' | 'tomorrow', tzOffsetMinutes: number, dayOffset?: number): Promise<{ fixtures: Fixture[]; datesSupported: boolean }> {
  const tz = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : 0;
  const off = typeof dayOffset === 'number' && Number.isFinite(dayOffset) ? Math.trunc(dayOffset) : day === 'tomorrow' ? 1 : 0;
  const start = Math.floor((Date.now() + tz * 60000) / 86400000) * 86400000 - tz * 60000 + off * 86400000;
  const end = start + 86400000;
  const viaCsv = async (flag: boolean): Promise<{ fixtures: Fixture[]; datesSupported: boolean }> => {
    const f = await csvFixtures(competitionId, Math.max(start, Date.now()), end);
    return { fixtures: f, datesSupported: f.length > 0 ? true : flag };
  };
  const slug = espnSlug(competitionId);
  if (!slug) return viaCsv(false);
  const dates = Array.from(new Set([start - 86400000, start, end].map(ymd)));
  const got = await Promise.all(dates.map(async (d) => {
    try { return { data: await getOrSet<unknown>(`espn:${slug}:${d}`, 60000, () => fetchScoreboard(slug, d)) }; } catch { return null; }
  }));
  const done = got.filter((g): g is { data: unknown } => g !== null);
  let sources = done.map((g) => g.data);
  let datesSupported = true;
  if (!done.length) {
    if (off !== 0) return viaCsv(false);
    datesSupported = false;
    try { sources = [await getOrSet<unknown>('espn:' + slug, 20000, () => fetchScoreboard(slug))]; } catch { sources = []; }
  }
  const seen = new Set<string>();
  const fixtures = sources.flatMap((d) => parseFixtures(d, start, end, seen)).sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
  if (fixtures.length === 0) return viaCsv(datesSupported);
  return { fixtures, datesSupported };
}
