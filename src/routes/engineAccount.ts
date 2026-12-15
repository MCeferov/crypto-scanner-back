import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { authMiddleware, optionalAuth } from "../middleware/auth.js";
import { envInt, rateLimit } from "../middleware/rateLimit.js";
import { compressJson } from "../middleware/compress.js";
import { logger } from "../lib/logger.js";
import { prisma } from "../db/prisma.js";
import { BinanceHttpError, BinanceUnavailableError } from "../lib/binanceGate.js";
import { isEngineTf, type EngineTf } from "../engine/core/indicators/engine/mtf.js";
import type { EngineSettings, ExecutionMode } from "../engine/core/indicators/engine/settings.js";
import { ENGINE_CORE } from "../engine/core/manifest.js";
import {
  calcSettingsFromStored,
  engineSettingsInput,
  PRESET_NAMES,
  resolveEngineSettings,
  sanitizeStoredSettings,
  settingsHash,
  storedSettingsInput,
} from "../engine/settingsInput.js";
import { deleteProfile, getProfile, putProfile, SettingsConflictError } from "../engine/persistence/settingsStore.js";
import { decodeCursor, encodeCursor, listSignals } from "../engine/persistence/signalStore.js";
import { BACKTEST_MAX_BARS, BACKTEST_MIN_BARS, BacktestLimitError } from "../engine/backtest/backtestService.js";
import { ALERT_KINDS, AlertLimitError } from "../engine/alerts/alertService.js";
import { LiveCapacityError } from "../engine/live/liveHub.js";
import { engineRuntime } from "../engine/runtimeAccess.js";
import { normalizeSymbol } from "./engineParams.js";

/**
 * Engine-in istifadəçi hissəsi (Mərhələ 4–5):
 *   /settings   — profil (preset + fərdi parametrlər), cihazlar arası, optimistik versiya
 *   /signals    — siqnal jurnalı, keyset səhifələmə
 *   /backtests  — server backtest işləri (növbə, status, nəticə)
 *   /alerts     — email bildiriş abunəlikləri
 * Bütün yazma əməliyyatları JWT tələb edir və yalnız öz sətirlərinə toxunur.
 */

const router: IRouter = Router();

const accountLimiter = rateLimit({
  windowMs: envInt("ENGINE_ACCOUNT_RATE_WINDOW_SECONDS", 60) * 1000,
  max: envInt("ENGINE_ACCOUNT_RATE_MAX", 60),
  globalMax: envInt("ENGINE_ACCOUNT_RATE_GLOBAL_MAX", 1200),
  keyPrefix: "engine:account",
});
const backtestCreateLimiter = rateLimit({
  windowMs: envInt("ENGINE_BACKTEST_RATE_WINDOW_SECONDS", 600) * 1000,
  max: envInt("ENGINE_BACKTEST_RATE_MAX", 10),
  globalMax: envInt("ENGINE_BACKTEST_RATE_GLOBAL_MAX", 200),
  keyPrefix: "engine:backtest",
});

const ID_RE = /^[a-z0-9]{10,40}$/i;
const HASH_RE = /^[a-f0-9]{64}$/;

function issues(err: z.ZodError) {
  return err.issues.slice(0, 10).map((i) => ({ path: i.path.join("."), message: i.message }));
}

/** Async handler xətalarını tutur: DB əlçatmazdırsa 503, qalanı 500 */
function wrap(event: string, fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, _next: NextFunction) => {
    fn(req, res).catch((err: unknown) => {
      if (res.headersSent) return;
      logger.error({ err, event }, "Engine account request failed");
      res.status(500).json({ error: "Request failed" });
    });
  };
}

/** Sorğuda göndərilən parametrlər: ya saxlanmış profil, ya preset + settings */
const settingsSource = z.object({
  useProfile: z.boolean().optional(),
  preset: z.enum(["aggressive", "balanced", "conservative"]).optional(),
  settings: engineSettingsInput.optional(),
});

async function resolveBodySettings(
  userId: string,
  body: z.infer<typeof settingsSource>,
): Promise<{ settings: EngineSettings; preset: string }> {
  if (body.useProfile) {
    const p = await getProfile(prisma, userId);
    return { settings: calcSettingsFromStored(p.settings), preset: p.preset };
  }
  const settings = resolveEngineSettings(body.settings ?? {}, body.preset as ExecutionMode | undefined);
  return { settings, preset: body.preset ?? (body.settings ? "custom" : settings.execMode) };
}

// ───────────────────────────── /settings ─────────────────────────────

/** GET /api/engine/settings — saxlanmış profil (yoxdursa default, exists=false) */
router.get("/settings", accountLimiter, authMiddleware, wrap("engine_settings_get_failed", async (req, res) => {
  const profile = await getProfile(prisma, req.user!.userId);
  res.json({ data: { ...profile, settingsHash: settingsHash(calcSettingsFromStored(profile.settings)), engineHash: ENGINE_CORE.hash } });
}));

const putSchema = z.object({
  preset: z.enum(PRESET_NAMES),
  settings: storedSettingsInput,
  /** Optimistik kilid: oxunan versiya (0 = profil hələ yoxdur). Verilməsə son yazan qalib gəlir. */
  version: z.number().int().min(0).optional(),
});

/** PUT /api/engine/settings — profil yaz. Versiya uyğun deyilsə 409 + cari profil */
router.put("/settings", accountLimiter, authMiddleware, wrap("engine_settings_put_failed", async (req, res) => {
  const body = putSchema.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "invalid settings", issues: issues(body.error) });
    return;
  }
  // Ortaq sanitizeSettings — hesablama sərhədləri frontend ilə eynidir
  const clean = sanitizeStoredSettings(body.data.settings);
  try {
    const profile = await putProfile(prisma, req.user!.userId, body.data.preset, clean, body.data.version);
    res.json({ data: { ...profile, settingsHash: settingsHash(calcSettingsFromStored(profile.settings)), engineHash: ENGINE_CORE.hash } });
  } catch (err) {
    if (err instanceof SettingsConflictError) {
      res.status(409).json({
        error: "Settings were changed on another device",
        current: { ...err.current, settingsHash: settingsHash(calcSettingsFromStored(err.current.settings)) },
      });
      return;
    }
    throw err;
  }
}));

/** DELETE /api/engine/settings — profili sil (default-a qayıdış) */
router.delete("/settings", accountLimiter, authMiddleware, wrap("engine_settings_delete_failed", async (req, res) => {
  await deleteProfile(prisma, req.user!.userId);
  res.status(204).end();
}));

// ───────────────────────────── /signals ─────────────────────────────

const signalQuery = z.object({
  symbol: z.string().optional(),
  interval: z.string().optional(),
  side: z.enum(["long", "short"]).optional(),
  confirmed: z.enum(["0", "1", "true", "false"]).optional(),
  from: z.coerce.number().int().positive().optional(),
  to: z.coerce.number().int().positive().optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  settingsHash: z.string().regex(HASH_RE).optional(),
  mine: z.enum(["0", "1", "true", "false"]).optional(),
});

/**
 * GET /api/engine/signals?symbol&interval&side&confirmed=1&from&to&limit&cursor
 *     [&mine=1 | &settingsHash=<64 hex>]
 *
 * Yazılmış siqnallar (yalnız təsdiqlənmiş şamlardan), ən yenidən köhnəyə.
 * mine=1: daxil olmuş istifadəçinin SAXLANMIŞ profilinin parametr imzası ilə
 * (eyni parametrlər = eyni siqnallar, kim hesablatmasından asılı olmayaraq).
 */
router.get("/signals", accountLimiter, optionalAuth, compressJson, wrap("engine_signals_list_failed", async (req, res) => {
  const q = signalQuery.safeParse(req.query);
  if (!q.success) {
    res.status(400).json({ error: "invalid query", issues: issues(q.error) });
    return;
  }
  const v = q.data;
  let symbol: string | undefined;
  if (v.symbol) {
    const s = normalizeSymbol(v.symbol);
    if (!s) {
      res.status(400).json({ error: "invalid symbol" });
      return;
    }
    symbol = s;
  }
  if (v.interval && !isEngineTf(v.interval)) {
    res.status(400).json({ error: "invalid interval" });
    return;
  }
  if (v.cursor && !decodeCursor(v.cursor)) {
    res.status(400).json({ error: "invalid cursor" });
    return;
  }
  let hash = v.settingsHash;
  if (v.mine === "1" || v.mine === "true") {
    if (!req.user) {
      res.status(401).json({ error: "Authentication required for mine=1" });
      return;
    }
    const p = await getProfile(prisma, req.user.userId);
    hash = settingsHash(calcSettingsFromStored(p.settings));
  }
  const page = await listSignals(prisma, {
    symbol,
    tf: v.interval,
    side: v.side,
    settingsHash: hash,
    confirmedOnly: v.confirmed === "1" || v.confirmed === "true",
    from: v.from ? new Date(v.from) : undefined,
    to: v.to ? new Date(v.to) : undefined,
    cursor: v.cursor,
    limit: v.limit ?? 50,
  });
  res.json({
    data: {
      items: page.items.map((r) => ({
        id: r.id,
        symbol: r.symbol,
        tf: r.tf,
        barTime: r.barTime.getTime(),
        kind: r.kind,
        side: r.side,
        early: r.early,
        score: r.score,
        grade: r.grade,
        entry: r.entry,
        stopLoss: r.stopLoss,
        tp1: r.tp1,
        tp2: r.tp2,
        tp3: r.tp3,
        rr: r.rr,
        strategy: r.strategy,
        regime: r.regime,
        preset: r.preset,
        settingsHash: r.settingsHash,
        engineHash: r.engineHash,
        source: r.source,
        meta: r.meta,
        createdAt: r.createdAt.getTime(),
        mine: !!req.user && r.userId === req.user.userId,
      })),
      nextCursor: page.nextCursor,
      settingsHash: hash ?? null,
    },
  });
}));

// ───────────────────────────── /backtests ─────────────────────────────

const backtestBody = settingsSource.extend({
  symbol: z.string().min(2).max(20),
  interval: z.string(),
  bars: z.number().int().min(BACKTEST_MIN_BARS).max(BACKTEST_MAX_BARS),
});

const LIST_SELECT = {
  id: true, symbol: true, tf: true, bars: true, preset: true, settingsHash: true, engineHash: true,
  status: true, progress: true, error: true, fromTime: true, toTime: true, barsUsed: true,
  tradesTotal: true, signalsTotal: true, durationMs: true, createdAt: true, startedAt: true, finishedAt: true,
} as const;

/** POST /api/engine/backtests — iş yarat (202); nəticə GET /backtests/:id ilə */
router.post("/backtests", backtestCreateLimiter, authMiddleware, wrap("engine_backtest_create_failed", async (req, res) => {
  const body = backtestBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "invalid backtest request", issues: issues(body.error), limits: { minBars: BACKTEST_MIN_BARS, maxBars: BACKTEST_MAX_BARS } });
    return;
  }
  const symbol = normalizeSymbol(body.data.symbol);
  if (!symbol || !isEngineTf(body.data.interval)) {
    res.status(400).json({ error: "invalid symbol or interval" });
    return;
  }
  const { settings, preset } = await resolveBodySettings(req.user!.userId, body.data);
  try {
    const run = await engineRuntime().backtests.create({
      userId: req.user!.userId,
      symbol,
      tf: body.data.interval as EngineTf,
      bars: body.data.bars,
      preset,
      settings,
    });
    res.status(202).json({ data: { id: run.id, status: run.status, settingsHash: run.settingsHash, engineHash: run.engineHash } });
  } catch (err) {
    if (err instanceof BacktestLimitError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    throw err;
  }
}));

/** GET /api/engine/backtests?cursor&limit — öz işləri (nəticəsiz, yüngül) */
router.get("/backtests", accountLimiter, authMiddleware, wrap("engine_backtest_list_failed", async (req, res) => {
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
  const cursor = typeof req.query.cursor === "string" ? decodeCursor(req.query.cursor) : null;
  if (req.query.cursor !== undefined && !cursor) {
    res.status(400).json({ error: "invalid cursor" });
    return;
  }
  const rows = await prisma.backtestRun.findMany({
    where: {
      userId: req.user!.userId,
      ...(cursor ? { OR: [{ createdAt: { lt: cursor.barTime } }, { createdAt: cursor.barTime, id: { lt: cursor.id } }] } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    select: LIST_SELECT,
  });
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  res.json({ data: { items: page, nextCursor: rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : null } });
}));

/** GET /api/engine/backtests/:id — tam nəticə (statistika, split, son əməliyyatlar) */
router.get("/backtests/:id", accountLimiter, authMiddleware, compressJson, wrap("engine_backtest_get_failed", async (req, res) => {
  const id = String(req.params.id);
  if (!ID_RE.test(id)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const run = await prisma.backtestRun.findFirst({ where: { id, userId: req.user!.userId } });
  if (!run) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const { userId: _u, ...rest } = run;
  res.json({ data: rest });
}));

/** DELETE /api/engine/backtests/:id — növbədə/işləyəni ləğv et; bitmişi sil */
router.delete("/backtests/:id", accountLimiter, authMiddleware, wrap("engine_backtest_delete_failed", async (req, res) => {
  const id = String(req.params.id);
  if (!ID_RE.test(id)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const userId = req.user!.userId;
  if (await engineRuntime().backtests.cancel(userId, id)) {
    res.json({ data: { id, status: "cancelled" } });
    return;
  }
  const del = await prisma.backtestRun.deleteMany({ where: { id, userId, status: { in: ["done", "failed", "cancelled"] } } });
  if (!del.count) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.status(204).end();
}));

// ───────────────────────────── /alerts ─────────────────────────────

const alertBody = settingsSource.extend({
  symbol: z.string().min(2).max(20),
  interval: z.string(),
  kinds: z.array(z.enum(ALERT_KINDS)).min(1).max(ALERT_KINDS.length),
  minScore: z.number().min(0).max(100).default(0),
});

const alertPatch = z
  .object({
    enabled: z.boolean().optional(),
    kinds: z.array(z.enum(ALERT_KINDS)).min(1).max(ALERT_KINDS.length).optional(),
    minScore: z.number().min(0).max(100).optional(),
  })
  .strict();

function sendAlertError(res: Response, err: unknown): boolean {
  if (err instanceof AlertLimitError) {
    res.status(err.status).json({ error: err.message });
    return true;
  }
  if (err instanceof LiveCapacityError) {
    res.status(503).json({ error: "Canlı axın tutumu doludur, bir az sonra yenidən cəhd edin" });
    return true;
  }
  if (err instanceof BinanceHttpError && err.status === 400) {
    res.status(404).json({ error: "Unknown symbol" });
    return true;
  }
  if (err instanceof BinanceUnavailableError) {
    res.status(503).json({ error: "Upstream market data paused" });
    return true;
  }
  return false;
}

function publicSub(s: { id: string; symbol: string; tf: string; kinds: string; minScore: number; preset: string; enabled: boolean; createdAt: Date; updatedAt: Date; settingsHash?: string }) {
  return {
    id: s.id, symbol: s.symbol, tf: s.tf, kinds: s.kinds.split(",").filter(Boolean), minScore: s.minScore,
    preset: s.preset, enabled: s.enabled, createdAt: s.createdAt, updatedAt: s.updatedAt,
  };
}

/** GET /api/engine/alerts — öz abunəlikləri + email təsdiq vəziyyəti */
router.get("/alerts", accountLimiter, authMiddleware, wrap("engine_alerts_list_failed", async (req, res) => {
  const userId = req.user!.userId;
  const [subs, user] = await Promise.all([
    engineRuntime().alerts.list(userId),
    prisma.user.findUnique({ where: { id: userId }, select: { emailVerifiedAt: true } }),
  ]);
  res.json({ data: { items: subs.map(publicSub), emailVerified: !!user?.emailVerifiedAt, kinds: ALERT_KINDS } });
}));

/** POST /api/engine/alerts — yeni abunəlik (təsdiqlənmiş email tələb olunur) */
router.post("/alerts", accountLimiter, authMiddleware, wrap("engine_alerts_create_failed", async (req, res) => {
  const body = alertBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "invalid alert subscription", issues: issues(body.error) });
    return;
  }
  const symbol = normalizeSymbol(body.data.symbol);
  if (!symbol || !isEngineTf(body.data.interval)) {
    res.status(400).json({ error: "invalid symbol or interval" });
    return;
  }
  const userId = req.user!.userId;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { emailVerifiedAt: true } });
  const { settings, preset } = await resolveBodySettings(userId, body.data);
  try {
    const row = await engineRuntime().alerts.create(userId, !!user?.emailVerifiedAt, {
      symbol,
      tf: body.data.interval as EngineTf,
      kinds: body.data.kinds,
      minScore: body.data.minScore,
      preset,
      settings,
    });
    res.status(201).json({ data: publicSub(row) });
  } catch (err) {
    if (sendAlertError(res, err)) return;
    throw err;
  }
}));

/** PATCH /api/engine/alerts/:id — aktiv/deaktiv, növlər, minimum skor */
router.patch("/alerts/:id", accountLimiter, authMiddleware, wrap("engine_alerts_update_failed", async (req, res) => {
  const id = String(req.params.id);
  const body = alertPatch.safeParse(req.body);
  if (!ID_RE.test(id)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  if (!body.success) {
    res.status(400).json({ error: "invalid patch", issues: issues(body.error) });
    return;
  }
  try {
    const row = await engineRuntime().alerts.update(req.user!.userId, id, body.data);
    if (!row) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json({ data: publicSub(row) });
  } catch (err) {
    if (sendAlertError(res, err)) return;
    throw err;
  }
}));

/** DELETE /api/engine/alerts/:id */
router.delete("/alerts/:id", accountLimiter, authMiddleware, wrap("engine_alerts_delete_failed", async (req, res) => {
  const id = String(req.params.id);
  if (!ID_RE.test(id) || !(await engineRuntime().alerts.remove(req.user!.userId, id))) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.status(204).end();
}));

export default router;
