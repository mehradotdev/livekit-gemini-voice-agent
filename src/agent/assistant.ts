import { llm, voice } from '@livekit/agents';
import { z } from 'zod';

import { systemInstructions } from '../config.ts';
import { fetchJson } from '../utils/http.ts';
import { resolveLocation } from '../utils/location.ts';

type WeatherReading = {
  temperatureC: number;
  windspeedKph: number;
};

type OpenMeteoWeatherPayload = {
  current_weather?: {
    temperature?: number;
    windspeed?: number;
  };
  current?: {
    temperature_2m?: number;
    wind_speed_10m?: number;
  };
};

type MetNoWeatherPayload = {
  properties?: {
    timeseries?: Array<{
      data?: {
        instant?: {
          details?: {
            air_temperature?: number;
            wind_speed?: number;
          };
        };
      };
    }>;
  };
};

function formatErrorForLog(error: unknown): unknown {
  if (!(error instanceof Error)) {
    return error;
  }

  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
    cause: error.cause,
  };
}

function roundWeatherValue(value: number): number {
  return Math.round(value * 10) / 10;
}

async function fetchOpenMeteoWeather(
  latitude: number,
  longitude: number,
): Promise<WeatherReading | null> {
  try {
    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.searchParams.set('latitude', String(latitude));
    url.searchParams.set('longitude', String(longitude));
    url.searchParams.set('current', 'temperature_2m,wind_speed_10m');

    const payload = (await fetchJson(url.toString())) as OpenMeteoWeatherPayload;
    const temperature =
      payload.current?.temperature_2m ?? payload.current_weather?.temperature;
    const windspeed =
      payload.current?.wind_speed_10m ?? payload.current_weather?.windspeed;

    if (temperature === undefined || windspeed === undefined) {
      console.warn('Open-Meteo weather lookup returned incomplete current conditions.', {
        latitude,
        longitude,
        hasCurrent: payload.current !== undefined,
        hasCurrentWeather: payload.current_weather !== undefined,
      });

      return null;
    }

    return {
      temperatureC: temperature,
      windspeedKph: windspeed,
    };
  } catch (error) {
    console.warn('Open-Meteo weather lookup failed.', {
      latitude,
      longitude,
      error: formatErrorForLog(error),
    });

    return null;
  }
}

async function fetchMetNoWeather(
  latitude: number,
  longitude: number,
): Promise<WeatherReading | null> {
  try {
    const url = new URL('https://api.met.no/weatherapi/locationforecast/2.0/compact');
    url.searchParams.set('lat', String(latitude));
    url.searchParams.set('lon', String(longitude));

    const payload = (await fetchJson(url.toString(), {
      headers: {
        'User-Agent': 'gemini-live-poc/0.1',
      },
    })) as MetNoWeatherPayload;

    const details = payload.properties?.timeseries?.[0]?.data?.instant?.details;
    const temperature = details?.air_temperature;
    const windspeedMetersPerSecond = details?.wind_speed;

    if (temperature === undefined || windspeedMetersPerSecond === undefined) {
      console.warn('met.no weather lookup returned incomplete current conditions.', {
        latitude,
        longitude,
        hasTimeseries: (payload.properties?.timeseries?.length ?? 0) > 0,
      });

      return null;
    }

    return {
      temperatureC: temperature,
      windspeedKph: windspeedMetersPerSecond * 3.6,
    };
  } catch (error) {
    console.warn('met.no weather lookup failed.', {
      latitude,
      longitude,
      error: formatErrorForLog(error),
    });

    return null;
  }
}

async function fetchCurrentWeather(
  latitude: number,
  longitude: number,
): Promise<WeatherReading> {
  const openMeteoWeather = await fetchOpenMeteoWeather(latitude, longitude);

  if (openMeteoWeather !== null) {
    return openMeteoWeather;
  }

  console.info('Falling back to met.no weather provider.', {
    latitude,
    longitude,
  });

  const metNoWeather = await fetchMetNoWeather(latitude, longitude);

  if (metNoWeather !== null) {
    console.info('Weather lookup succeeded with fallback provider.', {
      latitude,
      longitude,
      provider: 'met.no',
    });

    return metNoWeather;
  }

  throw new Error('No weather provider returned complete current conditions.');
}

/**
 * Encapsulates the agent instructions and tool wiring so the entrypoint only
 * needs to manage session lifecycle concerns.
 */
export class Assistant extends voice.Agent {
  constructor(requestEndCall: (waitForPlayout: () => Promise<void>) => void) {
    super({
      instructions: systemInstructions,
      tools: {
        resolveLocation: llm.tool({
          description:
            'Resolve a natural-language place name such as a city, district, state, country, continent, or landmark into coordinates for weather lookups. Invocation condition: call this tool whenever the caller asks for weather for a named place and you do not already have reliable coordinates. If the result is only a state, country, or continent, ask the caller for a more specific city or district instead of proceeding to weather lookup.',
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
              const resolution = await resolveLocation(query);

              if (!resolution) {
                console.info('resolveLocation tool could not identify a place.', {
                  query,
                });

                return 'I could not confidently identify that place. Please tell me the city, state, or country.';
              }

              if (resolution.kind === 'needs_specificity') {
                console.info('resolveLocation tool resolved only a broad region.', {
                  query,
                  placeType: resolution.placeType,
                  displayName: resolution.displayName,
                });

                return `That looks like a ${resolution.placeType}, not a specific weather location. Please tell me the city or district you want weather for.`;
              }

              return JSON.stringify(resolution.location);
            } catch (error) {
              console.warn('resolveLocation tool failed.', {
                query,
                error: formatErrorForLog(error),
              });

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
              const weather = await fetchCurrentWeather(latitude, longitude);
              const temperature = roundWeatherValue(weather.temperatureC);
              const windspeed = roundWeatherValue(weather.windspeedKph);

              return `The current temperature is ${temperature} degrees Celsius with wind speeds around ${windspeed} kilometers per hour.`;
            } catch (error) {
              console.warn('getWeather tool failed.', {
                latitude,
                longitude,
                error: formatErrorForLog(error),
              });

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
              .describe('Three-letter ISO 4217 base currency code, such as USD.'),
            toCurrency: z
              .string()
              .trim()
              .length(3)
              .regex(/^[A-Za-z]{3}$/)
              .describe('Three-letter ISO 4217 target currency code, such as EUR.'),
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
            'End the call after you have already said a brief farewell to the caller in your normal spoken response. Invocation condition: call this tool only when the caller clearly indicates that they are done and the conversation should end now.',
          parameters: z.object({}),
          execute: async (_, { ctx: runCtx }) => {
            requestEndCall(() => runCtx.speechHandle.waitForPlayout());

            throw new voice.StopResponse();
          },
        }),
      },
    });
  }
}
