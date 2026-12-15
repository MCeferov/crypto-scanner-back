import { Prisma, type PrismaClient } from "@prisma/client";
import { logger } from "../../lib/logger.js";
import { BinanceHttpError, BinanceUnavailableError } from "../../lib/binanceGate.js";
import { fetchBinanceHistory, type Kline } from "../../services/klineBatchService.js";
import { TF_MS, type EngineTf } from "../core/indicators/engine/mtf.js";
import type { EngineSettings } from "../core/indicators/engine/settings.js";
import { ENGINE_CORE } from "../core/manifest.js";
import { confirmedBars, htfFor, klineHash } from "../analyzeService.js";
import { settingsHash } from "../settingsInput.js";
import { getWorkerPool, WorkerCancelledError, type EngineWorkerPool } from "../worker/workerPool.js";

/**
 * Server tərəfli backtest (Mərhələ 5): uzun tarixçə (default ≤ 20 000 şam),
 * yalnız TƏSDİQLƏNMİŞ şamlar, ortaq nüvə worker thread-də. Növbə prosesdaxilidir
 * (Railway: 1 replika), vəziyyət DB-dədir — server restart olsa "queued" işlər
 * yenidən növbəyə alınır, yarımçıq "running" işlər "failed" işarələnir.
 */

export const BACKTEST_MIN_BARS = 300;
export const BACKTEST_MAX_BARS = Math.max(1_000, Number(process.env.ENGINE_BACKTEST_MAX_BARS) || 20_000);
const MAX_ACTIVE_PER_USER = Math.max(1, Number(process.env.ENGINE_BACKTEST_PER_USER) || 2);
const MAX_QUEUE = Math.max(1, Number(process.env.ENGINE_BACKTEST_QUEUE) || 20);
const CONCURRENCY = Math.max(1, Number(process.env.ENGINE_BACKTEST_CONCURRENCY) || 1);
const WORKER_TIMEOUT_MS = 120_000;
const MAX_TRADES_STORED = 500;
/** Yuxarı TF üçün əlavə isinmə şamları */
const HTF_WARMUP = 120;

export class BacktestLimitError extends Error {
  constructor(message: string, readonly status: 429 | 503) {
    super(message);
    this.name = "BacktestLimitError";
  }
}

export interface BacktestRequest {
  userId: string;
  symbol: string;
  tf: EngineTf;
  bars: number;
  preset: string;
  settings: EngineSettings;
}

type Db = Pick<PrismaClient, "backtestRun">;

interface Deps {
  db: Db;
  pool?: EngineWorkerPool;
  history?: typeof fetchBinanceHistory;
  now?: () => number;
}

export class BacktestService {
  private readonly queue: string[] = [];
  private readonly running = new Map<string, AbortController>();
  private readonly pool: EngineWorkerPool;
  private readonly history: typeof fetchBinanceHistory;
  private readonly now: () => number;
  private readonly db: Db;
  private stopped = false;

  constructor(deps: Deps) {
    this.db = deps.db;
    this.pool = deps.pool ?? getWorkerPool();
    this.history = deps.history ?? fetchBinanceHistory;
    this.now = deps.now ?? Date.now;
  }

  stats() {
    return { queued: this.queue.length, running: this.running.size, pool: this.pool.stats() };
  }

  /** Server başlayanda: yarımçıq işləri bərpa et */
  async recover(): Promise<void> {
    await this.db.backtestRun.updateMany({
      where: { status: "running" },
      data: { status: "failed", error: "Server yenidən başladı — iş yarımçıq qaldı", finishedAt: new Date() },
    });
    const queued = await this.db.backtestRun.findMany({ where: { status: "queued" }, orderBy: { createdAt: "asc" }, select: { id: true } });
    for (const q of queued) this.enqueue(q.id);
  }

  async create(req: BacktestRequest) {
    if (this.queue.length >= MAX_QUEUE) throw new BacktestLimitError("Backtest növbəsi doludur, bir az sonra yenidən cəhd edin", 503);
    const active = await this.db.backtestRun.count({ where: { userId: req.userId, status: { in: ["queued", "running"] } } });
    if (active >= MAX_ACTIVE_PER_USER) throw new BacktestLimitError(`Eyni anda ən çox ${MAX_ACTIVE_PER_USER} backtest`, 429);
    const row = await this.db.backtestRun.create({
      data: {
        userId: req.userId,
        symbol: req.symbol,
        tf: req.tf,
        bars: req.bars,
        preset: req.preset,
        settings: req.settings as unknown as Prisma.InputJsonValue,
        settingsHash: settingsHash(req.settings),
        engineHash: ENGINE_CORE.hash,
        status: "queued",
      },
    });
    this.enqueue(row.id);
    return row;
  }

  /** İstifadəçi ləğv edir: növbədədirsə çıxar, işləyirsə worker-i dayandır */
  async cancel(userId: string, id: string): Promise<boolean> {
    const res = await this.db.backtestRun.updateMany({
      where: { id, userId, status: { in: ["queued", "running"] } },
      data: { status: "cancelled", finishedAt: new Date() },
    });
    const qi = this.queue.indexOf(id);
    if (qi >= 0) this.queue.splice(qi, 1);
    this.running.get(id)?.abort();
    return res.count > 0;
  }

  shutdown(): void {
    this.stopped = true;
    for (const ac of this.running.values()) ac.abort();
  }

  private enqueue(id: string): void {
    if (this.queue.includes(id) || this.running.has(id)) return;
    this.queue.push(id);
    this.pump();
  }

  private pump(): void {
    while (!this.stopped && this.running.size < CONCURRENCY && this.queue.length) {
      const id = this.queue.shift()!;
      const ac = new AbortController();
      this.running.set(id, ac);
      void this.execute(id, ac.signal)
        .catch((err) => logger.error({ err, event: "backtest_execute_failed", id }, "Backtest failed"))
        .finally(() => {
          this.running.delete(id);
          this.pump();
        });
    }
  }

  private async setProgress(id: string, progress: number): Promise<void> {
    await this.db.backtestRun.updateMany({ where: { id, status: "running" }, data: { progress } });
  }

  private async execute(id: string, signal: AbortSignal): Promise<void> {
    // Yalnız "queued" → "running" keçidi (ləğv olunubsa heç nə etmə)
    const claimed = await this.db.backtestRun.updateMany({
      where: { id, status: "queued" },
      data: { status: "running", startedAt: new Date(), progress: 5 },
    });
    if (claimed.count === 0) return;
    const run = await this.db.backtestRun.findUnique({ where: { id } });
    if (!run) return;
    const started = this.now();
    const tf = run.tf as EngineTf;
    const settings = run.settings as unknown as EngineSettings;
    try {
      // 1. Əsas TF tarixçəsi (+2: sondan atılacaq formalaşan şam)
      const base = await this.history(run.symbol, tf, run.bars + 2);
      if (signal.aborted) throw new WorkerCancelledError();
      const { bars: baseBars } = confirmedBars(base.data, tf, base.asOf, this.now());
      const klines = baseBars.slice(-run.bars);
      if (klines.length < BACKTEST_MIN_BARS) throw new Error(`Kifayət qədər tarixçə yoxdur (${klines.length} şam)`);
      await this.setProgress(id, 35);

      // 2. Yuxarı TF-lər — eyni dövrü örtəcək qədər (lookahead-siz uyğunlaşdırma mühərrikdədir)
      const span = klines[klines.length - 1].closeTime - klines[0].openTime;
      const htf: Record<string, Kline[]> = {};
      if (settings.useMtf) {
        for (const h of htfFor(tf)) {
          const need = Math.min(BACKTEST_MAX_BARS, Math.ceil(span / TF_MS[h]) + HTF_WARMUP);
          const r = await this.history(run.symbol, h, need + 2);
          htf[h] = confirmedBars(r.data, h, r.asOf, this.now()).bars;
          if (signal.aborted) throw new WorkerCancelledError();
        }
      }
      await this.setProgress(id, 60);

      // 3. Hesablama worker-də
      const out = await this.pool.runBacktest(
        { type: "backtest", klines, tf, htf, settings, maxTrades: MAX_TRADES_STORED },
        WORKER_TIMEOUT_MS,
        signal,
      );
      if (!out.ok) throw new Error(out.reason ?? "Engine nəticə vermədi");
      await this.db.backtestRun.updateMany({
        where: { id, status: "running" },
        data: {
          status: "done",
          progress: 100,
          fromTime: new Date(klines[0].openTime),
          toTime: new Date(klines[klines.length - 1].closeTime),
          barsUsed: klines.length,
          inputHash: klineHash(klines),
          stats: out.stats == null ? Prisma.DbNull : (out.stats as Prisma.InputJsonValue),
          split: out.split == null ? Prisma.DbNull : (out.split as Prisma.InputJsonValue),
          trades: out.trades as Prisma.InputJsonValue,
          tradesTotal: out.tradesTotal,
          signalsTotal: out.signalsTotal,
          durationMs: this.now() - started,
          finishedAt: new Date(),
        },
      });
    } catch (err) {
      if (err instanceof WorkerCancelledError || signal.aborted) return; // status artıq "cancelled"
      const message =
        err instanceof BinanceUnavailableError ? "Bazar datası müvəqqəti əlçatmazdır (Binance limiti)"
        : err instanceof BinanceHttpError && err.status === 400 ? "Naməlum simvol"
        : err instanceof Error && /tarixçə|nəticə/.test(err.message) ? err.message
        : "Backtest uğursuz oldu";
      if (!(err instanceof BinanceHttpError)) logger.warn({ err, event: "backtest_failed", id }, "Backtest failed");
      await this.db.backtestRun.updateMany({
        where: { id, status: "running" },
        data: { status: "failed", error: message.slice(0, 500), finishedAt: new Date(), durationMs: this.now() - started },
      });
    }
  }
}

let service: BacktestService | null = null;
export function getBacktestService(db?: Db): BacktestService {
  if (!service) {
    if (!db) throw new Error("BacktestService not initialised");
    service = new BacktestService({ db });
  }
  return service;
}
export function shutdownBacktests(): void {
  service?.shutdown();
}
