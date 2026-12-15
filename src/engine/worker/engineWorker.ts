import { parentPort } from "node:worker_threads";
import { runEngine } from "../core/indicators/engine/engine.js";
import { summaryFromResult, SCAN_MAX_BARS } from "../core/indicators/engine/summary.js";
import type { EngineTf } from "../core/indicators/engine/mtf.js";
import type { EngineSettings } from "../core/indicators/engine/settings.js";
import type { Kline } from "../../services/klineBatchService.js";

/**
 * Ağır Engine işləri ayrıca thread-də: uzun backtest (20k şam ~1–3 s CPU) və
 * çoxlu simvol üçün cədvəl xülasəsi. Əsas event loop (API, SSE, WebSocket)
 * bloklanmır. Hesablama yenə ORTAQ nüvədir — frontend ilə eyni kod.
 */

export type WorkerTask =
  | { type: "backtest"; klines: Kline[]; tf: EngineTf; htf: Record<string, Kline[]>; settings: EngineSettings; maxTrades: number }
  | { type: "summary"; tf: EngineTf; settings: EngineSettings; items: { symbol: string; klines: Kline[]; htf: Record<string, Kline[]> }[] };

export interface BacktestOutput {
  ok: boolean;
  reason: string | null;
  bars: number;
  firstTime: number;
  lastTime: number;
  stats: unknown;
  split: unknown;
  trades: unknown[];
  tradesTotal: number;
  signalsTotal: number;
}

export type SummaryOutput = { symbol: string; summary: ReturnType<typeof summaryFromResult> }[];

function handle(task: WorkerTask): BacktestOutput | SummaryOutput {
  if (task.type === "backtest") {
    const r = runEngine({ klines: task.klines, tf: task.tf, htf: task.htf, settings: task.settings, lastBarForming: false });
    return {
      ok: r.ok,
      reason: r.reason ?? null,
      bars: r.bars,
      firstTime: r.firstTime,
      lastTime: r.lastTime,
      stats: r.stats,
      split: r.split,
      trades: r.trades.slice(-task.maxTrades),
      tradesTotal: r.trades.length,
      signalsTotal: r.signals.length,
    };
  }
  // Brauzerdəki summarizeEngine ilə eyni: son SCAN_MAX_BARS bağlanmış şam, light rejim
  return task.items.map((it) => {
    const klines = it.klines.length > SCAN_MAX_BARS ? it.klines.slice(-SCAN_MAX_BARS) : it.klines;
    if (klines.length < 120) return { symbol: it.symbol, summary: null };
    const r = runEngine({ klines, tf: task.tf, htf: it.htf, settings: task.settings, light: true });
    return { symbol: it.symbol, summary: summaryFromResult(r, task.tf) };
  });
}

parentPort?.on("message", (msg: { id: number; task: WorkerTask }) => {
  try {
    parentPort!.postMessage({ id: msg.id, ok: true, result: handle(msg.task) });
  } catch (err) {
    parentPort!.postMessage({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});
