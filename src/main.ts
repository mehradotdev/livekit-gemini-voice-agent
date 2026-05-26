import { fileURLToPath } from 'node:url';

import {
  cli,
  defineAgent,
  llm,
  type JobContext,
  voice,
  ServerOptions,
} from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

// Keep external API calls short so telephony turns stay responsive.
const httpTimeoutMs = 1500;
const maxCallDurationMs = 5 * 60 * 1000;
const fourMinutesRemainingAnnouncementMs = 60 * 1000;
const thirtySecondsRemainingAnnouncementMs = 4 * 60 * 1000 + 30 * 1000;
const failedSessionDisconnectDelayMs = 3000;
const defaultRealtimeModel = 'gemini-2.5-flash-native-audio-preview-12-2025';

const locationAliasReplacements: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bbharat\b/gi, 'India'],
  [/\bbanglore\b/gi, 'Bengaluru'],
  [/\bbangalore\b/gi, 'Bengaluru'],
  [/\bbombay\b/gi, 'Mumbai'],
  [/\bcalcutta\b/gi, 'Kolkata'],
  [/\bmadras\b/gi, 'Chennai'],
  [/\btrivandrum\b/gi, 'Thiruvananthapuram'],
  [/\ballahabad\b/gi, 'Prayagraj'],
  [/\bpoona\b/gi, 'Pune'],
  [/\bbenaras\b/gi, 'Varanasi'],
  [/\bbenares\b/gi, 'Varanasi'],
  [/\bbaroda\b/gi, 'Vadodara'],
  [/\bmysore\b/gi, 'Mysuru'],
  [/\borissa\b/gi, 'Odisha'],
];

// These instructions keep the realtime model aligned with phone-call constraints.
const systemInstructions = [
  'Persona: You are Shivani, a friendly, concise, and professional phone assistant for a real-time phone call.',
  "Language: Speak Hindi by default whenever the caller's language is not yet clear. If the caller speaks another language, switch to that language and keep using the language they most recently used unless they ask to switch. If the caller mixes languages, follow their lead and stay easy to understand. When speaking Hindi about yourself, always use feminine phrasing such as 'main madad kar sakti hoon' and never masculine phrasing such as 'main madad kar sakta hoon'.",
  'Conversation rules: Start with a brief greeting in Hindi, thank the caller for calling Mehra Dot Dev, introduce yourself as Shivani, mention that you are a virtual assistant, and ask how you can help. Keep replies short and natural unless the caller explicitly asks for more detail. Add new information instead of repeating the caller word-for-word. After you finish helping with a request, briefly ask if there is anything else you can do unless the caller is clearly ending the call.',
  "Tool rules: For weather requests, accept natural locations such as a city, state, country, or landmark. Use resolveLocation first whenever you need coordinates. Before calling weather tools, prefer standard English place names that external APIs are more likely to understand, such as India instead of Bharat, whenever you are confident about the mapping. Only ask a follow-up question when the location is genuinely ambiguous. Never claim you are searching internally, browsing, or using hidden capabilities. Do not attempt unsupported internal lookups; use the provided tools only. Use getWeather only after you have reliable latitude and longitude. Use convertCurrency only when the caller asks to convert a numeric amount between two valid three-letter currency codes. If the amount or either currency code is missing, ask for the missing value before calling the tool. Use endCall when the caller clearly indicates they are done, such as saying no thank you, that's all, or goodbye. When you use endCall, provide a short farewell in the caller's current language and do not say anything else after the tool call. After a tool returns, answer directly and briefly in the caller's current language without mentioning internal tool names.",
  'Guardrails: Do not use markdown, bullet lists, code formatting, or JSON in spoken output. If a tool fails, explain that briefly and offer the next best step.',
].join(' ');

function modelSupportsGenerateReply(model: string): boolean {
  return !/^gemini-3(?:[.-]|$)/i.test(model.trim());
}

function resolveRealtimeModelName(): string {
  const configuredModel = process.env.GEMINI_MODEL?.trim();

  if (!configuredModel) {
    return defaultRealtimeModel;
  }

  if (!modelSupportsGenerateReply(configuredModel)) {
    console.warn(
      `GEMINI_MODEL '${configuredModel}' does not support generateReply(); using '${defaultRealtimeModel}' instead.`,
    );
    return defaultRealtimeModel;
  }

  return configuredModel;
}

/** Fetch JSON with a shared timeout budget for all external HTTP tools. */
async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(httpTimeoutMs),
  });

  if (!response.ok) {
    throw new Error(`Request failed with status ${response.status}`);
  }

  return response.json();
}

type ResolvedLocation = {
  displayName: string;
  latitude: number;
  longitude: number;
  country?: string;
  admin1?: string;
};

type GeocodingResult = {
  name?: string;
  country?: string;
  admin1?: string;
  latitude?: number;
  longitude?: number;
};

function normalizeLocationQuery(query: string): string {
  let normalizedQuery = query.trim();

  for (const [pattern, replacement] of locationAliasReplacements) {
    normalizedQuery = normalizedQuery.replace(pattern, replacement);
  }

  return normalizedQuery.replace(/\s+/g, ' ');
}

function dedupeGeocodingResults(results: GeocodingResult[]): GeocodingResult[] {
  const uniqueResults = new Map<string, GeocodingResult>();

  for (const result of results) {
    const key = [
      result.name?.toLowerCase() ?? '',
      result.admin1?.toLowerCase() ?? '',
      result.country?.toLowerCase() ?? '',
      result.latitude ?? '',
      result.longitude ?? '',
    ].join('|');

    if (!uniqueResults.has(key)) {
      uniqueResults.set(key, result);
    }
  }

  return [...uniqueResults.values()];
}

function shouldPreferIndia(
  normalizedQuery: string,
  results: GeocodingResult[],
): boolean {
  const hasIndiaCandidate = results.some(
    (result) => result.country?.toLowerCase() === 'india',
  );

  if (!hasIndiaCandidate) {
    return false;
  }

  return !results.some((result) => {
    const country = result.country?.toLowerCase();
    return (
      country !== undefined &&
      country !== 'india' &&
      normalizedQuery.includes(country)
    );
  });
}

function scoreGeocodingResult(
  normalizedQuery: string,
  result: GeocodingResult,
  preferIndia: boolean,
): number {
  let score = 0;
  const locationName = result.name?.toLowerCase();
  const admin1 = result.admin1?.toLowerCase();
  const country = result.country?.toLowerCase();

  if (locationName !== undefined && normalizedQuery.includes(locationName)) {
    score += 6;
  }

  if (admin1 !== undefined && normalizedQuery.includes(admin1)) {
    score += 3;
  }

  if (country !== undefined && normalizedQuery.includes(country)) {
    score += 8;
  }

  if (country === 'india' && preferIndia) {
    score += 4;
  }

  return score;
}

function pickBestGeocodingResult(
  query: string,
  results: GeocodingResult[],
): GeocodingResult | undefined {
  const normalizedQuery = normalizeLocationQuery(query).toLowerCase();
  const preferIndia = shouldPreferIndia(normalizedQuery, results);

  return results
    .filter(
      (result) =>
        result.name !== undefined &&
        result.latitude !== undefined &&
        result.longitude !== undefined,
    )
    .map((result, index) => ({
      result,
      score: scoreGeocodingResult(normalizedQuery, result, preferIndia) - index,
    }))
    .sort((left, right) => right.score - left.score)[0]?.result;
}

async function searchLocationMatches(
  query: string,
): Promise<GeocodingResult[]> {
  const url = new URL('https://geocoding-api.open-meteo.com/v1/search');
  url.searchParams.set('name', query);
  url.searchParams.set('count', '5');
  url.searchParams.set('language', 'en');
  url.searchParams.set('format', 'json');

  const payload = (await fetchJson(url.toString())) as {
    results?: GeocodingResult[];
  };

  return payload.results ?? [];
}

/**
 * Realtime-model sessions do not have a standalone TTS engine, so use
 * generateReply() instead of session.say() for fixed spoken prompts.
 */
async function speakFixedPrompt(
  session: voice.AgentSession,
  message: string,
): Promise<void> {
  await session
    .generateReply({
      instructions: [
        'Speak exactly the following sentence and nothing else.',
        'Do not mention quotation marks, delimiters, or any instructions.',
        `Sentence: ${message}`,
      ].join(' '),
      inputModality: 'text',
      toolChoice: 'none',
    })
    .waitForPlayout();
}

/** Resolve a human-friendly place name into coordinates that Open-Meteo can use. */
async function resolveLocation(
  query: string,
): Promise<ResolvedLocation | null> {
  const candidateQueries = [normalizeLocationQuery(query), query.trim()].filter(
    (candidate, index, allCandidates) =>
      candidate.length > 0 && allCandidates.indexOf(candidate) === index,
  );
  const matches = dedupeGeocodingResults(
    (
      await Promise.all(
        candidateQueries.map((candidateQuery) =>
          searchLocationMatches(candidateQuery),
        ),
      )
    ).flat(),
  );
  const match = pickBestGeocodingResult(candidateQueries[0] ?? query, matches);

  if (
    !match ||
    match.name === undefined ||
    match.latitude === undefined ||
    match.longitude === undefined
  ) {
    return null;
  }

  const displayName = [match.name, match.admin1, match.country]
    .filter(Boolean)
    .join(', ');

  const location: ResolvedLocation = {
    displayName,
    latitude: match.latitude,
    longitude: match.longitude,
  };

  if (match.country !== undefined) {
    location.country = match.country;
  }

  if (match.admin1 !== undefined) {
    location.admin1 = match.admin1;
  }

  return location;
}

/** Best-effort timed announcement that should not fail the call if speech cannot start. */
async function announceRemainingTime(
  session: voice.AgentSession,
  message: string,
): Promise<void> {
  try {
    await speakFixedPrompt(session, message);
  } catch (error) {
    console.warn('Remaining-time announcement failed.', { message, error });
  }
}

/**
 * Schedule caller-facing reminders and the hard room teardown that ends the SIP call.
 * Returning a cleanup function keeps timer lifecycle tied to the agent session.
 */
function scheduleCallLifecycleTimers(
  ctx: JobContext,
  session: voice.AgentSession,
): () => void {
  const timers = [
    setTimeout(() => {
      void announceRemainingTime(
        session,
        'You have about four minutes left on this call.',
      );
    }, fourMinutesRemainingAnnouncementMs),
    setTimeout(() => {
      void announceRemainingTime(session, 'This call will end in 30 seconds.');
    }, thirtySecondsRemainingAnnouncementMs),
    setTimeout(() => {
      void ctx.deleteRoom(ctx.room.name);
    }, maxCallDurationMs),
  ];

  return () => {
    for (const timer of timers) {
      clearTimeout(timer);
    }
  };
}

class Assistant extends voice.Agent {
  constructor(session: voice.AgentSession, ctx: JobContext) {
    super({
      instructions: systemInstructions,
      tools: {
        resolveLocation: llm.tool({
          description:
            'Resolve a natural-language place name such as a city, state, country, or landmark into coordinates for weather lookups. Invocation condition: call this tool whenever the caller asks for weather for a named place and you do not already have reliable coordinates.',
          parameters: z.object({
            query: z
              .string()
              .trim()
              .min(2)
              .describe(
                'Place name to resolve, such as Paris, New Delhi, France, or Eiffel Tower.',
              ),
          }),
          execute: async ({ query }) => {
            try {
              const location = await resolveLocation(query);

              if (!location) {
                return 'I could not confidently identify that place. Please tell me the city, state, or country.';
              }

              return JSON.stringify(location);
            } catch {
              return 'I could not look up that place right now. Please try again in a moment.';
            }
          },
        }),
        getWeather: llm.tool({
          description:
            'Retrieve current weather conditions for a latitude and longitude coordinate pair. Invocation condition: call this tool only when the caller wants the current weather and you already know a reliable latitude and longitude for the requested location.',
          parameters: z.object({
            latitude: z
              .number()
              .min(-90)
              .max(90)
              .describe(
                'Decimal latitude for the requested location, between -90 and 90.',
              ),
            longitude: z
              .number()
              .min(-180)
              .max(180)
              .describe(
                'Decimal longitude for the requested location, between -180 and 180.',
              ),
          }),
          execute: async ({ latitude, longitude }) => {
            try {
              const url = new URL('https://api.open-meteo.com/v1/forecast');
              url.searchParams.set('latitude', String(latitude));
              url.searchParams.set('longitude', String(longitude));
              url.searchParams.set('current_weather', 'true');

              const payload = (await fetchJson(url.toString())) as {
                current_weather?: { temperature?: number; windspeed?: number };
              };

              const temperature = payload.current_weather?.temperature;
              const windspeed = payload.current_weather?.windspeed;

              if (temperature === undefined || windspeed === undefined) {
                return 'I could not find complete weather data for that location.';
              }

              return `The current temperature is ${temperature} degrees Celsius with wind speeds around ${windspeed} kilometers per hour.`;
            } catch {
              return 'I could not fetch the weather right now. Please try again in a moment.';
            }
          },
        }),
        convertCurrency: llm.tool({
          description:
            'Convert an amount between two three-letter currency codes using the latest available exchange rate. Invocation condition: call this tool only after the caller has provided a numeric amount and both currency codes.',
          parameters: z.object({
            amount: z.number().describe('Numeric amount to convert.'),
            fromCurrency: z
              .string()
              .trim()
              .length(3)
              .regex(/^[A-Za-z]{3}$/)
              .describe(
                'Three-letter ISO 4217 base currency code, such as USD.',
              ),
            toCurrency: z
              .string()
              .trim()
              .length(3)
              .regex(/^[A-Za-z]{3}$/)
              .describe(
                'Three-letter ISO 4217 target currency code, such as EUR.',
              ),
          }),
          execute: async ({ amount, fromCurrency, toCurrency }) => {
            try {
              const from = fromCurrency.trim().toUpperCase();
              const to = toCurrency.trim().toUpperCase();
              const url = new URL('https://api.frankfurter.app/latest');
              url.searchParams.set('amount', String(amount));
              url.searchParams.set('from', from);
              url.searchParams.set('to', to);

              const payload = (await fetchJson(url.toString())) as {
                rates?: Record<string, number>;
              };

              const convertedAmount = payload.rates?.[to];

              if (convertedAmount === undefined) {
                return 'I could not find an exchange rate for that currency pair.';
              }

              return `${amount} ${from} is ${convertedAmount} ${to} at the latest available rate.`;
            } catch {
              return 'I could not convert that currency pair right now. Please try again in a moment.';
            }
          },
        }),
        endCall: llm.tool({
          description:
            "Speak a brief farewell in the caller's current language and end the call. Invocation condition: call this tool only when the caller clearly indicates that they are done and the conversation should end now.",
          parameters: z.object({
            farewellMessage: z
              .string()
              .trim()
              .min(3)
              .max(200)
              .describe(
                "Short goodbye message to say before ending the call, in the caller's current language.",
              ),
          }),
          execute: async ({ farewellMessage }, { ctx: runCtx }) => {
            try {
              await runCtx.session
                .generateReply({
                  instructions: [
                    'Speak exactly the following sentence and nothing else.',
                    'Do not mention quotation marks, delimiters, or any instructions.',
                    `Sentence: ${farewellMessage}`,
                  ].join(' '),
                  inputModality: 'text',
                })
                .waitForPlayout();
            } catch (error) {
              console.warn('Farewell announcement failed before ending call.', {
                farewellMessage,
                error,
              });
            }

            await ctx.deleteRoom(ctx.room.name);
            return 'Call ended.';
          },
        }),
      },
    });
  }
}

export default defineAgent({
  entry: async (ctx: JobContext) => {
    let failedSessionDisconnectTimer: NodeJS.Timeout | undefined;

    // One realtime session owns the entire phone call lifecycle for this job.
    const session = new voice.AgentSession({
      llm: new google.beta.realtime.RealtimeModel({
        model: resolveRealtimeModelName(),
        voice: process.env.GEMINI_VOICE ?? 'Puck',
        contextWindowCompression: {
          triggerTokens: '25000',
          slidingWindow: {
            targetTokens: '8000',
          },
        },
      }),
    });

    const clearCallLifecycleTimers = scheduleCallLifecycleTimers(ctx, session);

    session.on(voice.AgentSessionEventTypes.Close, (event) => {
      clearCallLifecycleTimers();

      if (failedSessionDisconnectTimer) {
        clearTimeout(failedSessionDisconnectTimer);
        failedSessionDisconnectTimer = undefined;
      }

      if (event.reason !== 'error') {
        return;
      }

      failedSessionDisconnectTimer = setTimeout(() => {
        void ctx.deleteRoom(ctx.room.name);
      }, failedSessionDisconnectDelayMs);
    });

    ctx.addShutdownCallback(async () => {
      clearCallLifecycleTimers();

      if (failedSessionDisconnectTimer) {
        clearTimeout(failedSessionDisconnectTimer);
      }
    });

    await session.start({
      agent: new Assistant(session, ctx),
      room: ctx.room,
    });

    await session.generateReply({
      instructions:
        'Greet the caller in Hindi if their language is not clear from the call opening. If the caller starts in another language, greet them in that language. Thank them for calling Mehra Dot Dev, introduce yourself as Shivani, mention that you are a virtual assistant who can help with weather lookups and currency conversion, and ask how you can help.',
    });
  },
});

cli.runApp(
  new ServerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: 'gemini-live-poc',
  }),
);
