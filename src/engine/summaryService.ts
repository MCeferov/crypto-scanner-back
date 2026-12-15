import { createHash } from "node:crypto";
import { logger } from "../lib/logger.js";
import { fetchAssetKlinesWithMeta, type Kline } from "../services/klineBatchService.js";
import { TF_MS, type EngineTf } from "./core/indicators/engine/mtf.js";
import type { EngineSettings } from "./core/indicators/engine/settings.js";
import type { EngineSummary } from "./core/indicators/engine/summary.js";
import { confirmedBars, htfFor, FINALITY_MS } from "./analyzeService.js";
import { settingsKey } from "./settingsInput.js";
import { getWorkerPool, type EngineWorkerPool } from "./worker/workerPool.js";

/**
 * Cədvəl (heatmap) üçün server xülasəsi (Mərhələ 6). Hər simvol üçün brauzerdəki
 * summarizeEngine ilə EYNİ xəritələmə (ortaq summary.ts) və eyni mühərrik;
 * fərq yalnız datadadır: burada yalnız təsdiqlənmiş şamlar və sabit yuxarı TF-lər
 * (htfFor). Hesablama worker-də, bir sorğudakı bütün simvollar bir tapşırıqda.
 */

export const SUMMARY_MAX_SYMBOLS = 40;
const BARS = 1000;
const HTF_BARS = 1000;
const TTL_MS = 60_000;
const MAX_ENTRIES = 3_000;
const WORKER_TIMEOUT_MS = 60_000;
/** Şam bağlanandan sonra yekunlaşma + keş TTL üçün ehtiyat */
const BUCKET_DELAY_MS = FINALITY_MS + 45_000;

const cache = new Map<string, { at: number; value: EngineSummary | null }>();

function prune(now: number): void {
  for (const [k, v] of cache) if (now - v.at > TTL_MS) cache.delete(k);
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export interface SummaryItem {
  symbol: string;
  summary: EngineSummary | null;
  error?: string;
}

export async function getSummaries(
  symbols: string[],
  tf: EngineTf,
  settings: EngineSettings,
  pool: EngineWorkerPool = getWorkerPool(),
): Promise<SummaryItem[]> {
  const now = Date.now();
  const sk = createHash("sha1").update(settingsKey(settings)).digest("hex").slice(0, 16);
  const bucket = Math.floor((now - BUCKET_DELAY_MS) / TF_MS[tf]);
  const keyOf = (s: string) => `${s}:${tf}:${sk}:${bucket}`;

  const out = new Map<string, SummaryItem>();
  const missing: string[] = [];
  for (const s of symbols) {
    const hit = cache.get(keyOf(s));
    if (hit && now - hit.at < TTL_MS) out.set(s, { symbol: s, summary: hit.value });
    else missing.push(s);
  }

  if (missing.length) {
    const htfs = settings.useMtf ? htfFor(tf) : [];
    const loaded = await Promise.allSettled(
      missing.map(async (symbol) => {
        const load = async (t: EngineTf, limit: number) => {
          // Cədvəl keşi ilə eyni TTL (upstream-ə əlavə yük yox)
          const { data, asOf } = await fetchAssetKlinesWithMeta("crypto", symbol, t, { limit: limit + 2 });
          return confirmedBars(data, t, asOf, now).bars.slice(-limit);
        };
        const [klines, ...h] = await Promise.all([load(tf, BARS), ...htfs.map((t) => load(t, HTF_BARS))]);
        const htf: Record<string, Kline[]> = {};
        htfs.forEach((t, i) => { htf[t] = h[i]; });
        return { symbol, klines, htf };
      }),
    );
    const items: { symbol: string; klines: Kline[]; htf: Record<string, Kline[]> }[] = [];
    loaded.forEach((r, i) => {
      if (r.status === "fulfilled") items.push(r.value);
      else {
        out.set(missing[i], { symbol: missing[i], summary: null, error: "data_unavailable" });
        logger.warn({ err: r.reason, event: "engine_summary_load_failed", symbol: missing[i] }, "Summary data load failed");
      }
    });
    if (items.length) {
      const res = await pool.runSummary({ type: "summary", tf, settings, items }, WORKER_TIMEOUT_MS);
      for (const r of res) {
        out.set(r.symbol, { symbol: r.symbol, summary: r.summary });
        cache.set(keyOf(r.symbol), { at: Date.now(), value: r.summary });
      }
      prune(Date.now());
    }
  }
  return symbols.map((s) => out.get(s) ?? { symbol: s, summary: null, error: "unavailable" });
}

export function __resetSummaryCache(): void {
  cache.clear();
}
