import { CITY_CENTRES } from './catalog/geo.js';

/**
 * Current weather per city, for suggestions only ("rainy evening in Mumbai").
 *
 * Source: Open-Meteo's public forecast API (no key). The only thing sent is a
 * city-centre coordinate from our own table, never a user's address or id.
 * Weather is a nicety: every failure (timeout, bad payload, disabled) is a
 * silent null and nothing else in the app depends on it.
 */
export type WeatherCondition = 'storm' | 'rain' | 'fog' | 'hot' | 'cold' | 'cloudy' | 'pleasant';

export interface Weather {
  city: string;
  temp_c: number;
  condition: WeatherCondition;
  /** Short human phrase, e.g. "24°C and raining". */
  summary: string;
  observed_at: string;
}

export interface WeatherService {
  readonly enabled: boolean;
  /** Cached value only; never waits. Starts a background refresh when stale. */
  peek(city: string): Weather | null;
  /** Waits up to `timeoutMs` for a fresh value. */
  get(city: string, timeoutMs?: number): Promise<Weather | null>;
}

const TTL_MS = 20 * 60_000;
const FAILURE_BACKOFF_MS = 2 * 60_000;

/** WMO weather interpretation codes -> the handful of conditions that change what people want to eat. */
export function classify(tempC: number, weatherCode: number, precipitationMm: number): WeatherCondition {
  if (weatherCode >= 95) return 'storm';
  if ((weatherCode >= 51 && weatherCode <= 67) || (weatherCode >= 80 && weatherCode <= 82) || precipitationMm >= 0.3) return 'rain';
  if (weatherCode === 45 || weatherCode === 48) return 'fog';
  if (tempC >= 33) return 'hot';
  if (tempC <= 17) return 'cold';
  if (weatherCode === 3) return 'cloudy';
  return 'pleasant';
}

const PHRASE: Record<WeatherCondition, string> = {
  storm: 'thunderstorms',
  rain: 'raining',
  fog: 'foggy',
  hot: 'hot',
  cold: 'chilly',
  cloudy: 'overcast',
  pleasant: 'clear',
};

export function createWeather(opts: { enabled: boolean; now?: () => Date; fetchImpl?: typeof fetch }): WeatherService {
  const now = opts.now ?? (() => new Date());
  const doFetch = opts.fetchImpl ?? fetch;
  const cache = new Map<string, { value: Weather | null; at: number }>();
  const inflight = new Map<string, Promise<Weather | null>>();

  async function load(city: string): Promise<Weather | null> {
    const centre = CITY_CENTRES[city];
    if (!centre) return null;
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${centre.lat.toFixed(2)}&longitude=${centre.lng.toFixed(2)}&current=temperature_2m,precipitation,weather_code`;
    const res = await doFetch(url, { signal: AbortSignal.timeout(4000), headers: { Accept: 'application/json' } });
    if (!res.ok) return null;
    const body = (await res.json()) as { current?: { temperature_2m?: unknown; precipitation?: unknown; weather_code?: unknown } };
    const temp = Number(body.current?.temperature_2m);
    const code = Number(body.current?.weather_code);
    const rain = Number(body.current?.precipitation ?? 0);
    if (!Number.isFinite(temp) || !Number.isFinite(code) || temp < -60 || temp > 60) return null;
    const condition = classify(temp, code, Number.isFinite(rain) ? rain : 0);
    return { city, temp_c: Math.round(temp), condition, summary: `${Math.round(temp)}°C and ${PHRASE[condition]}`, observed_at: now().toISOString() };
  }

  function refresh(city: string): Promise<Weather | null> {
    const running = inflight.get(city);
    if (running) return running;
    const job = load(city)
      .catch(() => null)
      .then((value) => {
        cache.set(city, { value, at: now().getTime() });
        inflight.delete(city);
        return value;
      });
    inflight.set(city, job);
    return job;
  }

  function fresh(city: string): { value: Weather | null } | null {
    const hit = cache.get(city);
    if (!hit) return null;
    const age = now().getTime() - hit.at;
    return age < (hit.value ? TTL_MS : FAILURE_BACKOFF_MS) ? { value: hit.value } : null;
  }

  return {
    enabled: opts.enabled,
    peek(city) {
      if (!opts.enabled) return null;
      const hit = fresh(city);
      if (!hit) void refresh(city);
      return hit?.value ?? cache.get(city)?.value ?? null;
    },
    async get(city, timeoutMs = 1500) {
      if (!opts.enabled) return null;
      const hit = fresh(city);
      if (hit) return hit.value;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      });
      try {
        return await Promise.race([refresh(city), timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
