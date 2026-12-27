import { GoogleGenAI } from '@google/genai';
import { getOrSet } from '@/lib/cache';

const MODEL = 'gemini-helium';
const SEARCH_TTL_MS = 2 * 3_600_000;
const MAX_DAILY_SEARCHES = 30;
const searchQuota = new Map<string, number>();

let client: GoogleGenAI | null = null;
function getClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('MISSING_KEY:GEMINI_API_KEY');
  if (!client) {
    client = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return client;
}

function takeSearchQuota(): boolean {
  const today = new Date().toISOString().slice(0, 10);
  const used = searchQuota.get(today) ?? 0;
  if (used >= MAX_DAILY_SEARCHES) return false;
  if (searchQuota.size > 4) searchQuota.clear();
  searchQuota.set(today, used + 1);
  return true;
}

function parseJsonObject(text: string): unknown {
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a === -1 || b <= a) throw new Error('GEMINI_BAD_JSON');
  return JSON.parse(text.slice(a, b + 1));
}

export async function callGeminiJSON(system: string, user: string): Promise<unknown> {
  const ai = getClient();
  const interaction = await ai.interactions.create({
    model: MODEL,
    system_instruction: system,
    input: user,
    generation_config: { thinking_level: 'low' },
    response_format: { type: 'text', mime_type: 'application/json' },
    store: false,
  });
  const text = interaction.output_text?.trim() ?? '';
  if (!text) throw new Error('GEMINI_EMPTY_OUTPUT');
  return parseJsonObject(text);
}

const OFF_TOPIC =
  /\b(women|womens|ladies|girls|f[eé]m[ei]n\w*|liga f|wsl|nwsl|frauen|youth|juvenil|castilla|u-?(?:15|16|17|18|19|20|21|23)|under-?(?:15|16|17|18|19|20|21|23)|reserve team|b team)\b|bar[cç]a atl[eè]tic/i;

export interface MatchSearchContext {
  news: string[];
  injuries: string[];
  expectedLineup: string[];
  referee: string | null;
  sources: string[];
}

const EMPTY_CTX: MatchSearchContext = { news: [], injuries: [], expectedLineup: [], referee: null, sources: [] };

function cleanList(raw: unknown, maxLen: number, maxItems: number, minLen = 6): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of raw) {
    if (typeof x !== 'string') continue;
    const s = x.replace(/\s+/g, ' ').trim().slice(0, maxLen);
    if (s.length < minLen || OFF_TOPIC.test(s)) continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

export async function searchMatchContextWithGemini(
  home: string,
  away: string,
  competitionName: string,
  opts: { needNews: boolean; needReferee: boolean; needLineups?: boolean },
): Promise<MatchSearchContext> {
  const needLineups = opts.needLineups === true;
  if (!process.env.GEMINI_API_KEY || (!opts.needNews && !opts.needReferee && !needLineups)) {
    return EMPTY_CTX;
  }
  const flags = `${opts.needNews ? 'n' : ''}${needLineups ? 'l' : ''}${opts.needReferee ? 'r' : ''}`;
  const cacheKey = `gm:ctx2:${competitionName}:${home}|${away}:${flags}`.toLowerCase();
  try {
    return await getOrSet<MatchSearchContext>(
      cacheKey,
      SEARCH_TTL_MS,
      async () => {
        if (!takeSearchQuota()) return EMPTY_CTX;
        const ai = getClient();
        const today = new Date().toISOString().slice(0, 10);
        const asks: string[] = [];
        if (opts.needReferee) asks.push('the officially appointed match referee (only if confirmed for this upcoming fixture, otherwise empty string)');
        if (opts.needNews) asks.push('up to 3 verified pre-match news bullets (rotation, form context, key squad availability)');
        if (needLineups) asks.push('ruled-out/suspended/doubtful players in injuries (e.g. "Player (Team) - knee injury") and confirmed or predicted starting XIs in expectedLineup (one string per team, e.g. "Team XI: Player1, Player2, ...")');
        const prompt =
          `Today is ${today}. Upcoming men's first-team football match: ${home} vs ${away} (${competitionName}). ` +
          `Find ${asks.join('; ')}. ` +
          `Ignore women's, youth, and reserve teams. Do not invent players, injuries, lineups, or referees; leave unknown fields empty.`;

        const interaction = await ai.interactions.create({
          model: MODEL,
          system_instruction:
            'You extract verified pre-match football facts from Google Search results. Return ONLY a JSON object with exact shape {"referee": string, "news": string[], "injuries": string[], "expectedLineup": string[]}. Never invent a referee, player, injury, or lineup; leave referee as "" and arrays as [] if unconfirmed. Keep each news item under 220 characters and each injury item under 120 characters.',
          input: prompt,
          tools: [{ type: 'google_search' }],
          generation_config: { thinking_level: 'low' },
          store: false,
        });

        const citations: string[] = [];
        for (const step of interaction.steps ?? []) {
          if (step.type === 'model_output') {
            for (const block of step.content ?? []) {
              if (block.type === 'text') {
                for (const ann of block.annotations ?? []) {
                  if (ann.type === 'url_citation' && ann.url && isSafeHttpUrl(ann.url) && !citations.includes(ann.url)) {
                    citations.push(ann.url);
                  }
                }
              }
            }
          }
        }

        const parsed = parseJsonObject(interaction.output_text?.trim() ?? '') as {
          referee?: unknown;
          news?: unknown;
          injuries?: unknown;
          expectedLineup?: unknown;
        };
        const rawRef = typeof parsed.referee === 'string' ? parsed.referee.trim() : '';
        const referee = rawRef && rawRef.length <= 60 && !/unknown|unconfirmed|tbd|none|n\/a/i.test(rawRef) ? rawRef : null;
        const newsList = cleanList(parsed.news, 260, 3, 12);
        const injuries = cleanList(parsed.injuries, 140, 12, 6);
        const expectedLineup = cleanList(parsed.expectedLineup, 320, 4, 12);
        let srcHost = '';
        if (citations[0]) {
          try { srcHost = new URL(citations[0]).hostname.replace(/^www\./i, ''); } catch { srcHost = ''; }
        }
        const srcTag = srcHost ? ` (${srcHost})` : '';
        const news = newsList.map((item, i) => (i === 0 && srcTag ? `${item}${srcTag}`.slice(0, 320) : item));
        return { news, injuries, expectedLineup, referee, sources: citations.slice(0, 3) };
      },
    );
  } catch {
    return EMPTY_CTX;
  }
}

export interface LiveSource {
  url: string;
  title?: string;
}

export interface LiveCommentary {
  addedTime: string | null;
  notes: string[];
  sources: LiveSource[];
  checkedAt: string;
  model: 'gemini-4-hydrogen';
}

const LIVE_MODEL = 'gemini-4-hydrogen';
const LIVE_TTL_MS = 2 * 60_000;
const MAX_DAILY_LIVE_SEARCHES = 25;
const liveSearchQuota = new Map<string, number>();

function takeLiveSearchQuota(): boolean {
  const today = new Date().toISOString().slice(0, 10);
  const used = liveSearchQuota.get(today) ?? 0;
  if (used >= MAX_DAILY_LIVE_SEARCHES) return false;
  if (liveSearchQuota.size > 4) liveSearchQuota.clear();
  liveSearchQuota.set(today, used + 1);
  return true;
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export async function searchLiveCommentaryWithGemini(
  home: string,
  away: string,
  competitionName: string,
  minute?: number,
): Promise<LiveCommentary> {
  const ai = getClient();
  const cacheKey = `gm:live:${competitionName}:${home}|${away}`.toLowerCase();
  return getOrSet<LiveCommentary>(cacheKey, LIVE_TTL_MS, async () => {
    if (!takeLiveSearchQuota()) {
      throw new Error('HTTP_429');
    }
    const today = new Date().toISOString().slice(0, 10);
    const minHint = typeof minute === 'number' && Number.isFinite(minute) && minute > 0
      ? ` Around minute ${Math.round(minute)}'.`
      : '';
    const prompt =
      `Today is ${today}. Live men's first-team football match: ${home} vs ${away} (${competitionName}).${minHint} ` +
      `Search live text commentary blogs and sports reports (e.g. BBC, Sky Sports, The Guardian, ESPN) for: ` +
      `1) Any officially announced or reported stoppage/added time for the current half (empty string if not reported). ` +
      `2) Up to 4 short factual live match notes: injuries, substitutions, red cards, weather/pitch conditions, or clear tactical/momentum shifts. ` +
      `Do NOT include betting odds, predictions, or tips. Do NOT invent events or cite past meetings. Ignore women's, youth, and reserve teams.`;

    const interaction = await ai.interactions.create({
      model: LIVE_MODEL,
      system_instruction:
        'You summarize verified live football match commentary from Google Search results. Return ONLY a JSON object with exact shape {"addedTime": string, "notes": string[]}. Leave addedTime as "" if stoppage time is not explicitly reported, and notes as [] if no current live commentary is available. Never include betting odds or advice. Keep each note under 220 characters.',
      input: prompt,
      tools: [{ type: 'google_search' }],
      generation_config: { thinking_level: 'low' },
      store: false,
    });

    const seen = new Set<string>();
    const sources: LiveSource[] = [];
    for (const step of interaction.steps ?? []) {
      if (step.type === 'model_output') {
        for (const block of step.content ?? []) {
          if (block.type === 'text') {
            for (const ann of block.annotations ?? []) {
              if (ann.type === 'url_citation' && ann.url && isSafeHttpUrl(ann.url) && !seen.has(ann.url)) {
                seen.add(ann.url);
                sources.push(ann.title ? { url: ann.url, title: String(ann.title).slice(0, 80) } : { url: ann.url });
              }
            }
          }
        }
      }
    }

    const rawText = interaction.output_text?.trim() ?? '';
    if (!rawText) throw new Error('GEMINI_EMPTY_OUTPUT');
    const parsed = parseJsonObject(rawText) as { addedTime?: unknown; notes?: unknown };

    const rawAdded = typeof parsed.addedTime === 'string' ? parsed.addedTime.trim().slice(0, 40) : '';
    const addedTime =
      rawAdded && !/unknown|unconfirmed|none|n\/a|not reported|tbd/i.test(rawAdded) ? rawAdded : null;

    const notes = Array.isArray(parsed.notes)
      ? parsed.notes
          .filter((x): x is string => typeof x === 'string' && x.trim().length >= 10)
          .map((s) => s.replace(/\s+/g, ' ').trim().slice(0, 240))
          .filter((s) => !OFF_TOPIC.test(s))
          .slice(0, 4)
      : [];

    return {
      addedTime,
      notes,
      sources: sources.slice(0, 4),
      checkedAt: new Date().toISOString(),
      model: LIVE_MODEL,
    };
  });
}

export type LossCauseType =
  | 'variance'
  | 'red_card'
  | 'lineup_rotation'
  | 'injury_in_game'
  | 'referee_lenient'
  | 'referee_strict'
  | 'tactical_tempo'
  | 'weather_pitch'
  | 'late_swing'
  | 'model_blindspot'
  | 'repeatable_edge'
  | 'lucky_variance'
  | 'lineup_advantage'
  | 'referee_match'
  | 'tactical_edge';

export interface LossPostMortem {
  outcome: 'won' | 'lost';
  summary: string;
  causeType: LossCauseType;
  hiddenFactors: string[];
  lesson: string;
  appliesTo: 'market' | 'league_market' | 'team' | 'general';
  sources: string[];
  checkedAt: string;
}

const VALID_CAUSES = new Set<LossCauseType>([
  'variance',
  'red_card',
  'lineup_rotation',
  'injury_in_game',
  'referee_lenient',
  'referee_strict',
  'tactical_tempo',
  'weather_pitch',
  'late_swing',
  'model_blindspot',
  'repeatable_edge',
  'lucky_variance',
  'lineup_advantage',
  'referee_match',
  'tactical_edge',
]);

const VALID_SCOPES = new Set<LossPostMortem['appliesTo']>(['market', 'league_market', 'team', 'general']);
const AUDIT_TTL_MS = 7 * 24 * 3_600_000;
const MAX_DAILY_AUDITS = 35;
const auditQuota = new Map<string, number>();

function takeAuditQuota(): boolean {
  const today = new Date().toISOString().slice(0, 10);
  const used = auditQuota.get(today) ?? 0;
  if (used >= MAX_DAILY_AUDITS) return false;
  if (auditQuota.size > 4) auditQuota.clear();
  auditQuota.set(today, used + 1);
  return true;
}

export interface LossAuditInput {
  home: string;
  away: string;
  competitionName: string;
  market: string;
  side: string;
  line?: number;
  label: string;
  outcome?: 'won' | 'lost';
  modelProb?: number;
  settledAt?: string;
}

export async function investigateLossWithGemini(input: LossAuditInput): Promise<LossPostMortem> {
  const ai = getClient();
  const outcome: 'won' | 'lost' = input.outcome === 'won' ? 'won' : 'lost';
  const dateHint = input.settledAt ? input.settledAt.slice(0, 10) : '';
  const cacheKey = `gm:audit2:${outcome}:${input.competitionName}:${input.home}|${input.away}:${input.market}:${input.side}:${input.line ?? ''}:${dateHint}`.toLowerCase();

  return getOrSet<LossPostMortem>(cacheKey, AUDIT_TTL_MS, async () => {
    if (!takeAuditQuota()) {
      throw new Error('HTTP_429');
    }
    const probText = typeof input.modelProb === 'number' && Number.isFinite(input.modelProb)
      ? ` (model estimated ${Math.round(input.modelProb * 100)}% chance)`
      : '';
    const whenText = dateHint ? ` Around ${dateHint}.` : '';
    const prompt = outcome === 'won'
      ? `Men's first-team football match: ${input.home} vs ${input.away} (${input.competitionName}).${whenText} ` +
        `WON bet: ${input.label} [${input.market} / ${input.side}${input.line !== undefined ? ` ${input.line}` : ''}]${probText}. ` +
        `Search match reports, official stats, commentary, and post-match notes to find why this bet WON — ` +
        `including non-obvious factors such as tactical control/tempo, lineup advantage, referee card profile matching expectations, ` +
        `set-piece/corner dominance, OR whether the win was actually lucky (late goal, red card, woodwork, missed penalty). ` +
        `Distinguish genuine repeatable edge from lucky variance. Do NOT invent events, scores, or stats. Ignore women's, youth, and reserve teams.`
      : `Men's first-team football match: ${input.home} vs ${input.away} (${input.competitionName}).${whenText} ` +
        `LOST bet: ${input.label} [${input.market} / ${input.side}${input.line !== undefined ? ` ${input.line}` : ''}]${probText}. ` +
        `Search match reports, official stats, commentary, and post-match notes to find what actually happened in this match that caused the bet to lose — ` +
        `including non-obvious factors such as early red cards, in-game injuries, rotated/weakened starting XIs, very low or high foul/tempo counts, ` +
        `referee leniency/strictness, missed penalties/woodwork/big xG swings, weather/pitch issues, parked-bus tactics, or late goals. ` +
        `Distinguish genuine repeatable patterns from normal variance. Do NOT invent events, scores, or stats. Ignore women's, youth, and reserve teams.`;

    const system = outcome === 'won'
      ? 'You are a candid football match post-mortem analyst reviewing a WINNING bet. Return ONLY a JSON object with exact shape: ' +
        '{"summary": string, "causeType": "repeatable_edge"|"lucky_variance"|"red_card"|"lineup_advantage"|"referee_match"|"tactical_edge"|"late_swing"|"variance", ' +
        '"hiddenFactors": string[], "lesson": string, "appliesTo": "market"|"league_market"|"team"|"general"}. ' +
        'Keep summary under 220 characters. hiddenFactors: 1-3 short non-obvious details from the match report (empty array if no report found). ' +
        'lesson: ONE short actionable rule (under 155 characters) on what worked and should be reinforced (or warn honestly if the win was lucky variance). ' +
        'Never invent stats or events.'
      : 'You are a candid football match post-mortem analyst reviewing a LOSING bet. Return ONLY a JSON object with exact shape: ' +
        '{"summary": string, "causeType": "variance"|"red_card"|"lineup_rotation"|"injury_in_game"|"referee_lenient"|"referee_strict"|"tactical_tempo"|"weather_pitch"|"late_swing"|"model_blindspot", ' +
        '"hiddenFactors": string[], "lesson": string, "appliesTo": "market"|"league_market"|"team"|"general"}. ' +
        'Keep summary under 220 characters (factual, concise). hiddenFactors: 1-3 short non-obvious details from the match report (empty array if no report found). ' +
        'lesson: ONE short actionable rule (under 155 characters) future analyses should check before backing a similar bet (if pure variance or no report found, say so honestly). ' +
        'Never invent stats or events.';

    const interaction = await ai.interactions.create({
      model: LIVE_MODEL,
      system_instruction: system,
      input: prompt,
      tools: [{ type: 'google_search' }],
      generation_config: { thinking_level: 'low' },
      store: false,
    });

    const citations: string[] = [];
    for (const step of interaction.steps ?? []) {
      if (step.type === 'model_output') {
        for (const block of step.content ?? []) {
          if (block.type === 'text') {
            for (const ann of block.annotations ?? []) {
              if (ann.type === 'url_citation' && ann.url && isSafeHttpUrl(ann.url) && !citations.includes(ann.url)) {
                citations.push(ann.url);
              }
            }
          }
        }
      }
    }

    const rawText = interaction.output_text?.trim() ?? '';
    if (!rawText) throw new Error('GEMINI_EMPTY_OUTPUT');
    const parsed = parseJsonObject(rawText) as {
      summary?: unknown;
      causeType?: unknown;
      hiddenFactors?: unknown;
      lesson?: unknown;
      appliesTo?: unknown;
    };

    const summary = typeof parsed.summary === 'string' && parsed.summary.trim().length > 0
      ? parsed.summary.replace(/\s+/g, ' ').trim().slice(0, 240)
      : outcome === 'won'
        ? 'No detailed match report found to verify whether this win was repeatable edge or variance.'
        : 'No detailed match report found to explain this loss beyond normal variance.';
    const defaultCause: LossCauseType = outcome === 'won' ? 'repeatable_edge' : 'variance';
    const rawCause = typeof parsed.causeType === 'string' ? parsed.causeType.trim() as LossCauseType : defaultCause;
    const causeType: LossCauseType = VALID_CAUSES.has(rawCause) ? rawCause : defaultCause;
    const hiddenFactors = cleanList(parsed.hiddenFactors, 160, 3, 6);
    const lesson = typeof parsed.lesson === 'string' && parsed.lesson.trim().length > 0
      ? parsed.lesson.replace(/\s+/g, ' ').trim().slice(0, 180)
      : outcome === 'won'
        ? `Track whether ${input.market} setups like ${input.home} vs ${input.away} keep winning before boosting weight.`
        : `Treat single ${input.market} losses like ${input.home} vs ${input.away} cautiously unless the same tactical or squad factor repeats.`;
    const rawScope = typeof parsed.appliesTo === 'string' ? parsed.appliesTo.trim() as LossPostMortem['appliesTo'] : 'market';
    const appliesTo: LossPostMortem['appliesTo'] = VALID_SCOPES.has(rawScope) ? rawScope : 'market';

    return {
      outcome,
      summary,
      causeType,
      hiddenFactors,
      lesson,
      appliesTo,
      sources: citations.slice(0, 3),
      checkedAt: new Date().toISOString(),
    };
  });
}

