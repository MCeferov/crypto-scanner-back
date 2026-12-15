import { logger } from "../../lib/logger.js";
import type { Kline } from "../../services/klineBatchService.js";

/**
 * Binance kline WebSocket meneceri — BÜTÜN server üçün TƏK bağlantı.
 *
 *  • Yalnız aktiv istifadə olunan axınlar: acquire() ref sayır, son istifadəçi
 *    gedəndən `unsubscribeGraceMs` sonra UNSUBSCRIBE (səhifə yenilənəndə
 *    churn olmasın). Heç axın qalmayanda bağlantı da bağlanır.
 *  • Təkrar bağlantı yoxdur: eyni anda ən çox bir socket və bir reconnect
 *    taymeri; yeni axınlar mövcud socket-ə SUBSCRIBE ilə əlavə olunur.
 *  • Reconnect: eksponensial backoff + jitter, stabil bağlantıdan sonra sıfırlanır.
 *    Səssiz (yarımaçıq) bağlantını watchdog tutur; Binance-in 24 saatlıq
 *    məcburi kəsilməsindən əvvəl özümüz yeniləyirik.
 *  • Binance limitləri: nəzarət mesajları ≤ 4/san (limit 5/san), bir
 *    bağlantıda ≤ maxStreams (limit 1024), reconnect backoff 300 bağlantı/5 dəq
 *    limitindən çox aşağıda saxlayır.
 *  • Bağlanmış şam (k.x === true) hər axın üçün BİR dəfə ötürülür: eyni və ya
 *    köhnə openTime ilə gələn (dublikat, reconnect sonrası təkrar) atılır.
 */

/** Brauzer WebSocket API-sinin bizə lazım olan hissəsi (Node 22+ qlobal WebSocket) */
export interface WsLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}
export type WsFactory = (url: string) => WsLike;

export interface ClosedKlineEvent {
  /** BTCUSDT */
  symbol: string;
  interval: string;
  kline: Kline;
  /** Bu axında əvvəlki bağlanmış şamdan sonra buraxılmış şam sayı (reconnect boşluğu) */
  gapBars: number;
  receivedAt: number;
}

export type StreamStatus =
  | { state: "connecting"; attempt: number }
  | { state: "open"; reconnected: boolean }
  | { state: "closed"; code?: number; reason?: string; retryInMs: number | null };

export class StreamCapacityError extends Error {
  constructor(max: number) {
    super(`Kline stream capacity reached (${max})`);
    this.name = "StreamCapacityError";
  }
}

export interface KlineStreamOptions {
  baseUrl?: string;
  factory?: WsFactory;
  maxStreams?: number;
  unsubscribeGraceMs?: number;
  /** Bu qədər heç bir mesaj gəlməsə bağlantı ölü sayılır */
  watchdogMs?: number;
  /** Binance 24 saatda kəsir — bundan əvvəl özümüz yeniləyirik */
  maxLifetimeMs?: number;
  /** İki nəzarət mesajı (SUBSCRIBE/UNSUBSCRIBE) arasında minimum fasilə */
  controlIntervalMs?: number;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  /** Bu qədər açıq qalan bağlantıdan sonra backoff sıfırlanır */
  stableAfterMs?: number;
  /** URL-ə birbaşa yazılan maksimum axın (qalanı SUBSCRIBE ilə) */
  urlStreams?: number;
  now?: () => number;
  random?: () => number;
}

const INTERVAL_MS: Record<string, number> = {
  "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000,
  "1h": 3_600_000, "2h": 7_200_000, "4h": 14_400_000, "6h": 21_600_000, "12h": 43_200_000, "1d": 86_400_000,
};

interface StreamEntry {
  name: string;
  symbol: string;
  interval: string;
  refs: number;
  /** Binance tərəfində aktivdirmi (cari socket üçün) */
  subscribed: boolean;
  releaseTimer: ReturnType<typeof setTimeout> | null;
  lastClosedOpen: number;
  lastMessageAt: number;
}

const OPEN = 1;

export function streamName(symbol: string, interval: string): string {
  return `${symbol.toLowerCase()}@kline_${interval}`;
}

export class KlineStreamManager {
  private readonly opts: Required<KlineStreamOptions>;
  private readonly streams = new Map<string, StreamEntry>();
  private ws: WsLike | null = null;
  private wsOpenedAt = 0;
  private everOpened = false;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private controlTimer: ReturnType<typeof setTimeout> | null = null;
  private lastControlAt = 0;
  private lastMessageAt = 0;
  private nextId = 1;
  private pendingSub = new Set<string>();
  private pendingUnsub = new Set<string>();
  private closedListeners = new Set<(e: ClosedKlineEvent) => void>();
  private statusListeners = new Set<(s: StreamStatus) => void>();
  private stopped = false;
  readonly counters = {
    connects: 0, reconnects: 0, messages: 0, closedBars: 0, duplicateBars: 0,
    gaps: 0, watchdogKills: 0, rollovers: 0, controlMessages: 0, errors: 0,
  };

  constructor(options: KlineStreamOptions = {}) {
    this.opts = {
      baseUrl: options.baseUrl ?? process.env.BINANCE_WS_BASE ?? "wss://data-stream.binance.vision",
      factory: options.factory ?? ((url) => new WebSocket(url) as unknown as WsLike),
      maxStreams: options.maxStreams ?? 200,
      unsubscribeGraceMs: options.unsubscribeGraceMs ?? 30_000,
      watchdogMs: options.watchdogMs ?? 90_000,
      maxLifetimeMs: options.maxLifetimeMs ?? 23 * 3_600_000,
      controlIntervalMs: options.controlIntervalMs ?? 250,
      backoffMinMs: options.backoffMinMs ?? 1_000,
      backoffMaxMs: options.backoffMaxMs ?? 60_000,
      stableAfterMs: options.stableAfterMs ?? 60_000,
      urlStreams: options.urlStreams ?? 50,
      now: options.now ?? Date.now,
      random: options.random ?? Math.random,
    };
  }

  onClosedKline(fn: (e: ClosedKlineEvent) => void): () => void {
    this.closedListeners.add(fn);
    return () => this.closedListeners.delete(fn);
  }

  onStatus(fn: (s: StreamStatus) => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  /** Axını istifadəyə götür; qaytarılan funksiya ilə burax (idempotent) */
  acquire(symbol: string, interval: string): () => void {
    if (this.stopped) throw new Error("KlineStreamManager stopped");
    const name = streamName(symbol, interval);
    let entry = this.streams.get(name);
    if (!entry) {
      if (this.streams.size >= this.opts.maxStreams) throw new StreamCapacityError(this.opts.maxStreams);
      entry = {
        name, symbol: symbol.toUpperCase(), interval, refs: 0, subscribed: false,
        releaseTimer: null, lastClosedOpen: 0, lastMessageAt: 0,
      };
      this.streams.set(name, entry);
      this.pendingUnsub.delete(name);
      if (this.ws && this.ws.readyState === OPEN) {
        this.pendingSub.add(name);
        this.scheduleControl();
      }
    }
    if (entry.releaseTimer) {
      clearTimeout(entry.releaseTimer);
      entry.releaseTimer = null;
    }
    entry.refs++;
    this.ensureConnected();

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release(name);
    };
  }

  private release(name: string): void {
    const entry = this.streams.get(name);
    if (!entry) return;
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs > 0 || entry.releaseTimer) return;
    entry.releaseTimer = setTimeout(() => {
      entry.releaseTimer = null;
      if (entry.refs > 0) return;
      this.streams.delete(name);
      this.pendingSub.delete(name);
      if (entry.subscribed && this.ws && this.ws.readyState === OPEN) {
        this.pendingUnsub.add(name);
        this.scheduleControl();
      }
      if (this.streams.size === 0) this.closeSocket("idle");
    }, this.opts.unsubscribeGraceMs);
    entry.releaseTimer.unref?.();
  }

  stats() {
    return {
      connected: !!this.ws && this.ws.readyState === OPEN,
      connecting: !!this.ws && this.ws.readyState !== OPEN,
      reconnectScheduled: !!this.reconnectTimer,
      streams: [...this.streams.values()].map((s) => ({
        name: s.name, refs: s.refs, subscribed: s.subscribed, lastClosedOpen: s.lastClosedOpen,
      })),
      counters: { ...this.counters },
    };
  }

  /** Testlər üçün: bağlantını qəfil "itir" (şəbəkə kəsilməsi kimi) */
  __forceDrop(): void {
    if (this.ws) {
      const ws = this.ws;
      this.handleClose(ws, 1006, "forced drop");
      try { ws.close(); } catch { /* ignore */ }
    }
  }

  shutdown(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    for (const s of this.streams.values()) if (s.releaseTimer) clearTimeout(s.releaseTimer);
    this.streams.clear();
    this.closeSocket("shutdown");
  }

  // ── Bağlantı ──

  private ensureConnected(): void {
    if (this.stopped || this.streams.size === 0) return;
    if (this.ws || this.reconnectTimer) return; // artıq var və ya planlaşdırılıb — dublikat yox
    this.connect();
  }

  private connect(): void {
    const names = [...this.streams.keys()];
    const inUrl = names.slice(0, this.opts.urlStreams);
    const url = `${this.opts.baseUrl}/stream?streams=${inUrl.join("/")}`;
    this.emitStatus({ state: "connecting", attempt: this.attempt });
    this.counters.connects++;
    let ws: WsLike;
    try {
      ws = this.opts.factory(url);
    } catch (err) {
      logger.warn({ err, event: "engine_ws_create_failed" }, "Kline WebSocket create failed");
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    for (const s of this.streams.values()) s.subscribed = false;
    this.pendingSub.clear();
    this.pendingUnsub.clear();

    ws.onopen = () => {
      if (this.ws !== ws) return;
      const reconnected = this.everOpened;
      this.everOpened = true;
      this.wsOpenedAt = this.opts.now();
      this.lastMessageAt = this.wsOpenedAt;
      // URL-dəki axınlar artıq aktivdir; qalanı (və bu arada əlavə olunanlar) SUBSCRIBE
      for (const name of inUrl) {
        const e = this.streams.get(name);
        if (e) e.subscribed = true;
        else this.pendingUnsub.add(name); // bağlantı qurularkən buraxılıb
      }
      for (const [name, e] of this.streams) if (!e.subscribed) this.pendingSub.add(name);
      this.scheduleControl();
      this.startWatchdog();
      if (reconnected) this.counters.reconnects++;
      logger.info({ event: "engine_ws_open", streams: this.streams.size, reconnected }, "Kline WebSocket open");
      this.emitStatus({ state: "open", reconnected });
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.handleMessage(ev.data);
    };
    ws.onerror = (ev) => {
      if (this.ws !== ws) return;
      this.counters.errors++;
      logger.warn({ event: "engine_ws_error", message: (ev as { message?: string })?.message }, "Kline WebSocket error");
    };
    ws.onclose = (ev) => this.handleClose(ws, ev?.code, ev?.reason);
  }

  private handleClose(ws: WsLike, code?: number, reason?: string): void {
    if (this.ws !== ws) return; // köhnə socket-in gecikmiş close-u
    this.ws = null;
    this.stopWatchdog();
    if (this.controlTimer) clearTimeout(this.controlTimer);
    this.controlTimer = null;
    for (const s of this.streams.values()) s.subscribed = false;
    const lived = this.wsOpenedAt ? this.opts.now() - this.wsOpenedAt : 0;
    this.wsOpenedAt = 0;
    if (lived >= this.opts.stableAfterMs) this.attempt = 0;
    if (this.stopped || this.streams.size === 0) {
      this.emitStatus({ state: "closed", code, reason, retryInMs: null });
      return;
    }
    const delay = this.scheduleReconnect();
    logger.warn({ event: "engine_ws_closed", code, reason, retryInMs: delay }, "Kline WebSocket closed");
    this.emitStatus({ state: "closed", code, reason, retryInMs: delay });
  }

  private scheduleReconnect(): number {
    if (this.reconnectTimer) return 0;
    const base = Math.min(this.opts.backoffMaxMs, this.opts.backoffMinMs * 2 ** this.attempt);
    const delay = Math.round(base * (0.5 + this.opts.random() * 0.5));
    this.attempt = Math.min(this.attempt + 1, 16);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureConnected();
    }, delay);
    this.reconnectTimer.unref?.();
    return delay;
  }

  private closeSocket(reason: string): void {
    this.stopWatchdog();
    if (this.controlTimer) clearTimeout(this.controlTimer);
    this.controlTimer = null;
    const ws = this.ws;
    this.ws = null;
    this.wsOpenedAt = 0;
    if (ws) {
      try { ws.close(1000, reason); } catch { /* ignore */ }
    }
  }

  private startWatchdog(): void {
    this.stopWatchdog();
    const tick = Math.max(1_000, Math.min(5_000, this.opts.watchdogMs / 3));
    this.watchdogTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== OPEN) return;
      const now = this.opts.now();
      if (now - this.lastMessageAt > this.opts.watchdogMs) {
        this.counters.watchdogKills++;
        logger.warn({ event: "engine_ws_silent", silentMs: now - this.lastMessageAt }, "Kline WebSocket silent — reconnecting");
        this.handleClose(ws, 4000, "watchdog");
        try { ws.close(); } catch { /* ignore */ }
        return;
      }
      if (this.wsOpenedAt && now - this.wsOpenedAt > this.opts.maxLifetimeMs) {
        // Binance 24 saatda kəsir; planlı yeniləmə backoff-suz və dərhal
        this.counters.rollovers++;
        logger.info({ event: "engine_ws_rollover" }, "Kline WebSocket lifetime rollover");
        this.attempt = 0;
        this.ws = null;
        this.stopWatchdog();
        for (const s of this.streams.values()) s.subscribed = false;
        try { ws.close(1000, "rollover"); } catch { /* ignore */ }
        this.connect();
      }
    }, tick);
    this.watchdogTimer.unref?.();
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
  }

  // ── Nəticə mesajları (SUBSCRIBE/UNSUBSCRIBE) — sürət limiti ilə ──

  private scheduleControl(): void {
    if (this.controlTimer || !this.ws || this.ws.readyState !== OPEN) return;
    if (this.pendingSub.size === 0 && this.pendingUnsub.size === 0) return;
    const wait = Math.max(0, this.lastControlAt + this.opts.controlIntervalMs - this.opts.now());
    this.controlTimer = setTimeout(() => {
      this.controlTimer = null;
      this.flushControl();
    }, wait);
    this.controlTimer.unref?.();
  }

  private flushControl(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== OPEN) return;
    const CHUNK = 100;
    let method: "SUBSCRIBE" | "UNSUBSCRIBE" | null = null;
    let params: string[] = [];
    if (this.pendingUnsub.size) {
      method = "UNSUBSCRIBE";
      params = [...this.pendingUnsub].slice(0, CHUNK);
      for (const p of params) this.pendingUnsub.delete(p);
    } else if (this.pendingSub.size) {
      method = "SUBSCRIBE";
      const batch = [...this.pendingSub].slice(0, CHUNK);
      for (const p of batch) this.pendingSub.delete(p);
      params = batch.filter((p) => this.streams.has(p));
    }
    if (method && params.length) {
      try {
        ws.send(JSON.stringify({ method, params, id: this.nextId++ }));
        this.counters.controlMessages++;
        this.lastControlAt = this.opts.now();
        for (const p of params) {
          const e = this.streams.get(p);
          if (e) e.subscribed = method === "SUBSCRIBE";
        }
      } catch (err) {
        logger.warn({ err, event: "engine_ws_send_failed" }, "Kline WebSocket send failed");
      }
    }
    this.scheduleControl();
  }

  // ── Mesajlar ──

  private handleMessage(raw: unknown): void {
    const now = this.opts.now();
    this.lastMessageAt = now;
    this.counters.messages++;
    let msg: { stream?: string; data?: { e?: string; k?: Record<string, unknown> }; error?: unknown; id?: number };
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : String(raw));
    } catch {
      return;
    }
    if (msg.error) {
      logger.warn({ event: "engine_ws_control_error", error: msg.error, id: msg.id }, "Binance rejected a control message");
      return;
    }
    const k = msg.data?.k;
    if (!msg.stream || msg.data?.e !== "kline" || !k) return;
    const entry = this.streams.get(msg.stream);
    if (!entry) return; // buraxılmış axının gecikmiş mesajı
    entry.lastMessageAt = now;
    if (k.x !== true) return;

    const openTime = Number(k.t);
    if (!Number.isFinite(openTime) || openTime <= entry.lastClosedOpen) {
      this.counters.duplicateBars++;
      return;
    }
    const tfMs = INTERVAL_MS[entry.interval] ?? 0;
    const gapBars = entry.lastClosedOpen && tfMs ? Math.max(0, Math.round((openTime - entry.lastClosedOpen) / tfMs) - 1) : 0;
    if (gapBars > 0) this.counters.gaps++;
    entry.lastClosedOpen = openTime;
    this.counters.closedBars++;

    const kline: Kline = {
      openTime,
      open: parseFloat(String(k.o)),
      high: parseFloat(String(k.h)),
      low: parseFloat(String(k.l)),
      close: parseFloat(String(k.c)),
      volume: parseFloat(String(k.v)),
      takerBuyVolume: k.V != null ? parseFloat(String(k.V)) : undefined,
      closeTime: Number(k.T),
    };
    const event: ClosedKlineEvent = { symbol: entry.symbol, interval: entry.interval, kline, gapBars, receivedAt: now };
    for (const fn of this.closedListeners) {
      try { fn(event); } catch (err) { logger.error({ err, event: "engine_ws_listener_failed" }, "Closed-kline listener failed"); }
    }
  }

  private emitStatus(s: StreamStatus): void {
    for (const fn of this.statusListeners) {
      try { fn(s); } catch { /* ignore */ }
    }
  }
}
