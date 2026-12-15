import { Router, type IRouter, type Request, type Response } from "express";
import { envInt, rateLimit } from "../middleware/rateLimit.js";
import { compressJson, openSse } from "../middleware/compress.js";
import { logger } from "../lib/logger.js";
import { BinanceHttpError, BinanceUnavailableError } from "../lib/binanceGate.js";
import { analyzeEngine, type AnalyzeRequest } from "../engine/analyzeService.js";
import { getLiveHub, LiveCapacityError } from "../engine/live/liveHub.js";
import { optionalAuth } from "../middleware/auth.js";
import { normalizeSymbol, resolveSettingsQuery, type Parsed } from "./engineParams.js";
import { getSummaries, SUMMARY_MAX_SYMBOLS } from "../engine/summaryService.js";
import { WorkerTimeoutError } from "../engine/worker/workerPool.js";
import { ENGINE_CORE } from "../engine/core/manifest.js";
import engineAccountRouter from "./engineAccount.js";
import { isEngineTf, type EngineTf } from "../engine/core/indicators/engine/mtf.js";

const router: IRouter = Router();

/**
 * Hər sorğu bir neçə kline seriyası oxuyur və mühərriki işə salır (~30–80 ms
 * CPU). Nəticə keşlənir, amma fərqli parametrlər fərqli açardır — ona görə
 * limit indicator endpoint-indən sərtdir.
 */
const engineLimiter = rateLimit({
  windowMs: envInt("ENGINE_RATE_WINDOW_SECONDS", 60) * 1000,
  max: envInt("ENGINE_RATE_MAX", 30),
  globalMax: envInt("ENGINE_RATE_GLOBAL_MAX", 300),
  keyPrefix: "engine:analyze",
});

/** Canlı axın qoşulmaları — EventSource reconnect-i də buradan keçir */
const streamLimiter = rateLimit({
  windowMs: envInt("ENGINE_STREAM_RATE_WINDOW_SECONDS", 60) * 1000,
  max: envInt("ENGINE_STREAM_RATE_MAX", 20),
  globalMax: envInt("ENGINE_STREAM_RATE_GLOBAL_MAX", 600),
  keyPrefix: "engine:stream",
});

const MIN_LIMIT = 200;
const MAX_LIMIT = 1500; // frontend paneli ilə eyni tavan (PANEL_MAX_BARS)
const DEFAULT_LIMIT = 1000;

/** /analyze və /stream üçün eyni sorğu yoxlaması */
async function parseEngineQuery(req: Request): Promise<Parsed<AnalyzeRequest>> {
  const symbol = normalizeSymbol(req.query.symbol);
  const interval = String(req.query.interval ?? "15m");
  const rawLimit = Number(req.query.limit ?? DEFAULT_LIMIT);
  const limit = Number.isFinite(rawLimit) ? Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, Math.floor(rawLimit))) : DEFAULT_LIMIT;
  const mtfTable = req.query.mtf === "1" || req.query.mtf === "true";

  if (!symbol) return { ok: false, body: { error: "symbol required (e.g. BTCUSDT)" } };
  if (!isEngineTf(interval)) return { ok: false, body: { error: "interval must be one of 1m,3m,5m,15m,30m,1h,4h,1d" } };

  const s = await resolveSettingsQuery(req);
  if (!s.ok) return s;
  return { ok: true, value: { symbol, tf: interval as EngineTf, limit, settings: s.value.settings, mtfTable, profile: s.value.profile } };
}

/** Upstream xətalarını HTTP statusuna çevirir; cavab göndərildisə true */
function sendUpstreamError(res: Response, err: unknown, event: string, ctx: Record<string, unknown>): void {
  if (err instanceof BinanceUnavailableError) {
    res.setHeader("Retry-After", String(Math.max(1, Math.ceil((err.until - Date.now()) / 1000))));
    res.status(503).json({ error: "Upstream market data paused" });
    return;
  }
  if (err instanceof BinanceHttpError && err.status === 400) {
    // Binance -1121 "Invalid symbol" — müştəri xətası, upstream problemi deyil
    res.status(404).json({ error: "Unknown symbol" });
    return;
  }
  logger.error({ err, event, ...ctx }, "Engine request failed");
  res.status(502).json({ error: "Market data temporarily unavailable" });
}

/**
 * GET /api/engine/analyze?symbol=BTCUSDT&interval=15m[&limit=1000]
 *     [&preset=balanced][&settings={"minScore":70,...}][&mtf=1]
 *
 * Yalnız TƏSDİQLƏNMİŞ (bağlanmış və yekunlaşmış) şamlar üzərində ortaq Trading
 * Engine nəticəsi: skorlar, siqnallar, plan (Entry/SL/TP1-3), açıq əməliyyat,
 * backtest statistikası. Hal-hazırda yalnız kripto (Binance spot USDT cütləri).
 */
router.get("/analyze", engineLimiter, optionalAuth, compressJson, async (req: Request, res: Response) => {
  let parsed;
  try {
    parsed = await parseEngineQuery(req);
  } catch (err) {
    logger.error({ err, event: "engine_profile_load_failed" }, "Engine profile load failed");
    res.status(503).json({ error: "Settings temporarily unavailable" });
    return;
  }
  if (!parsed.ok) {
    res.status(parsed.status ?? 400).json(parsed.body);
    return;
  }
  try {
    const data = await analyzeEngine(parsed.value);
    res.json({ data });
  } catch (err) {
    sendUpstreamError(res, err, "engine_analyze_failed", { symbol: parsed.value.symbol, interval: parsed.value.tf });
  }
});

/**
 * GET /api/engine/stream?symbol=BTCUSDT&interval=15m[&...analyze ilə eyni]
 *
 * SSE. Hər hadisə `data: {"type": ...}` JSON-dur:
 *   ready     — qoşulma təsdiqi (kanal, WS vəziyyəti)
 *   snapshot  — cari tam nəticə (analyze cavabı ilə eyni forma + live)
 *   bar       — yeni TƏSDİQLƏNMİŞ şam bağlandı, tam yeni nəticə
 *   alert     — yeni siqnal/TP/SL/trend/rejim hadisəsi (açarla bir dəfə;
 *               late=true: reconnect boşluğunda bağlanmış ara şamdan)
 *   status    — WS: connecting | connected | reconnecting | delayed | inconsistent | error | shutdown
 * Hər 25 s ": ping" şərhi (proxy-lər bağlantını bağlamasın).
 */
router.get("/stream", streamLimiter, optionalAuth, async (req: Request, res: Response) => {
  let parsed;
  try {
    parsed = await parseEngineQuery(req);
  } catch (err) {
    logger.error({ err, event: "engine_profile_load_failed" }, "Engine profile load failed");
    res.status(503).json({ error: "Settings temporarily unavailable" });
    return;
  }
  if (!parsed.ok) {
    res.status(parsed.status ?? 400).json(parsed.body);
    return;
  }
  const owner = req.user?.userId ?? req.ip ?? req.socket.remoteAddress ?? "unknown";
  // index.ts runtime-ı dinləməyə başlamazdan əvvəl qurur → bu, SignalSink-ə bağlı hub-dır
  const hub = getLiveHub();

  // Başlıqlar yalnız kanal hazır olanda yazılır ki, xəta düzgün HTTP statusu ilə qayıtsın
  let sse: ReturnType<typeof openSse> | null = null;
  let closedEarly = false;
  res.on("close", () => { closedEarly = true; });
  const client = {
    sendRaw: (json: string) => {
      if (!sse) {
        sse = openSse(req, res);
        sse.comment("connected");
      }
      sse.sendRaw(json);
    },
    comment: (text: string) => sse?.comment(text),
    end: () => (sse ? sse.end() : res.end()),
    buffered: () => res.writableLength,
    get closed() { return closedEarly || res.writableEnded || (sse?.closed ?? false); },
  };

  let detach: (() => void) | null = null;
  try {
    detach = await hub.subscribe(parsed.value, client, String(owner));
  } catch (err) {
    if (res.headersSent) {
      client.end();
      return;
    }
    if (err instanceof LiveCapacityError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    sendUpstreamError(res, err, "engine_stream_failed", { symbol: parsed.value.symbol, interval: parsed.value.tf });
    return;
  }
  if (client.closed) {
    detach();
    return;
  }
  res.on("close", () => detach?.());
});

const summaryLimiter = rateLimit({
  windowMs: envInt("ENGINE_SUMMARY_RATE_WINDOW_SECONDS", 60) * 1000,
  max: envInt("ENGINE_SUMMARY_RATE_MAX", 20),
  globalMax: envInt("ENGINE_SUMMARY_RATE_GLOBAL_MAX", 200),
  keyPrefix: "engine:summary",
});

/**
 * GET /api/engine/summary?interval=15m&symbols=BTCUSDT,ETHUSDT[&preset|settings|profile=me]
 *
 * Cədvəl üçün xülasə (skor, istiqamət, son siqnal, plan) — brauzerdəki
 * summarizeEngine ilə eyni xəritələmə, amma yalnız təsdiqlənmiş şamlar.
 */
router.get("/summary", summaryLimiter, optionalAuth, compressJson, async (req: Request, res: Response) => {
  const interval = String(req.query.interval ?? "15m");
  if (!isEngineTf(interval)) {
    res.status(400).json({ error: "interval must be one of 1m,3m,5m,15m,30m,1h,4h,1d" });
    return;
  }
  const raw = String(req.query.symbols ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const symbols = [...new Set(raw.map(normalizeSymbol))];
  if (!symbols.length || symbols.includes(null) || symbols.length > SUMMARY_MAX_SYMBOLS) {
    res.status(400).json({ error: `symbols must be 1-${SUMMARY_MAX_SYMBOLS} comma-separated tickers` });
    return;
  }
  let s;
  try {
    s = await resolveSettingsQuery(req);
  } catch (err) {
    logger.error({ err, event: "engine_profile_load_failed" }, "Engine profile load failed");
    res.status(503).json({ error: "Settings temporarily unavailable" });
    return;
  }
  if (!s.ok) {
    res.status(s.status ?? 400).json(s.body);
    return;
  }
  try {
    const items = await getSummaries(symbols as string[], interval as EngineTf, s.value.settings);
    res.json({ data: { tf: interval, mode: "confirmed-closed-bars", engineHash: ENGINE_CORE.hash, items } });
  } catch (err) {
    if (err instanceof WorkerTimeoutError) {
      res.status(503).json({ error: "Engine busy, try again" });
      return;
    }
    sendUpstreamError(res, err, "engine_summary_failed", { interval });
  }
});

router.use(engineAccountRouter);

export default router;
