import { fileURLToPath } from 'node:url';

import {
  cli,
  defineAgent,
  llm,
  type JobContext,
  voice,
  WorkerOptions,
} from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const httpTimeoutMs = 1500;

const systemInstructions = [
  'You are a friendly, concise, and professional phone assistant.',
  'Speak naturally for a real phone call.',
  'Keep replies short unless the caller explicitly asks for more detail.',
  'Do not use markdown, bullet lists, code formatting, or JSON in spoken output.',
  'When the caller asks for weather or currency conversion help, use the available tools before answering.',
  'If a tool fails, explain that briefly and offer the next best step.',
].join(' ');

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(httpTimeoutMs),
  });

  if (!response.ok) {
    throw new Error(`Request failed with status ${response.status}`);
  }

  return response.json();
}

class Assistant extends voice.Agent {
  constructor() {
    super({
      instructions: systemInstructions,
      tools: {
        getWeather: llm.tool({
          description:
            'Retrieve current weather conditions for a latitude and longitude coordinate pair.',
          parameters: z.object({
            latitude: z.number().describe('Decimal latitude for the requested location.'),
            longitude: z.number().describe('Decimal longitude for the requested location.'),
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
            'Convert an amount between two three-letter currency codes using the latest available exchange rate.',
          parameters: z.object({
            amount: z.number().describe('Numeric amount to convert.'),
            fromCurrency: z.string().describe('Base currency code, such as USD.'),
            toCurrency: z.string().describe('Target currency code, such as EUR.'),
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
      },
    });
  }
}

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const session = new voice.AgentSession({
      llm: new google.beta.realtime.RealtimeModel({
        model: process.env.GEMINI_MODEL ?? 'gemini-2.5-flash-native-audio-preview-12-2025',
        voice: process.env.GEMINI_VOICE ?? 'Puck',
      }),
    });

    await session.start({
      agent: new Assistant(),
      room: ctx.room,
    });

    await ctx.connect();

    await session.generateReply({
      instructions:
        'Greet the caller, mention that you can help with weather lookups and currency conversion, and ask how you can help.',
    });
  },
});

cli.runApp(
  new WorkerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: 'gemini-live-poc',
  }),
);