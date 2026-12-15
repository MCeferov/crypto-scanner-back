import type { PrismaClient } from "@prisma/client";
import { logger } from "../../lib/logger.js";
import type { SignalBatch } from "../live/liveHub.js";
import { recordSignals, toSignalRow, type SignalRow, type StoredSignal } from "./signalStore.js";

/**
 * Hub → DB körpüsü. Yayımı heç vaxt gözlətmir (hub çağırışı fire-and-forget).
 * DB müvəqqəti əlçatmaz olsa sətirlər məhdud yaddaş növbəsində saxlanır və
 * dövri olaraq yenidən yazılır — yazı idempotent olduğu üçün təkrar zərərsizdir.
 */

const RETRY_MS = 15_000;
const MAX_PENDING_ROWS = 2_000;

type Db = Pick<PrismaClient, "signalLog">;
type Stored = StoredSignal & { source: string };

export class SignalSink {
  private pending: SignalRow[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  readonly counters = { written: 0, duplicates: 0, failures: 0, dropped: 0 };

  constructor(
    private readonly db: Db,
    private readonly onStored?: (signals: Stored[]) => Promise<void>,
  ) {}

  /** LiveHub.onSignals */
  handle = async (batch: SignalBatch): Promise<void> => {
    const rows = batch.items.map((it) => toSignalRow(it.signal, { ...batch.ctx, source: it.source }));
    await this.write(rows);
  };

  private async write(rows: SignalRow[]): Promise<void> {
    if (!rows.length) return;
    let stored: StoredSignal[];
    try {
      stored = await recordSignals(this.db, rows);
    } catch (err) {
      this.counters.failures++;
      logger.warn({ err, event: "engine_signal_write_failed", rows: rows.length }, "Signal write failed — will retry");
      this.pending.push(...rows);
      if (this.pending.length > MAX_PENDING_ROWS) {
        this.counters.dropped += this.pending.length - MAX_PENDING_ROWS;
        this.pending = this.pending.slice(-MAX_PENDING_ROWS);
      }
      this.ensureTimer();
      return;
    }
    const created = stored.filter((s) => s.created).length;
    this.counters.written += created;
    this.counters.duplicates += stored.length - created;
    if (this.onStored) {
      const bySource = new Map(rows.map((r) => [`${r.settingsHash}|${r.symbol}|${r.tf}|${new Date(r.barTime).getTime()}|${r.kind}`, r.source]));
      const enriched = stored.map((s) => ({
        ...s,
        source: bySource.get(`${s.settingsHash}|${s.symbol}|${s.tf}|${s.barTime.getTime()}|${s.kind}`) ?? "live",
      }));
      try {
        await this.onStored(enriched);
      } catch (err) {
        logger.error({ err, event: "engine_alert_dispatch_failed" }, "Alert dispatch failed");
      }
    }
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), RETRY_MS);
    this.timer.unref?.();
  }

  async flush(): Promise<void> {
    if (!this.pending.length) {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      return;
    }
    const rows = this.pending;
    this.pending = [];
    await this.write(rows);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
