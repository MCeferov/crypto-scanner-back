import { Worker } from "node:worker_threads";
import { fileURLToPath, pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import path from "node:path";
import { logger } from "../../lib/logger.js";
import type { BacktestOutput, SummaryOutput, WorkerTask } from "./engineWorker.js";

/**
 * Kiçik worker hovuzu. İnkişafda (tsx) mənbə .ts faylı, production-da
 * build.mjs-in ayrıca bundle etdiyi dist/engineWorker.mjs istifadə olunur.
 * Hər tapşırığın vaxt limiti var: aşsa worker öldürülür və yenisi yaradılır
 * (sonsuz dövr və ya yaddaş partlayışı serveri asmasın).
 */

export class WorkerTimeoutError extends Error {
  constructor(ms: number) {
    super(`Engine worker timed out after ${ms} ms`);
    this.name = "WorkerTimeoutError";
  }
}

export class WorkerCancelledError extends Error {
  constructor() {
    super("Engine worker task cancelled");
    this.name = "WorkerCancelledError";
  }
}

function resolveWorkerUrl(): URL {
  const here = fileURLToPath(import.meta.url);
  const dir = path.dirname(here);
  // Bundle: import.meta.url = dist/index.mjs → dist/engineWorker.mjs
  const bundled = path.join(dir, "engineWorker.mjs");
  if (here.endsWith(".mjs") && existsSync(bundled)) return pathToFileURL(bundled);
  return new URL("./engineWorker.ts", import.meta.url);
}

interface Slot {
  worker: Worker;
  busy: boolean;
}

interface Pending {
  id: number;
  task: WorkerTask;
  timeoutMs: number;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  signal?: AbortSignal;
}

export class EngineWorkerPool {
  private readonly slots: Slot[] = [];
  private readonly queue: Pending[] = [];
  private nextId = 1;
  private closed = false;

  constructor(private readonly size = Math.max(1, Number(process.env.ENGINE_WORKERS) || 1)) {}

  stats() {
    return { size: this.size, workers: this.slots.length, busy: this.slots.filter((s) => s.busy).length, queued: this.queue.length };
  }

  runBacktest(task: Extract<WorkerTask, { type: "backtest" }>, timeoutMs: number, signal?: AbortSignal): Promise<BacktestOutput> {
    return this.run(task, timeoutMs, signal) as Promise<BacktestOutput>;
  }

  runSummary(task: Extract<WorkerTask, { type: "summary" }>, timeoutMs: number): Promise<SummaryOutput> {
    return this.run(task, timeoutMs) as Promise<SummaryOutput>;
  }

  private run(task: WorkerTask, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("Worker pool closed"));
    if (signal?.aborted) return Promise.reject(new WorkerCancelledError());
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, task, timeoutMs, resolve, reject, signal });
      this.pump();
    });
  }

  private spawn(): Slot {
    const worker = new Worker(resolveWorkerUrl());
    worker.unref();
    const slot: Slot = { worker, busy: false };
    worker.on("error", (err) => logger.error({ err, event: "engine_worker_error" }, "Engine worker crashed"));
    this.slots.push(slot);
    return slot;
  }

  private replace(slot: Slot): void {
    const i = this.slots.indexOf(slot);
    if (i >= 0) this.slots.splice(i, 1);
    void slot.worker.terminate().catch(() => undefined);
  }

  private pump(): void {
    while (this.queue.length) {
      let slot = this.slots.find((s) => !s.busy);
      if (!slot && this.slots.length < this.size) slot = this.spawn();
      if (!slot) return;
      const job = this.queue.shift()!;
      if (job.signal?.aborted) {
        job.reject(new WorkerCancelledError());
        continue;
      }
      this.exec(slot, job);
    }
  }

  private exec(slot: Slot, job: Pending): void {
    slot.busy = true;
    let done = false;
    const finish = (fn: () => void, broken: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      slot.worker.off("message", onMessage);
      slot.worker.off("exit", onExit);
      job.signal?.removeEventListener("abort", onAbort);
      if (broken) this.replace(slot);
      else slot.busy = false;
      fn();
      this.pump();
    };
    const onMessage = (msg: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      if (msg.id !== job.id) return;
      finish(() => (msg.ok ? job.resolve(msg.result) : job.reject(new Error(msg.error ?? "worker error"))), false);
    };
    const onExit = (code: number) => finish(() => job.reject(new Error(`Engine worker exited (${code})`)), true);
    const onAbort = () => finish(() => job.reject(new WorkerCancelledError()), true);
    const timer = setTimeout(() => finish(() => job.reject(new WorkerTimeoutError(job.timeoutMs)), true), job.timeoutMs);
    timer.unref?.();
    slot.worker.on("message", onMessage);
    slot.worker.once("exit", onExit);
    job.signal?.addEventListener("abort", onAbort, { once: true });
    slot.worker.postMessage({ id: job.id, task: job.task });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const p of this.queue.splice(0)) p.reject(new Error("Worker pool closed"));
    await Promise.all(this.slots.splice(0).map((s) => s.worker.terminate().catch(() => undefined)));
  }
}

let pool: EngineWorkerPool | null = null;
export function getWorkerPool(): EngineWorkerPool {
  pool ??= new EngineWorkerPool();
  return pool;
}
export async function shutdownWorkerPool(): Promise<void> {
  await pool?.close();
  pool = null;
}
