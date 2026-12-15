import { logger } from "../lib/logger.js";
import { getMailer, type Mailer } from "../mail/mailer.js";
import { LiveHub, __setLiveHub, type LiveHubOptions } from "./live/liveHub.js";
import { SignalSink } from "./persistence/signalSink.js";
import { AlertService } from "./alerts/alertService.js";
import { BacktestService } from "./backtest/backtestService.js";
import { shutdownWorkerPool } from "./worker/workerPool.js";
import type { PrismaClient } from "@prisma/client";

/**
 * Trading Engine-in server tərəfli asılılıqları bir yerdə (Mərhələ 4–6):
 * canlı hub → SignalSink (DB) → AlertService (email); BacktestService.
 * Tənbəl yaradılır; index.ts start/shutdown edir; testlər öz nüsxəsini qoyur.
 */

export type EngineDb = Pick<PrismaClient, "engineSettings" | "signalLog" | "backtestRun" | "alertSubscription" | "alertDelivery">;

export interface EngineRuntime {
  db: EngineDb;
  hub: LiveHub;
  sink: SignalSink;
  alerts: AlertService;
  backtests: BacktestService;
}

let rt: EngineRuntime | null = null;

export function createEngineRuntime(opts: {
  db: EngineDb;
  mailer?: () => Mailer;
  hubOptions?: Omit<LiveHubOptions, "onSignals">;
}): EngineRuntime {
  const mailer = opts.mailer ?? getMailer;
  // Hub ilə AlertService bir-birinə istinad edir — sink geç bağlanır
  let alerts: AlertService | null = null;
  const sink = new SignalSink(opts.db, async (stored) => {
    await alerts?.dispatch(stored);
  });
  const hub = new LiveHub({ ...(opts.hubOptions ?? {}), onSignals: sink.handle });
  alerts = new AlertService(opts.db, hub, mailer);
  const backtests = new BacktestService({ db: opts.db });
  return { db: opts.db, hub, sink, alerts, backtests };
}

export function getEngineRuntime(): EngineRuntime {
  if (!rt) throw new Error("Engine runtime not initialised — call initEngineRuntime()");
  return rt;
}

export function hasEngineRuntime(): boolean {
  return rt !== null;
}

export function initEngineRuntime(db: EngineDb): EngineRuntime {
  if (!rt) {
    rt = createEngineRuntime({ db });
    __setLiveHub(rt.hub);
  }
  return rt;
}

/** Testlər üçün */
export function __setEngineRuntime(r: EngineRuntime | null): void {
  rt = r;
  __setLiveHub(r?.hub ?? null);
}

/** Server start: yarımçıq backtest-ləri bərpa et, email abunəliklərini bağla */
export async function startEngineRuntime(db: EngineDb): Promise<void> {
  const r = initEngineRuntime(db);
  try {
    await r.backtests.recover();
  } catch (err) {
    logger.error({ err, event: "engine_backtest_recover_failed" }, "Backtest recovery failed");
  }
  try {
    await r.alerts.start();
  } catch (err) {
    logger.error({ err, event: "engine_alerts_start_failed" }, "Engine alerts could not start");
  }
}

export async function shutdownEngineRuntime(): Promise<void> {
  if (!rt) return;
  rt.backtests.shutdown();
  rt.hub.shutdown();
  rt.sink.stop();
  await rt.sink.flush().catch(() => undefined);
  await shutdownWorkerPool();
  __setEngineRuntime(null);
}
