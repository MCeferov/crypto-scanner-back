import { Router, type IRouter } from "express";
import { envInt, rateLimit } from "../middleware/rateLimit.js";
import { logger } from "../lib/logger.js";
import { BinanceHttpError, BinanceUnavailableError, binanceJson, klineWeight } from "../lib/binanceGate.js";

const router: IRouter = Router();
const BINANCE_BASE = process.env.BINANCE_API_BASE ?? "https://api.binance.com/api/v3";

/** Only the endpoints the frontend actually uses — this is not an open relay. */
const ALLOWED_PATHS = new Set([
  "ticker/24hr",
  "ticker/price",
  "klines",
  "exchangeInfo",
  "ping",
  "time",
]);

/**
 * Parameters are allowlisted by name *and* checked by value. Forwarding the
 * query string wholesale turns this route into a way to compose arbitrary calls
 * against Binance from our IP — and it is our IP that gets banned for it.
 */
const PARAM_RULES: Record<string, RegExp> = {
  symbol: /^[A-Z0-9]{1,20}$/,
  // Binance takes this as a JSON array literal, e.g. ["BTCUSDT","ETHUSDT"].
  symbols: /^\[(?:"[A-Z0-9]{1,20}"(?:,"[A-Z0-9]{1,20}")*)?\]$/,
  interval: /^(1s|[13]m|5m|15m|30m|[12468]h|12h|[13]d|1w|1M)$/,
  limit: /^[0-9]{1,4}$/,
  startTime: /^[0-9]{1,13}$/,
  endTime: /^[0-9]{1,13}$/,
  timeZone: /^[-+]?[0-9]{1,2}(:[0-9]{2})?$/,
};

/** Binance's own ceiling; asking for more just wastes an upstream call. */
const MAX_KLINE_LIMIT = 1000;

const MAX_CACHE_ENTRIES = 500;
/** Upstream xətasında bu qədər köhnə cavab da qaytarıla bilər (boş ekran əvəzinə) */
const STALE_MAX_MS = 10 * 60_000;

/**
 * The proxy spends our upstream quota on behalf of anonymous callers, so it
 * carries its own budget. Without one, a single client can walk the service
 * into a Binance IP ban that takes down the crypto table for everybody.
 */
const proxyLimiter = rateLimit({
  windowMs: envInt("BINANCE_PROXY_WINDOW_SECONDS", 60) * 1000,
  max: envInt("BINANCE_PROXY_MAX", 60),
  globalMax: envInt("BINANCE_PROXY_GLOBAL_MAX", 1200),
  keyPrefix: "market:binance-proxy",
});

const cache = new Map<string, { at: number; body: string }>();
const inflight = new Map<string, Promise<string>>();

function cacheTtl(path: string): number {
  if (path === "ticker/24hr") return 30_000;
  if (path === "ticker/price") return 5_000;
  if (path === "klines") return 12_000;
  if (path === "exchangeInfo") return 10 * 60_000;
  return 0;
}

/** Binance-in endpoint weight-ləri (ban qorumasında büdcə təxmini üçün) */
function requestWeight(path: string, qs: URLSearchParams): number {
  if (path === "klines") return klineWeight(Number(qs.get("limit") ?? 500));
  if (path === "ticker/24hr") return qs.has("symbol") ? 2 : qs.has("symbols") ? 40 : 80;
  if (path === "ticker/price") return qs.has("symbol") ? 2 : 4;
  if (path === "exchangeInfo") return 20;
  return 1;
}

/** Evict expired entries; if still over cap, drop oldest (Map preserves insertion order). */
function pruneCache(): void {
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (now - entry.at > STALE_MAX_MS) cache.delete(key);
  }
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

router.get(/.*/, proxyLimiter, async (req, res) => {
  const subPath = req.path.replace(/^\//, "");
  if (!ALLOWED_PATHS.has(subPath)) {
    res.status(404).json({ error: "Unknown Binance endpoint" });
    return;
  }

  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(req.query)) {
    const rule = PARAM_RULES[key];
    // Unknown or malformed parameters are dropped rather than rejected: the
    // upstream contract is ours to define here, and a stray parameter from a
    // future frontend build should not turn into a 400 for the user.
    if (!rule || typeof value !== "string" || !rule.test(value)) continue;
    if (key === "limit") {
      const limit = Math.min(MAX_KLINE_LIMIT, Math.max(1, Number(value)));
      qs.set(key, String(limit));
      continue;
    }
    qs.set(key, value);
  }

  const qsStr = qs.toString();
  const url = `${BINANCE_BASE}/${subPath}${qsStr ? `?${qsStr}` : ""}`;
  const cacheKey = url;
  const ttl = cacheTtl(subPath);

  const hit = ttl > 0 ? cache.get(cacheKey) : undefined;
  if (hit && Date.now() - hit.at < ttl) {
    res.status(200).type("application/json").send(hit.body);
    return;
  }

  try {
    // Eyni URL üçün eyni anda gələn sorğular bir upstream çağırışını bölüşür.
    let job = inflight.get(cacheKey);
    if (!job) {
      job = binanceJson<unknown>(url, requestWeight(subPath, qs)).then((data) => JSON.stringify(data));
      inflight.set(cacheKey, job);
      job.then(
        (body) => {
          if (ttl > 0) {
            cache.set(cacheKey, { at: Date.now(), body });
            pruneCache();
          }
        },
        () => undefined,
      ).finally(() => inflight.delete(cacheKey));
    }
    const body = await job;
    // Content type is asserted, not echoed: whatever the upstream claims, this
    // route only ever serves the JSON payloads on the allowlist.
    res.status(200).type("application/json").send(body);
  } catch (err) {
    // Upstream pozulubsa (rate limit, ban, şəbəkə) — köhnə keş varsa onu ver.
    if (hit && Date.now() - hit.at < STALE_MAX_MS) {
      res.setHeader("X-Cache", "stale");
      res.status(200).type("application/json").send(hit.body);
      return;
    }
    if (err instanceof BinanceUnavailableError) {
      // Brauzer də dayansın — Retry-After frontend limiterində ban kimi oxunur.
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((err.until - Date.now()) / 1000))));
      res.status(503).json({ error: "Upstream market data paused" });
      return;
    }
    // Upstream error bodies carry Binance's own codes and messages, plus a
    // 451/418 tells a prober exactly how our egress is placed and banned.
    logger.warn(
      { event: "binance_proxy_upstream_error", status: err instanceof BinanceHttpError ? err.status : undefined, path: subPath },
      "Binance proxy upstream failed",
    );
    res.status(502).json({ error: "Upstream market data unavailable" });
  }
});

export default router;
