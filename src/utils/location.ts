import { fetchJson } from './http.ts';

/**
 * Open-Meteo geocoding is good at common city names, but a few cases benefit
 * from local normalization before lookup:
 * - colloquial names such as `dilli`
 * - legacy spellings such as `bombay`
 * - broad regions that technically resolve, but are too vague for point weather
 *
 * Example resolved result:
 * `{ kind: 'resolved', location: { displayName: 'New Delhi, National Capital Territory of Delhi, India', latitude: 28.62137, longitude: 77.2148, country: 'India', admin1: 'National Capital Territory of Delhi' } }`
 *
 * Example broad-region result:
 * `{ kind: 'needs_specificity', placeType: 'country', displayName: 'India' }`
 */
const locationAliasReplacements: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bbharat\b/gi, 'India'],
  [/\bdilli\b/gi, 'New Delhi'],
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

const exactLocationAliases: Readonly<Record<string, string>> = {
  delhi: 'New Delhi',
};

export type ResolvedLocation = {
  displayName: string;
  latitude: number;
  longitude: number;
  country?: string;
  admin1?: string;
};

export type LocationSpecificityIssue = {
  kind: 'needs_specificity';
  placeType: 'country' | 'state' | 'continent';
  displayName: string;
};

export type LocationResolution =
  | { kind: 'resolved'; location: ResolvedLocation }
  | LocationSpecificityIssue;

type GeocodingResult = {
  name?: string;
  country?: string;
  admin1?: string;
  latitude?: number;
  longitude?: number;
  feature_code?: string;
};

const broadRegionFeatureCodes = new Set([
  'CONT',
  'PCL',
  'PCLD',
  'PCLF',
  'PCLH',
  'PCLI',
  'PCLIX',
  'PCLS',
  'ADM1',
]);

function normalizeLocationQuery(query: string): string {
  let normalizedQuery = query.trim();
  const exactAlias = exactLocationAliases[normalizedQuery.toLowerCase()];

  if (exactAlias !== undefined) {
    normalizedQuery = exactAlias;
  }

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

function shouldPreferIndia(normalizedQuery: string, results: GeocodingResult[]): boolean {
  const hasIndiaCandidate = results.some(
    (result) => result.country?.toLowerCase() === 'india',
  );

  if (!hasIndiaCandidate) {
    return false;
  }

  return !results.some((result) => {
    const country = result.country?.toLowerCase();
    return (
      country !== undefined && country !== 'india' && normalizedQuery.includes(country)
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

function getBroadRegionPlaceType(
  featureCode?: string,
): LocationSpecificityIssue['placeType'] | null {
  if (featureCode === undefined) {
    return null;
  }

  if (featureCode === 'CONT') {
    return 'continent';
  }

  if (featureCode.startsWith('PCL')) {
    return 'country';
  }

  if (featureCode === 'ADM1') {
    return 'state';
  }

  return null;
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

function formatGeocodingDisplayName(result: GeocodingResult): string {
  const uniqueParts = [result.name, result.admin1, result.country].filter(
    (part, index, allParts): part is string =>
      Boolean(part) && allParts.indexOf(part) === index,
  );

  return uniqueParts.join(', ');
}

async function searchLocationMatches(query: string): Promise<GeocodingResult[]> {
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
 * Resolve a human-friendly place name into point coordinates for weather lookup.
 *
 * The geocoder may return countries, states, or continents with valid
 * lat/lon values; those are rejected as `needs_specificity` because the weather
 * tool expects a specific city or district.
 */
export async function resolveLocation(query: string): Promise<LocationResolution | null> {
  const candidateQueries = [normalizeLocationQuery(query), query.trim()].filter(
    (candidate, index, allCandidates) =>
      candidate.length > 0 && allCandidates.indexOf(candidate) === index,
  );
  const matches = dedupeGeocodingResults(
    (
      await Promise.all(
        candidateQueries.map((candidateQuery) => searchLocationMatches(candidateQuery)),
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

  const displayName = formatGeocodingDisplayName(match);

  if (broadRegionFeatureCodes.has(match.feature_code ?? '')) {
    const placeType = getBroadRegionPlaceType(match.feature_code);

    if (placeType !== null) {
      return {
        kind: 'needs_specificity',
        placeType,
        displayName,
      };
    }
  }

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

  return {
    kind: 'resolved',
    location,
  };
}
