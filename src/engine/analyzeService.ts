import { settingsHash } from "./settingsInput.js";
import { createHash } from "node:crypto";
import { logger } from "../lib/logger.js";
import { fetchAssetKlinesWithMeta, type Kline } from "../services/klineBatchService.js";
import { runEngine, type EngineResult } from "./core/indicators/engine/engine.js";
import {
  closedOnly,
  computeMtfTable,
  MTF_ORDER,
  TF_MS,
  type EngineTf,
  type MtfRow,
} from "./core/indicators/engine/mtf.js";
import type { EngineSettings } from "./core/indicators/engine/settings.js";
import { ENGINE_CORE } from "./core/manifest.js";
import { settingsKey } from "./settingsInput.js";

/**
 * Trading Engine — backend analizi (Mərhələ 2).
 *
 * Hesablama ORTAQ nüvədədir (`./core`, frontend-in mühərrikinin bayt-bayt
 * eyni nüsxəsi). Bu fayl yalnız datanı hazırlayır:
 *
 *   1. Yalnız TƏSDİQLƏNMİŞ şamlar: closeTime < min(indi, asOf − FINALITY_MS).
 *      `asOf` — datanın upstream-dən alındığı an. Keş upstream xətasında köhnə
 *      seriya qaytara bilər; onun son şamı açıq halda keşə düşmüşdürsə, saata
 *      görə "bağlanmış" görünür, amma dəyərləri yarımçıqdır. Bu şərt onu atır.
 *   2. Formalaşan şam heç vaxt hesablamaya girmir (lastBarForming: false).
 *   3. Yuxarı TF-lər də eyni qayda ilə süzülür; mühərrik onları əlavə olaraq
 *      lookahead-siz uyğunlaşdırır (HTF closeTime ≤ əsas şamın closeTime).
 */

/** Binance şamı bağlandıqdan sonra REST cavabında yekunlaşma üçün ehtiyat */
export const FINALITY_MS = 2_000;
/** Əsas TF üçün keşin maksimal yaşı — artımlı yeniləmə ucuzdur (weight 1–2) */
const BASE_MAX_AGE_MS = 5_000;
/** Yuxarı TF-lər üçün */
const HTF_MAX_AGE_MS = 15_000;
/** Mühərrikin istifadə etdiyi yuxarı TF sayı (mtf.ts higherTfs ilə eyni) */
const HTF_COUNT = 2;
/** MTF cədvəli üçün hər TF-də kifayət edən tarixçə */
const MTF_TABLE_BARS = 300;

const RESULT_TTL_MS = 15_000;
const MAX_RESULT_ENTRIES = 200;

export interface AnalyzeRequest {
  symbol: string;
  tf: EngineTf;
  limit: number;
  settings: EngineSettings;
  /** 8 TF-lik MTF cədvəlini də qaytar (əlavə 5–6 seriya oxunur) */
  mtfTable: boolean;
  /**
   * Parametrlərin mənbəyi (hesablamaya təsir etmir — yalnız SignalLog üçün):
   * preset adı və istifadəçinin saxlanmış profili istifadə olunubsa onun id-si.
   */
  profile?: { preset: string; userId: string | null };
}

export interface SeriesMeta {
  tf: EngineTf;
  bars: number;
  firstOpenTime: number | null;
  lastOpenTime: number | null;
  lastCloseTime: number | null;
  /** Datanın upstream-dən alındığı an */
  asOf: number;
  /** Təsdiqlənmiş şam sərhədi: closeTime bundan kiçik olanlar götürülüb */
  cutoff: number;
  /** Hesablamaya girməyən (formalaşan/yekunlaşmamış) son şam sayı */
  droppedBars: number;
}

export interface AnalyzeResponse {
  engine: { hash: string; files: Record<string, string> };
  symbol: string;
  tf: EngineTf;
  generatedAt: number;
  mode: "confirmed-closed-bars";
  input: SeriesMeta & {
    /** Hesablanan şamların SHA-256 imzası — eyni data yoxlaması üçün */
    inputHash: string;
    lastClose: number | null;
    /** Son təsdiqlənmiş şamın dəyərləri — WebSocket-in yekun şamı ilə tutuşdurmaq üçün */
    lastBar: { openTime: number; open: number; high: number; low: number; close: number; volume: number } | null;
    /**
     * Ən son bağlanmış şamdan neçə şam geridə qalırıq (0 = aktual). >0 olur,
     * məs. upstream xətasında köhnə keş verildikdə — nəticə köhnədir.
     */
    lagBars: number;
    htf: SeriesMeta[];
    htfMissing: EngineTf[];
  };
  settings: EngineSettings;
  /** Hesablama parametrlərinin SHA-256 imzası (SignalLog filtri, ?settingsHash=) */
  settingsHash: string;
  result: EngineResult;
  mtf?: MtfRow[];
}

/**
 * Siqnal jurnalına (SignalLog) yalnız bu tarixçə pəncərəsi ilə hesablanan
 * kanallar yazır. Adaptiv hədd və performans düzəlişi pəncərədən asılıdır —
 * fərqli `limit` eyni şamda fərqli siqnal verə bilər, unikal açar isə pəncərəni
 * bilmir. = frontend panelinin PANEL_MAX_BARS-ı və email abunəlik kanalları.
 */
export const SIGNAL_LOG_LIMIT = 1500;

/** Yalnız sonlu dəyərli və `cutoff`-dan əvvəl bağlanmış şamlar */
export function confirmedBars(klines: Kline[], tf: EngineTf, asOf: number, now: number): { bars: Kline[]; cutoff: number } {
  const cutoff = Math.min(now, asOf - FINALITY_MS);
  // Ortaq nüvədəki closedOnly ilə eyni meyar (closeTime < cutoff) — sondan kəsir
  const closed = closedOnly(klines, cutoff, TF_MS[tf]);
  const bars = closed.filter(
    (k) =>
      Number.isFinite(k.open) && Number.isFinite(k.high) && Number.isFinite(k.low) &&
      Number.isFinite(k.close) && Number.isFinite(k.volume),
  );
  return { bars, cutoff };
}

function lastBarOf(bars: Kline[]): AnalyzeResponse["input"]["lastBar"] {
  const k = bars[bars.length - 1];
  return k ? { openTime: k.openTime, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume } : null;
}

export function klineHash(bars: Kline[]): string {
  const h = createHash("sha256");
  for (const k of bars) h.update(`${k.openTime},${k.open},${k.high},${k.low},${k.close},${k.volume};`);
  return h.digest("hex");
}

function meta(tf: EngineTf, raw: Kline[], bars: Kline[], asOf: number, cutoff: number): SeriesMeta {
  return {
    tf,
    bars: bars.length,
    firstOpenTime: bars[0]?.openTime ?? null,
    lastOpenTime: bars[bars.length - 1]?.openTime ?? null,
    lastCloseTime: bars[bars.length - 1]?.closeTime ?? null,
    asOf,
    cutoff,
    droppedBars: raw.length - closedOnly(raw, cutoff, TF_MS[tf]).length,
  };
}

/** `tf`-dən sonrakı HTF_COUNT TF (mühərrikin higherTfs seçimi ilə eyni sıra) */
export function htfFor(tf: EngineTf): EngineTf[] {
  const idx = MTF_ORDER.indexOf(tf);
  return MTF_ORDER.slice(idx + 1, idx + 1 + HTF_COUNT) as EngineTf[];
}

async function loadConfirmed(symbol: string, tf: EngineTf, limit: number, maxAgeMs: number, now: number) {
  // +2: sondan atılacaq formalaşan/yekunlaşmamış şamlar üçün ehtiyat
  const { data, asOf } = await fetchAssetKlinesWithMeta("crypto", symbol, tf, { limit: limit + 2, maxAgeMs });
  const { bars, cutoff } = confirmedBars(data, tf, asOf, now);
  const trimmed = bars.length > limit ? bars.slice(-limit) : bars;
  return { bars: trimmed, meta: meta(tf, data, trimmed, asOf, cutoff) };
}

export async function buildAnalysis(req: AnalyzeRequest, now = Date.now()): Promise<AnalyzeResponse> {
  const { symbol, tf, limit, settings } = req;
  const htfList = settings.useMtf ? htfFor(tf) : [];
  const tableList = req.mtfTable ? MTF_ORDER.filter((t) => t !== tf && !htfList.includes(t)) : [];
  // Əsas və yuxarı TF-lər paralel oxunur (ardıcıl iki upstream gediş-gəlişi
  // canlı rejimdə şam bağlanmasından hadisəyə gecikməni ikiqat artırırdı).
  const htfJob = Promise.allSettled(
    [...htfList, ...tableList].map((t) => loadConfirmed(symbol, t, Math.max(MTF_TABLE_BARS, 1000), HTF_MAX_AGE_MS, now)),
  );
  let base: Awaited<ReturnType<typeof loadConfirmed>>;
  try {
    base = await loadConfirmed(symbol, tf, limit, BASE_MAX_AGE_MS, now);
  } catch (err) {
    await htfJob; // yarımçıq işlər arxada qalmasın
    throw err;
  }
  const settled = await htfJob;

  const htfMap: Record<string, Kline[]> = {};
  const htfMeta: SeriesMeta[] = [];
  const htfMissing: EngineTf[] = [];
  const tableMap: Record<string, Kline[]> = { [tf]: base.bars };
  [...htfList, ...tableList].forEach((t, i) => {
    const s = settled[i];
    if (s.status === "fulfilled") {
      tableMap[t] = s.value.bars;
      if (htfList.includes(t)) {
        htfMap[t] = s.value.bars;
        htfMeta.push(s.value.meta);
      }
    } else {
      if (htfList.includes(t)) htfMissing.push(t);
      logger.warn({ err: s.reason, event: "engine_htf_failed", symbol, interval: t }, "Engine HTF fetch failed");
    }
  });

  const result = runEngine({ klines: base.bars, tf, htf: htfMap, settings, lastBarForming: false });

  // Bu an mütləq olmalı olan son şam: BUCKET_DELAY-dən əvvəl bağlanmış ən son
  // şam. Ondan geridəyiksə data həqiqətən köhnədir (normal yekunlaşma
  // pəncərəsi — şam bağlanandan sonrakı ilk bir neçə saniyə — sayılmır).
  const tfMs = TF_MS[tf];
  const expectedLastOpen = Math.floor((now - BUCKET_DELAY_MS) / tfMs) * tfMs - tfMs;
  const lastOpen = base.meta.lastOpenTime;
  const lagBars = lastOpen == null ? 0 : Math.max(0, Math.round((expectedLastOpen - lastOpen) / tfMs));

  const response: AnalyzeResponse = {
    engine: { hash: ENGINE_CORE.hash, files: ENGINE_CORE.files },
    symbol,
    tf,
    generatedAt: now,
    mode: "confirmed-closed-bars",
    input: {
      ...base.meta,
      inputHash: klineHash(base.bars),
      lastClose: base.bars[base.bars.length - 1]?.close ?? null,
      lastBar: lastBarOf(base.bars),
      lagBars,
      htf: htfMeta,
      htfMissing,
    },
    settings,
    settingsHash: settingsHash(settings),
    result,
  };
  // computeMtfTable öz closedOnly-sini `now` ilə çağırır — seriyalar artıq
  // təsdiqlənib, ona görə sonsuz "indi" heç nəyi əlavə kəsmir.
  if (req.mtfTable) response.mtf = computeMtfTable(tableMap, Number.MAX_SAFE_INTEGER);
  return response;
}

// ── Nəticə keşi ──
// Açara "kova" daxildir: şam bağlandıqdan FINALITY + BASE_MAX_AGE sonra açar
// dəyişir, beləliklə yeni şam yekunlaşan kimi yenidən hesablanır, ondan əvvəl
// isə eyni nəticə paylaşılır (eyni chart-ı açan istifadəçilər CPU yandırmır).
const BUCKET_DELAY_MS = FINALITY_MS + BASE_MAX_AGE_MS + 1_000;
const resultCache = new Map<string, { at: number; data: AnalyzeResponse }>();
const inflight = new Map<string, Promise<AnalyzeResponse>>();

function pruneResults(): void {
  const now = Date.now();
  for (const [key, entry] of resultCache) {
    if (now - entry.at > RESULT_TTL_MS) resultCache.delete(key);
  }
  while (resultCache.size > MAX_RESULT_ENTRIES) {
    const oldest = resultCache.keys().next().value;
    if (oldest === undefined) break;
    resultCache.delete(oldest);
  }
}

export function analysisCacheKey(req: AnalyzeRequest, now: number): string {
  const bucket = Math.floor((now - BUCKET_DELAY_MS) / TF_MS[req.tf]);
  const sk = createHash("sha1").update(settingsKey(req.settings)).digest("hex").slice(0, 16);
  return `${req.symbol}:${req.tf}:${req.limit}:${req.mtfTable ? 1 : 0}:${sk}:${bucket}`;
}

export async function analyzeEngine(req: AnalyzeRequest): Promise<AnalyzeResponse> {
  const now = Date.now();
  const key = analysisCacheKey(req, now);
  const hit = resultCache.get(key);
  if (hit && now - hit.at < RESULT_TTL_MS) return hit.data;

  const pending = inflight.get(key);
  if (pending) return pending;

  const job = buildAnalysis(req, now)
    .then((data) => {
      // Geridə qalan (köhnə keşdən) nəticə saxlanmır — növbəti sorğu yenidən cəhd etsin
      if (data.input.lagBars === 0) {
        resultCache.set(key, { at: Date.now(), data });
        pruneResults();
      }
      return data;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

export function __resetEngineCache(): void {
  resultCache.clear();
  inflight.clear();
}
