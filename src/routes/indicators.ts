import { Router, type IRouter, type Request, type Response } from "express";
import { envInt, rateLimit } from "../middleware/rateLimit.js";
import { logger } from "../lib/logger.js";
import { compressJson } from "../middleware/compress.js";
import { TREND_TIMEFRAME_LADDER, type TrendTimeframe } from "../indicators/trend4x4.js";
import { getTrend4x4 } from "../services/trend4x4Service.js";
import type { KlineAssetType } from "../services/klineBatchService.js";

const router: IRouter = Router();

/**
 * Bir sorğu upstream-ə 1 tam (chart uzunluğunda) + 3 keşli kline fetch-ə
 * çevrilir, ona görə kline endpoint-ləri ilə eyni sərtlikdə limitlənir.
 * Frontend yalnız chart açılanda, timeframe dəyişəndə və şam bağlananda soruşur.
 */
const indicatorLimiter = rateLimit({
  windowMs: envInt("INDICATOR_RATE_WINDOW_SECONDS", 60) * 1000,
  max: envInt("INDICATOR_RATE_MAX", 60),
  globalMax: envInt("INDICATOR_RATE_GLOBAL_MAX", 600),
  keyPrefix: "indicators:trend4x4",
});

const SYMBOL_RE = /^[A-Z0-9][A-Z0-9.\-]{0,19}$/;
const VALID_TYPES = new Set<KlineAssetType>(["crypto", "stock", "forex", "commodity"]);
const VALID_INTERVALS = new Set<string>(TREND_TIMEFRAME_LADDER);
const MIN_LIMIT = 100;
const MAX_LIMIT = 3000;
const DEFAULT_LIMIT = 1000;

/**
 * GET /api/indicators/trend4x4?type=crypto&symbol=BTC&interval=1h&limit=3000
 *
 * Trend xətləri, BUY/SELL siqnalları və 4 timeframe-lik trend cədvəli.
 * Bütün hesablama burada aparılır — frontend yalnız vizuallaşdırır.
 */
router.get("/trend4x4", indicatorLimiter, compressJson, async (req: Request, res: Response) => {
  const type = String(req.query.type ?? "crypto").toLowerCase() as KlineAssetType;
  let symbol = String(req.query.symbol ?? "").toUpperCase();
  const interval = String(req.query.interval ?? "1h");
  const rawLimit = Number(req.query.limit);
  const limit = Number.isFinite(rawLimit)
    ? Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, Math.floor(rawLimit)))
    : DEFAULT_LIMIT;

  if (!VALID_TYPES.has(type) || !SYMBOL_RE.test(symbol) || !VALID_INTERVALS.has(interval)) {
    res.status(400).json({ error: "type, symbol and interval required" });
    return;
  }
  if (type === "crypto" && !symbol.endsWith("USDT")) symbol = `${symbol}USDT`;

  try {
    const data = await getTrend4x4(type, symbol, interval as TrendTimeframe, limit);
    res.json({ data });
  } catch (err) {
    logger.error({ err, event: "trend4x4_failed" }, "4x4 trend calculation failed");
    res.status(502).json({ error: "Market data temporarily unavailable" });
  }
});

export default router;
