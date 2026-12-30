import { GoogleGenAI } from '@google/genai';
import { getOrSet } from '@/lib/cache';

const MODEL = 'gemini-helium';
const SEARCH_TTL_MS = 2 * 3_600_000;
const MAX_DAILY_SEARCHES = 30;
const searchQuota = new Map<string, number>();

const keyClients = new Map<string, GoogleGenAI>();
const keyCooldownUntil = new Map<string, number>();
let keyCursor = 0;

export function getGeminiKeys(): string[] {
  const raw = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3,
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of raw) {
    const t = (k ?? '').trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

export function hasGeminiKey(): boolean {
  return getGeminiKeys().length > 0;
}

function getClientForKey(apiKey: string): GoogleGenAI {
  let c = keyClients.get(apiKey);
  if (!c) {
    c = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    keyClients.set(apiKey, c);
  }
  return c;
}

function errorBlobOf(err: unknown): string {
  const e = err as { status?: number; message?: string; body?: string } | null;
  return `${e?.status ?? ''} ${e?.message ?? ''} ${typeof e?.body === 'string' ? e.body : ''}`;
}

function cooldownForError(err: unknown): number {
  const blob = errorBlobOf(err);
  if (/API_KEY_INVALID|PERMISSION_DENIED/i.test(blob)) return 30 * 60_000;
  if (/RESOURCE_EXHAUSTED|\b429\b/i.test(blob)) return 5 * 60_000;
  return 0;
}

function isRetryableKeyError(err: unknown): boolean {
  const blob = errorBlobOf(err);
  return /API_KEY_INVALID|PERMISSION_DENIED|RESOURCE_EXHAUSTED|\b429\b|\b500\b|\b502\b|\b503\b|\b504\b|fetch failed|timeout|ETIMEDOUT|ECONNRESET/i.test(blob);
}

/**
 * Round-robins across GEMINI_API_KEY, GEMINI_API_KEY_2, GEMINI_API_KEY_3,
 * skipping keys in cooldown and retrying with the next key on quota/auth/transient errors.
 */
export async function withGeminiClient<T>(fn: (ai: GoogleGenAI) => Promise<T>): Promise<T> {
  const keys = getGeminiKeys();
  if (keys.length === 0) throw new Error('MISSING_KEY:GEMINI_API_KEY');
  const now = Date.now();
  const start = keyCursor % keys.length;
  keyCursor = (keyCursor + 1) % keys.length;

  const rotated = [...keys.slice(start), ...keys.slice(0, start)];
  const healthy = rotated.filter((k) => (keyCooldownUntil.get(k) ?? 0) <= now);
  const candidates = healthy.length > 0 ? healthy : rotated;

  let lastErr: unknown;
  for (let i = 0; i < candidates.length; i++) {
    const key = candidates[i];
    try {
      return await fn(getClientForKey(key));
    } catch (err) {
      lastErr = err;
      const cd = cooldownForError(err);
      if (cd > 0) keyCooldownUntil.set(key, Date.now() + cd);
      if (i < candidates.length - 1 && isRetryableKeyError(err)) {
        continue;
      }
      throw err;
    }
  }
  throw lastErr ?? new Error('GEMINI_UNAVAILABLE');
}

function takeSearchQuota(): boolean {
  const today = new Date().toISOString().slice(0, 10);
  const used = searchQuota.get(today) ?? 0;
  const limit = MAX_DAILY_SEARCHES * Math.max(1, getGeminiKeys().length);
  if (used >= limit) return false;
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
  return withGeminiClient(async (ai) => {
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
  });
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
  if (!hasGeminiKey() || (!opts.needNews && !opts.needReferee && !needLineups)) {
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
        const today = new Date().toISOString().slice(0, 10);
        const asks: string[] = [];
        if (opts.needReferee) asks.push('the officially appointed match referee (only if confirmed for this upcoming fixture, otherwise empty string)');
        if (opts.needNews) asks.push('up to 3 verified pre-match news bullets (rotation, form context, key squad availability)');
        if (needLineups) asks.push('ruled-out/suspended/doubtful players in injuries (e.g. "Player (Team) - knee injury") and confirmed or predicted starting XIs in expectedLineup (one string per team, e.g. "Team XI: Player1, Player2, ...")');
        const prompt =
          `Today is ${today}. Upcoming men's first-team football match: ${home} vs ${away} (${competitionName}). ` +
          `Find ${asks.join('; ')}. ` +
          `Ignore women's, youth, and reserve teams. Do not invent players, injuries, lineups, or referees; leave unknown fields empty.`;

        const interaction = await withGeminiClient((ai) =>
          ai.interactions.create({
            model: MODEL,
            system_instruction:
              'You extract verified pre-match football facts from Google Search results. Return ONLY a JSON object with exact shape {"referee": string, "news": string[], "injuries": string[], "expectedLineup": string[]}. Never invent a referee, player, injury, or lineup; leave referee as "" and arrays as [] if unconfirmed. Keep each news item under 220 characters and each injury item under 120 characters.',
            input: prompt,
            tools: [{ type: 'google_search' }],
            generation_config: { thinking_level: 'low' },
            store: false,
          }),
        );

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

    const interaction = await withGeminiClient((ai) =>
      ai.interactions.create({
        model: LIVE_MODEL,
        system_instruction:
          'You summarize verified live football match commentary from Google Search results. Return ONLY a JSON object with exact shape {"addedTime": string, "notes": string[]}. Leave addedTime as "" if stoppage time is not explicitly reported, and notes as [] if no current live commentary is available. Never include betting odds or advice. Keep each note under 220 characters.',
        input: prompt,
        tools: [{ type: 'google_search' }],
        generation_config: { thinking_level: 'low' },
        store: false,
      }),
    );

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
  | 'tactical_edge'
  | 'anomalous_swing';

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
  'anomalous_swing',
]);

const WIN_ONLY_CAUSES = new Set<LossCauseType>([
  'repeatable_edge',
  'lucky_variance',
  'lineup_advantage',
  'referee_match',
  'tactical_edge',
]);

const LOSS_ONLY_CAUSES = new Set<LossCauseType>([
  'model_blindspot',
  'referee_lenient',
  'referee_strict',
  'lineup_rotation',
  'injury_in_game',
]);

export function sanitizeCauseForOutcome(raw: unknown, outcome: 'won' | 'lost'): LossCauseType {
  const defaultCause: LossCauseType = outcome === 'won' ? 'repeatable_edge' : 'variance';
  if (typeof raw !== 'string') return defaultCause;
  const c = raw.trim() as LossCauseType;
  if (!VALID_CAUSES.has(c)) return defaultCause;
  if (outcome === 'lost' && WIN_ONLY_CAUSES.has(c)) return 'model_blindspot';
  if (outcome === 'won' && LOSS_ONLY_CAUSES.has(c)) return 'repeatable_edge';
  return c;
}

const VALID_SCOPES = new Set<LossPostMortem['appliesTo']>(['market', 'league_market', 'team', 'general']);
const AUDIT_TTL_MS = 7 * 24 * 3_600_000;
const MAX_DAILY_AUDITS = 40;
const auditQuota = new Map<string, number>();

function takeAuditQuota(): boolean {
  const today = new Date().toISOString().slice(0, 10);
  const used = auditQuota.get(today) ?? 0;
  const limit = MAX_DAILY_AUDITS * Math.max(1, getGeminiKeys().length);
  if (used >= limit) return false;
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
  matchFacts?: string;
}

export async function investigateLossWithGemini(input: LossAuditInput): Promise<LossPostMortem> {
  if (!hasGeminiKey()) throw new Error('MISSING_KEY:GEMINI_API_KEY');
  const outcome: 'won' | 'lost' = input.outcome === 'won' ? 'won' : 'lost';
  const dateHint = input.settledAt ? input.settledAt.slice(0, 10) : '';
  const cacheKey = `gm:audit3:${outcome}:${input.competitionName}:${input.home}|${input.away}:${input.market}:${input.side}:${input.line ?? ''}:${dateHint}`.toLowerCase();

  return getOrSet<LossPostMortem>(cacheKey, AUDIT_TTL_MS, async () => {
    if (!takeAuditQuota()) {
      throw new Error('HTTP_429');
    }
    const probText = typeof input.modelProb === 'number' && Number.isFinite(input.modelProb)
      ? ` (model estimated ${Math.round(input.modelProb * 100)}% chance)`
      : '';
    const whenText = dateHint ? ` Around ${dateHint}.` : '';
    const factsBlock = input.matchFacts ? `\n${input.matchFacts}\n` : '';
    const prompt = outcome === 'won'
      ? `Men's first-team football match: ${input.home} vs ${input.away} (${input.competitionName}).${whenText} ` +
        `WON bet: ${input.label} [${input.market} / ${input.side}${input.line !== undefined ? ` ${input.line}` : ''}]${probText}.${factsBlock} ` +
        `Search match reports, official stats, commentary, and post-match notes to find why this bet WON — ` +
        `including non-obvious factors such as tactical control/tempo, lineup advantage, referee card profile matching expectations, ` +
        `set-piece/corner dominance, OR whether the win was actually lucky or anomalous (late goal, red card, own goals, penalties, woodwork). ` +
        `Distinguish genuine repeatable edge from lucky variance. Do NOT invent events, scores, or stats. NEVER accuse any team, player, or referee of match-fixing; only note factual anomalies if reported. Ignore women's, youth, and reserve teams.`
      : `Men's first-team football match: ${input.home} vs ${input.away} (${input.competitionName}).${whenText} ` +
        `LOST bet: ${input.label} [${input.market} / ${input.side}${input.line !== undefined ? ` ${input.line}` : ''}]${probText}.${factsBlock} ` +
        `Search match reports, official stats, commentary, and post-match notes to find what actually happened in this match that caused the bet to lose — ` +
        `including non-obvious factors such as early red cards, in-game injuries, rotated/weakened starting XIs, very low or high foul/tempo counts, ` +
        `referee leniency/strictness, missed penalties/own goals/woodwork/big xG swings, weather/pitch issues, parked-bus tactics, late collapses, or reported unusual betting/integrity alerts. ` +
        `Distinguish genuine repeatable patterns from normal variance and anomalous swings. NEVER accuse any team, player, or referee of match-fixing; describe unusual match events strictly as factual anomalies. Do NOT invent events, scores, or stats. Ignore women's, youth, and reserve teams.`;

    const system = outcome === 'won'
      ? 'You are a candid football match post-mortem analyst reviewing a WINNING bet. Return ONLY a JSON object with exact shape: ' +
        '{"summary": string, "causeType": "repeatable_edge"|"lucky_variance"|"red_card"|"lineup_advantage"|"referee_match"|"tactical_edge"|"late_swing"|"anomalous_swing"|"variance", ' +
        '"hiddenFactors": string[], "lesson": string, "appliesTo": "market"|"league_market"|"team"|"general"}. ' +
        'Keep summary under 220 characters. hiddenFactors: 1-3 short non-obvious details from the match report (empty array if no report found). ' +
        'lesson: ONE short actionable rule (under 155 characters) on what worked and should be reinforced (or warn honestly if the win was lucky or anomalous). ' +
        'Never invent stats or events, and never accuse anyone of fixing.'
      : 'You are a candid football match post-mortem analyst reviewing a LOSING bet. Return ONLY a JSON object with exact shape: ' +
        '{"summary": string, "causeType": "variance"|"red_card"|"lineup_rotation"|"injury_in_game"|"referee_lenient"|"referee_strict"|"tactical_tempo"|"weather_pitch"|"late_swing"|"model_blindspot"|"anomalous_swing", ' +
        '"hiddenFactors": string[], "lesson": string, "appliesTo": "market"|"league_market"|"team"|"general"}. ' +
        'Keep summary under 220 characters (factual, concise). hiddenFactors: 1-3 short non-obvious details from the match report (empty array if no report found). ' +
        'lesson: ONE short actionable rule (under 155 characters) future analyses should check before backing a similar bet (if pure variance or no report found, say so honestly). ' +
        'Never invent stats or events, and never accuse anyone of fixing.';

    const interaction = await withGeminiClient(async (ai) => {
      try {
        return await ai.interactions.create({
          model: LIVE_MODEL,
          system_instruction: system,
          input: prompt,
          tools: [{ type: 'google_search' }],
          generation_config: { thinking_level: 'low' },
          store: false,
        });
      } catch (firstErr) {
        if (isRetryableKeyError(firstErr)) throw firstErr;
        return await ai.interactions.create({
          model: MODEL,
          system_instruction: system,
          input: prompt,
          tools: [{ type: 'google_search' }],
          generation_config: { thinking_level: 'low' },
          store: false,
        });
      }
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
      ? parsed.summary.replace(/\s+/g, ' ').trim().slice(0, 255)
      : outcome === 'won'
        ? 'No detailed match report found to verify whether this win was repeatable edge or variance.'
        : 'No detailed match report found to explain this loss beyond normal variance.';
    const causeType: LossCauseType = sanitizeCauseForOutcome(parsed.causeType, outcome);
    const hiddenFactors = cleanList(parsed.hiddenFactors, 155, 3, 6);
    const lesson = typeof parsed.lesson === 'string' && parsed.lesson.trim().length > 0
      ? parsed.lesson.replace(/\s+/g, ' ').trim().slice(0, 195)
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

