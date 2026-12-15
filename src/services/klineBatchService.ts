import { logger } from "../lib/logger.js";
import { BinanceUnavailableError, binanceJson, getBinanceGateStats, klineWeight } from "../lib/binanceGate.js";
import { fetchYahooKlines, type KlineAssetType } from "./yahooKlineService.js";

export type { KlineAssetType };

const BINANCE_BASE = process.env.BINANCE_API_BASE ?? "https://api.binance.com/api/v3";
/** Cədvəl/indikator — MACD EMA sabitliyi üçün kifayət qədər tarixçə (detail ilə uyğun) */
export const KLINE_LIMIT = 1000;
/** Chart üçün ən uzun saxlanılan seriya — daha uzun istək kəsilir */
const MAX_STORED_BARS = 5000;
/** Bütün (symbol×interval) tapşırıqları üçün pool — real upstream axını binanceGate-də məhdudlaşır */
const MAX_CONCURRENT = 16;
/**
 * Yahoo tasks get their own, much smaller pool. They queue behind a shared
 * upstream gate, and in a single pool enough blocked Yahoo tasks would occupy
 * every slot a Binance task could have used.
 */
const YAHOO_TASK_CONCURRENT = 8;

const INTERVAL_MS: Record<string, number> = {
  "1m": 60_000, "3m": 3 * 60_000, "5m": 5 * 60_000, "15m": 15 * 60_000, "30m": 30 * 60_000,
  "1h": 3_600_000, "2h": 2 * 3_600_000, "4h": 4 * 3_600_000, "6h": 6 * 3_600_000,
  "12h": 12 * 3_600_000, "1d": 86_400_000, "3d": 3 * 86_400_000, "1w": 7 * 86_400_000,
};

/**
 * Kripto seriyaları artımlı yenilənir: keşdə olan seriya köhnələndə Binance-dən
 * yalnız son bir neçə şam (weight 1) çəkilir və birləşdirilir. Əvvəllər hər
 * 90 saniyədən bir tam 1000 şam (weight 5, ~150 KB) yenidən yüklənirdi.
 * Ona görə TTL-i qısa saxlamaq indi ucuzdur.
 */
const CRYPTO_TTL_MS: Record<string, number> = {
  "1m": 20_000, "3m": 30_000, "5m": 30_000, "15m": 45_000, "30m": 45_000,
};
const CRYPTO_TTL_DEFAULT_MS = 60_000;
/** Chart açılışı/TF dəyişməsi — canlı şamlar WebSocket-dən gəlir, bir neçə saniyə kifayətdir */
const CHART_MAX_AGE_MS = 5_000;

/**
 * Yahoo rate-limits far harder than Binance and its candles only move once per
 * bar, so each timeframe keeps its series roughly as long as the bar it
 * describes: a 1m series is stale in a minute, a daily one holds for an hour.
 */
const YAHOO_TTL_MS: Record<string, number> = {
  "1m": 60_000,
  "5m": 5 * 60_000,
  "15m": 10 * 60_000,
  "30m": 15 * 60_000,
  "1h": 30 * 60_000,
  "4h": 45 * 60_000,
  "1d": 60 * 60_000,
  "1w": 3 * 60 * 60_000,
};
const YAHOO_TTL_FALLBACK_MS = 15 * 60_000;

function ttlFor(type: KlineAssetType, interval: string): number {
  return type === "crypto"
    ? CRYPTO_TTL_MS[interval] ?? CRYPTO_TTL_DEFAULT_MS
    : YAHOO_TTL_MS[interval] ?? YAHOO_TTL_FALLBACK_MS;
}

export interface Kline {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  takerBuyVolume?: number;
  closeTime: number;
}

export interface KlineAsset {
  id: string;
  symbol: string;
  type: KlineAssetType;
}

interface CacheEntry {
  /** Son uğurlu yenilənmə */
  at: number;
  /** Son istifadə — LRU təmizləməsi üçün */
  used: number;
  data: Kline[];
  /** Upstream-də daha köhnə tarixçə yoxdur (istənəndən az qaytardı) */
  exhausted: boolean;
  /**
   * Bu datanı verən upstream sorğusunun BAŞLADIĞI an. closeTime-ı bundan
   * əvvəl olan şam həmin cavabda artıq yekun idi. `at`-dan fərqli olaraq
   * sorğunun müddəti daxil deyil, ona görə "təsdiqlənmiş şam" sərhədi üçün
   * etibarlı aşağı hədddir (bax fetchAssetKlinesWithMeta).
   */
  asOf: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<CacheEntry>>();
const MAX_CACHE_ENTRIES = 1500;
/** Köhnəlmiş seriya da dəyərlidir (artımlı yeniləmə və upstream xətasında ehtiyat), ona görə uzun saxlanılır */
const IDLE_EVICT_MS = 30 * 60_000;

let counters = { hits: 0, incremental: 0, full: 0, staleServed: 0, failures: 0 };

function pruneKlineCache(): void {
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (now - entry.used > IDLE_EVICT_MS) cache.delete(key);
  }
  if (cache.size <= MAX_CACHE_ENTRIES) return;
  // Ən az istifadə olunanları at
  const byUse = [...cache.entries()].sort((a, b) => a[1].used - b[1].used);
  for (const [key] of byUse) {
    if (cache.size <= MAX_CACHE_ENTRIES) break;
    if (!inflight.has(key)) cache.delete(key);
  }
}

setInterval(pruneKlineCache, 5 * 60_000).unref?.();

const PREWARM_SYMBOLS = [
  "BTCUSDT", "ETHUSDT", "BNBUSDT", "SOLUSDT", "XRPUSDT",
  "DOGEUSDT", "ADAUSDT", "AVAXUSDT", "LINKUSDT", "DOTUSDT",
];
const PREWARM_INTERVALS = ["15m", "1h", "4h"];

function cacheKey(assetId: string, interval: string): string {
  return `${assetId}:${interval}`;
}

export function normalizeKlineAsset(type: KlineAssetType, symbol: string): KlineAsset {
  const sym = symbol.toUpperCase();
  if (type === "crypto") {
    const trading = sym.endsWith("USDT") ? sym : `${sym}USDT`;
    const base = trading.replace(/USDT$/, "");
    return { id: `crypto:${base}`, symbol: trading, type: "crypto" };
  }
  return { id: `${type}:${sym}`, symbol: sym, type };
}

export interface FetchKlineOpts {
  /** Keşi köhnə say — kriptoda bu yalnız artımlı yeniləmə deməkdir (ucuz) */
  bypassCache?: boolean;
  limit?: number;
  /** Bu qədər yaşlı keş qəbul olunur (default: TF-ə görə TTL) */
  maxAgeMs?: number;
  /** Çağıran getdisə (SSE bağlandı) qalan tapşırıqları atla */
  signal?: AbortSignal;
}

function parseRaw(raw: (number | string)[][]): Kline[] {
  return raw.map((k) => ({
    openTime: Number(k[0]),
    open: parseFloat(String(k[1])),
    high: parseFloat(String(k[2])),
    low: parseFloat(String(k[3])),
    close: parseFloat(String(k[4])),
    volume: parseFloat(String(k[5])),
    takerBuyVolume: k[9] != null ? parseFloat(String(k[9])) : undefined,
    closeTime: Number(k[6]),
  }));
}

async function binanceKlinePage(
  symbol: string,
  interval: string,
  limit: number,
  range: { startTime?: number; endTime?: number } = {},
): Promise<Kline[]> {
  // Built through URLSearchParams rather than interpolated: symbol arrives
  // from the request body, and an unescaped "&" in it would append arbitrary
  // parameters to the upstream call we make on the caller's behalf.
  const params = new URLSearchParams({ symbol, interval, limit: String(limit) });
  if (range.startTime != null) params.set("startTime", String(range.startTime));
  if (range.endTime != null) params.set("endTime", String(range.endTime));
  const raw = await binanceJson<(number | string)[][]>(
    `${BINANCE_BASE}/klines?${params.toString()}`,
    klineWeight(limit),
  );
  return parseRaw(raw);
}

/** Sondan geriyə səhifələyərək `limit` şam çəkir */
async function binanceFullSeries(symbol: string, interval: string, limit: number): Promise<{ data: Kline[]; exhausted: boolean }> {
  let all: Kline[] = [];
  let endTime: number | undefined;
  let exhausted = false;

  while (all.length < limit) {
    const batchSize = Math.min(1000, limit - all.length);
    const batch = await binanceKlinePage(symbol, interval, batchSize, { endTime });
    if (batch.length === 0) { exhausted = true; break; }
    all = batch.concat(all);
    endTime = batch[0].openTime - 1;
    if (batch.length < batchSize) { exhausted = true; break; }
  }
  return { data: dedupeSorted(all).slice(-limit), exhausted };
}

function dedupeSorted(list: Kline[]): Kline[] {
  const byTime = new Map<number, Kline>();
  for (const k of list) byTime.set(k.openTime, k);
  return [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
}

/**
 * Keşdəki seriyanı sonuncu (bəlkə hələ açıq olan) şamdan başlayaraq yeniləyir.
 * Sonuncu şam həmişə yenidən çəkilir, çünki keşə açıq halda düşmüş ola bilər.
 */
async function binanceIncremental(symbol: string, interval: string, entry: CacheEntry): Promise<Kline[] | null> {
  const last = entry.data[entry.data.length - 1];
  const tfMs = INTERVAL_MS[interval];
  if (!last || !tfMs) return null;
  const missing = Math.ceil((Date.now() - last.openTime) / tfMs) + 2;
  if (missing > 1000) return null; // çox köhnədir — tam yüklə
  const fresh = await binanceKlinePage(symbol, interval, Math.max(2, missing), { startTime: last.openTime });
  if (fresh.length === 0) return entry.data;
  const keepUntil = fresh[0].openTime;
  const head = entry.data.filter((k) => k.openTime < keepUntil);
  const merged = head.concat(fresh);
  return merged.length > MAX_STORED_BARS ? merged.slice(-MAX_STORED_BARS) : merged;
}

function deepEnough(entry: CacheEntry, limit: number): boolean {
  return entry.exhausted || entry.data.length >= limit;
}

/**
 * Bir (asset, interval) seriyasını təmin edir: keş → artımlı yeniləmə → tam
 * yükləmə. Eyni açar üçün eyni anda gələn sorğular BİR upstream işini bölüşür
 * (əvvəllər chart + 4x4 trend + cədvəl eyni seriyanı ayrı-ayrı çəkirdi).
 * Upstream uğursuz olsa, köhnə keş varsa o qaytarılır — boş qrafik əvəzinə.
 */
async function ensureSeries(asset: KlineAsset, interval: string, limit: number, maxAgeMs: number): Promise<Kline[]> {
  return (await ensureSeriesEntry(asset, interval, limit, maxAgeMs)).data;
}

interface SeriesView {
  data: Kline[];
  asOf: number;
}

async function ensureSeriesEntry(asset: KlineAsset, interval: string, limit: number, maxAgeMs: number): Promise<SeriesView> {
  const key = cacheKey(asset.id, interval);
  const want = Math.min(MAX_STORED_BARS, Math.max(1, limit));

  for (let round = 0; round < 3; round++) {
    const entry = cache.get(key);
    if (entry) entry.used = Date.now();
    if (entry && deepEnough(entry, want) && Date.now() - entry.at <= maxAgeMs) {
      counters.hits++;
      return { data: entry.data.length > want ? entry.data.slice(-want) : entry.data, asOf: entry.asOf };
    }

    const running = inflight.get(key);
    if (running) {
      // Başqa sorğu artıq yeniləyir — onu gözlə və yenidən yoxla
      await running.catch(() => undefined);
      const after = cache.get(key);
      if (after && deepEnough(after, want) && Date.now() - after.at <= Math.max(maxAgeMs, 2_000)) {
        counters.hits++;
        return { data: after.data.length > want ? after.data.slice(-want) : after.data, asOf: after.asOf };
      }
      continue;
    }

    const job = refreshSeries(asset, interval, want, entry);
    inflight.set(key, job);
    try {
      const fresh = await job;
      return { data: fresh.data.length > want ? fresh.data.slice(-want) : fresh.data, asOf: fresh.asOf };
    } catch (err) {
      counters.failures++;
      if (entry && entry.data.length > 0) {
        counters.staleServed++;
        if (!(err instanceof BinanceUnavailableError)) {
          logger.warn({ err, event: "kline_stale_served", key }, "Upstream failed, serving cached series");
        }
        return { data: entry.data.length > want ? entry.data.slice(-want) : entry.data, asOf: entry.asOf };
      }
      throw err;
    } finally {
      inflight.delete(key);
    }
  }
  // Çox nadir: hər dövrdə başqası yeniləyirdi — nə varsa onu ver
  const entry = cache.get(key);
  if (entry) return { data: entry.data.slice(-want), asOf: entry.asOf };
  throw new Error(`Kline series unavailable: ${key}`);
}

async function refreshSeries(asset: KlineAsset, interval: string, want: number, entry: CacheEntry | undefined): Promise<CacheEntry> {
  const key = cacheKey(asset.id, interval);
  const startedAt = Date.now();
  let next: CacheEntry;

  if (asset.type === "crypto") {
    let data: Kline[] | null = null;
    let exhausted = entry?.exhausted ?? false;
    if (entry && deepEnough(entry, want)) {
      data = await binanceIncremental(asset.symbol, interval, entry);
      if (data) counters.incremental++;
    }
    if (!data) {
      counters.full++;
      const full = await binanceFullSeries(asset.symbol, interval, Math.max(want, KLINE_LIMIT));
      data = full.data;
      exhausted = full.exhausted;
    }
    next = { at: Date.now(), used: Date.now(), data, exhausted, asOf: startedAt };
  } else {
    counters.full++;
    // Yahoo sabit "range" qaytarır — daha dərin tarixçə yoxdur.
    const data = await fetchYahooKlines(asset.type, asset.symbol, interval, MAX_STORED_BARS);
    next = { at: Date.now(), used: Date.now(), data, exhausted: true, asOf: startedAt };
  }

  // Boş cavab mövcud seriyanı silməsin (Yahoo bəzən boş "result" qaytarır)
  if (next.data.length === 0 && entry && entry.data.length > 0) {
    throw new Error(`Empty upstream series for ${key}`);
  }
  cache.set(key, next);
  if (cache.size > MAX_CACHE_ENTRIES) pruneKlineCache();
  return next;
}

async function fetchAssetKline(
  asset: KlineAsset,
  interval: string,
  opts: FetchKlineOpts = {},
): Promise<Kline[]> {
  const limit = opts.limit ?? KLINE_LIMIT;
  const maxAge = opts.bypassCache ? 0 : opts.maxAgeMs ?? ttlFor(asset.type, interval);
  // Yahoo üçün bypass tam yenidən yükləmə deməkdir və rate-limit riski var —
  // ən azı 1m TTL-i qoruyuruq.
  const effectiveMaxAge = asset.type === "crypto" ? maxAge : Math.max(maxAge, 60_000);
  return ensureSeries(asset, interval, limit, effectiveMaxAge);
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  let idx = 0;
  async function next(): Promise<void> {
    while (idx < items.length) {
      if (signal?.aborted) return;
      const i = idx++;
      await worker(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()));
}

export async function batchFetchKlinesForAssets(
  assets: KlineAsset[],
  intervals: string[],
  onAsset?: (
    id: string,
    klines: Record<string, Kline[]>,
    done: number,
    total: number,
  ) => void,
  opts: FetchKlineOpts = {},
): Promise<Record<string, Record<string, Kline[]>>> {
  const result: Record<string, Record<string, Kline[]>> = {};
  const intervalCount = intervals.length;
  const total = assets.length;
  let done = 0;
  const started = Date.now();

  for (const asset of assets) {
    result[asset.id] = {};
  }

  type Task = { asset: KlineAsset; interval: string };
  const tasks: Task[] = [];
  for (const asset of assets) {
    for (const interval of intervals) {
      tasks.push({ asset, interval });
    }
  }

  const completedIntervals = new Map<string, number>();

  // A failed symbol yields an empty series for that interval and nothing more —
  // one delisted ticker or Yahoo hiccup must never sink the whole batch/stream.
  const runTask = async ({ asset, interval }: Task): Promise<void> => {
    try {
      result[asset.id][interval] = await fetchAssetKline(asset, interval, opts);
    } catch {
      result[asset.id][interval] = [];
    }
    const count = (completedIntervals.get(asset.id) ?? 0) + 1;
    completedIntervals.set(asset.id, count);
    if (count === intervalCount) {
      done++;
      try {
        onAsset?.(asset.id, result[asset.id], done, total);
      } catch {
        // A throwing callback (e.g. res.write on a disconnected SSE client)
        // must not abort the remaining pool tasks.
      }
    }
  };

  const cryptoTasks = tasks.filter(t => t.asset.type === "crypto");
  const yahooTasks = tasks.filter(t => t.asset.type !== "crypto");
  await Promise.all([
    runPool(cryptoTasks, MAX_CONCURRENT, runTask, opts.signal),
    runPool(yahooTasks, YAHOO_TASK_CONCURRENT, runTask, opts.signal),
  ]);

  logger.debug({
    event: "klines_assets_batch_done",
    assets: total,
    intervals: intervalCount,
    series: tasks.length,
    aborted: opts.signal?.aborted ?? false,
    ms: Date.now() - started,
  });

  return result;
}

export async function fetchSingleAssetKlines(
  type: KlineAssetType,
  symbol: string,
  interval: string,
  limit = KLINE_LIMIT,
): Promise<Kline[]> {
  const asset = normalizeKlineAsset(type, symbol);
  // Chart həmişə təzə olmalıdır, amma kriptoda "təzə" artımlı yeniləmə ilə
  // ucuzdur; Yahoo isə cədvəllə eyni TTL keşindən verilir.
  return fetchAssetKline(asset, interval, {
    limit,
    maxAgeMs: asset.type === "crypto" ? CHART_MAX_AGE_MS : undefined,
  });
}

/**
 * Tək asset, keşdən (heatmap ilə eyni TTL keşi, tam KLINE_LIMIT seriya).
 * İndikator xidmətləri böyük timeframe-ləri buradan alır ki, hər sorğu
 * upstream-ə getməsin.
 */
export async function fetchCachedAssetKlines(
  type: KlineAssetType,
  symbol: string,
  interval: string,
): Promise<Kline[]> {
  return fetchAssetKline(normalizeKlineAsset(type, symbol), interval);
}

/**
 * Backtest üçün uzun tarixçə (keşdən keçmir — bir dəfəlik iş, keşi
 * doldurmasın). Səhifələr 1000-lik; hər səhifə binanceGate weight büdcəsindən
 * keçir, ona görə böyük backtest də IP ban riski yaratmır. `asOf` — sorğu
 * başlamazdan əvvəlki an (təsdiqlənmiş şam sərhədi üçün).
 */
export async function fetchBinanceHistory(
  symbol: string,
  interval: string,
  limit: number,
): Promise<{ data: Kline[]; asOf: number; exhausted: boolean }> {
  const asOf = Date.now();
  const full = await binanceFullSeries(symbol, interval, limit);
  return { data: full.data, asOf, exhausted: full.exhausted };
}

/**
 * Trading Engine üçün: seriya + onun upstream-dən alındığı an (`asOf`).
 * Çağıran `closeTime < asOf` şərti ilə yalnız həmin cavabda artıq yekun olan
 * şamları götürə bilər. Bu vacibdir, çünki upstream xətasında keş köhnə
 * seriyanı qaytarır — onun son şamı keşə açıq halda düşmüş ola bilər və saata
 * görə "bağlanmış" görünsə də dəyərləri yarımçıqdır.
 */
export async function fetchAssetKlinesWithMeta(
  type: KlineAssetType,
  symbol: string,
  interval: string,
  opts: { limit?: number; maxAgeMs?: number } = {},
): Promise<{ data: Kline[]; asOf: number }> {
  const asset = normalizeKlineAsset(type, symbol);
  const limit = opts.limit ?? KLINE_LIMIT;
  const maxAge = opts.maxAgeMs ?? ttlFor(asset.type, interval);
  const effectiveMaxAge = asset.type === "crypto" ? maxAge : Math.max(maxAge, 60_000);
  return ensureSeriesEntry(asset, interval, limit, effectiveMaxAge);
}

export function getKlineCacheStats() {
  return {
    entries: cache.size,
    inflight: inflight.size,
    counters,
    cryptoTtlMs: CRYPTO_TTL_MS,
    yahooTtlMs: YAHOO_TTL_MS,
    binance: getBinanceGateStats(),
  };
}

/** Yalnız testlər üçün */
export function __resetKlineCache(): void {
  cache.clear();
  inflight.clear();
  counters = { hits: 0, incremental: 0, full: 0, staleServed: 0, failures: 0 };
}

/** Server start-da top coinləri cache-ə yüklə — ilk istifadəçi gözləmir */
export function prewarmKlineCache(): void {
  const assets = PREWARM_SYMBOLS.map((s) => normalizeKlineAsset("crypto", s));
  void batchFetchKlinesForAssets(assets, PREWARM_INTERVALS)
    .then(() => logger.info({ event: "klines_prewarm_done", entries: cache.size }))
    .catch(() => { /* ignore prewarm failures */ });
}
