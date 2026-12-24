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

export async function searchMatchContextWithGemini(
  home: string,
  away: string,
  competitionName: string,
  opts: { needNews: boolean; needReferee: boolean },
): Promise<{ news: string[]; referee: string | null; sources: string[] }> {
  if (!process.env.GEMINI_API_KEY || (!opts.needNews && !opts.needReferee)) {
    return { news: [], referee: null, sources: [] };
  }
  const cacheKey = `gm:ctx:${competitionName}:${home}|${away}`.toLowerCase();
  try {
    return await getOrSet<{ news: string[]; referee: string | null; sources: string[] }>(
      cacheKey,
      SEARCH_TTL_MS,
      async () => {
        if (!takeSearchQuota()) return { news: [], referee: null, sources: [] };
        const ai = getClient();
        const today = new Date().toISOString().slice(0, 10);
        const prompt =
          `Today is ${today}. Upcoming men's first-team football match: ${home} vs ${away} (${competitionName}). ` +
          `Find ${opts.needReferee ? 'the officially appointed match referee (only if confirmed for this upcoming fixture, otherwise empty string)' : ''}` +
          `${opts.needReferee && opts.needNews ? ' and ' : ''}` +
          `${opts.needNews ? 'up to 3 verified pre-match news bullets (injuries, suspensions, rotation, squad availability)' : ''}. ` +
          `Ignore women's, youth, and reserve teams. Do not invent facts or cite old past meetings.`;

        const interaction = await ai.interactions.create({
          model: MODEL,
          system_instruction:
            'You extract verified pre-match football facts from Google Search results. Return ONLY a JSON object with exact shape {"referee": string, "news": string[]}. Never invent a referee or injury; leave referee as "" and news as [] if unconfirmed. Keep each news item under 220 characters.',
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
                  if (ann.type === 'url_citation' && ann.url && !citations.includes(ann.url)) {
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
        };
        const rawRef = typeof parsed.referee === 'string' ? parsed.referee.trim() : '';
        const referee = rawRef && rawRef.length <= 60 && !/unknown|unconfirmed|tbd|none|n\/a/i.test(rawRef) ? rawRef : null;
        const newsList = Array.isArray(parsed.news)
          ? parsed.news
              .filter((x): x is string => typeof x === 'string' && x.trim().length >= 12)
              .map((s) => s.replace(/\s+/g, ' ').trim().slice(0, 260))
              .filter((s) => !OFF_TOPIC.test(s))
              .slice(0, 3)
          : [];
        const srcTag = citations[0] ? ` (${citations[0]})` : '';
        const news = newsList.map((item, i) => (i === 0 && srcTag ? `${item}${srcTag}`.slice(0, 300) : item));
        return { news, referee, sources: citations.slice(0, 3) };
      },
    );
  } catch {
    return { news: [], referee: null, sources: [] };
  }
}
