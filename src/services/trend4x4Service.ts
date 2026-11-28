import { logger } from "../lib/logger.js";
import {
  TREND4X4_PARAMS,
  combineState,
  computeTrend4x4,
  mtfWindow,
  type TrendBar,
  type TrendDir,
  type TrendLinePoint,
  type TrendSignal,
  type TrendState,
  type TrendTimeframe,
} from "../indicators/trend4x4.js";
import {
  fetchCachedAssetKlines,
  fetchSingleAssetKlines,
  type Kline,
  type KlineAssetType,
} from "./klineBatchService.js";

export interface Trend4x4MtfEntry {
  interval: TrendTimeframe;
  /** null — bu timeframe üçün məlumat alına bilmədi və ya tarixçə qısadır */
  fast: TrendDir | null;
  slow: TrendDir | null;
  state: TrendState | null;
}

export interface Trend4x4Response {
  symbol: string;
  type: KlineAssetType;
  interval: TrendTimeframe;
  generatedAt: number;
  params: typeof TREND4X4_PARAMS;
  lines: { fast: TrendLinePoint[]; slow: TrendLinePoint[] };
  signals: TrendSignal[];
  current: {
    fast: TrendDir;
    slow: TrendDir;
    state: TrendState;
    lastSignal: TrendSignal | null;
  } | null;
  mtf: Trend4x4MtfEntry[];
}

const INTERVAL_MS: Record<TrendTimeframe, number> = {
  "1m": 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "4h": 4 * 60 * 60_000,
  "1d": 24 * 60 * 60_000,
  "1w": 7 * 24 * 60 * 60_000,
};

/**
 * Nəticə keşi. Açara cari bar "kovası" daxildir: yeni şam bağlanan kimi açar
 * dəyişir və frontend-in bar-close sorğusu köhnə nəticəni almır. TTL isə eyni
 * bar daxilində eyni chart-ı açan istifadəçilərin upstream-i təkrar
 * çağırmamasını təmin edir.
 */
const RESULT_TTL_MS = { crypto: 15_000, other: 120_000 };
const MAX_RESULT_ENTRIES = 300;
const resultCache = new Map<string, { at: number; ttl: number; data: Trend4x4Response }>();
const inflight = new Map<string, Promise<Trend4x4Response>>();

function pruneResults(): void {
  const now = Date.now();
  for (const [key, entry] of resultCache) {
    if (now - entry.at > entry.ttl) resultCache.delete(key);
  }
  while (resultCache.size > MAX_RESULT_ENTRIES) {
    const oldest = resultCache.keys().next().value;
    if (oldest === undefined) break;
    resultCache.delete(oldest);
  }
}

/** Yalnız bağlanmış şamlar — açıq şam hesablamaya girmir (repaint olmasın) */
function closedBars(klines: Kline[], now: number): TrendBar[] {
  const out: TrendBar[] = [];
  for (const k of klines) {
    if (k.closeTime > now) continue;
    if (![k.high, k.low, k.close].every(Number.isFinite)) continue;
    out.push({ openTime: k.openTime, high: k.high, low: k.low, close: k.close });
  }
  return out;
}

function emptyMtf(interval: TrendTimeframe): Trend4x4MtfEntry {
  return { interval, fast: null, slow: null, state: null };
}

async function buildResponse(
  type: KlineAssetType,
  symbol: string,
  interval: TrendTimeframe,
  limit: number,
): Promise<Trend4x4Response> {
  const now = Date.now();
  // Cari timeframe chart ilə eyni mənbədən və eyni uzunluqda gəlir ki, xətlər
  // chart-dakı şamlarla üst-üstə düşsün.
  const klines = await fetchSingleAssetKlines(type, symbol, interval, limit);
  const main = computeTrend4x4(closedBars(klines, now));

  const others = mtfWindow(interval).filter((tf) => tf !== interval);
  const settled = await Promise.allSettled(
    others.map(async (tf) => {
      const htf = await fetchCachedAssetKlines(type, symbol, tf);
      const r = computeTrend4x4(closedBars(htf, now));
      return { tf, current: r.current };
    }),
  );
  const byTf = new Map<TrendTimeframe, Trend4x4MtfEntry>();
  settled.forEach((s, i) => {
    const tf = others[i];
    if (s.status === "fulfilled" && s.value.current) {
      const { fast, slow } = s.value.current;
      byTf.set(tf, { interval: tf, fast, slow, state: combineState(fast, slow) });
    } else {
      if (s.status === "rejected") {
        logger.warn({ err: s.reason, event: "trend4x4_mtf_failed", interval: tf }, "4x4 MTF fetch failed");
      }
      byTf.set(tf, emptyMtf(tf));
    }
  });

  const mtf = mtfWindow(interval).map((tf) => {
    if (tf !== interval) return byTf.get(tf) ?? emptyMtf(tf);
    if (!main.current) return emptyMtf(tf);
    return { interval: tf, fast: main.current.fast, slow: main.current.slow, state: main.current.state };
  });

  return {
    symbol,
    type,
    interval,
    generatedAt: now,
    params: TREND4X4_PARAMS,
    lines: { fast: main.fast, slow: main.slow },
    signals: main.signals,
    current: main.current,
    mtf,
  };
}

export async function getTrend4x4(
  type: KlineAssetType,
  symbol: string,
  interval: TrendTimeframe,
  limit: number,
): Promise<Trend4x4Response> {
  const bucket = Math.floor(Date.now() / INTERVAL_MS[interval]);
  const key = `${type}:${symbol}:${interval}:${limit}:${bucket}`;
  const ttl = type === "crypto" ? RESULT_TTL_MS.crypto : RESULT_TTL_MS.other;

  const hit = resultCache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.data;

  const pending = inflight.get(key);
  if (pending) return pending;

  const job = buildResponse(type, symbol, interval, limit)
    .then((data) => {
      resultCache.set(key, { at: Date.now(), ttl, data });
      pruneResults();
      return data;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}
