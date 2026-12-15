import { createHash } from "node:crypto";
import { logger } from "../../lib/logger.js";
import { analyzeEngine, buildAnalysis, FINALITY_MS, SIGNAL_LOG_LIMIT, type AnalyzeRequest, type AnalyzeResponse } from "../analyzeService.js";
import { settingsHash, settingsKey } from "../settingsInput.js";
import type { EngineSignal } from "../core/indicators/engine/engine.js";
import type { SignalContext } from "../persistence/signalStore.js";
import { ENGINE_CORE } from "../core/manifest.js";
import { KlineStreamManager, StreamCapacityError, type ClosedKlineEvent, type StreamStatus } from "./klineStream.js";

/**
 * Trading Engine canlı yayımı (Mərhələ 3).
 *
 * Kanal = (symbol, TF, limit, mtf, parametrlər). Bir kanalı neçə müştəri
 * dinləsə də hesablama BİR dəfə aparılır və JSON BİR dəfə seriallaşdırılır.
 *
 * Axın:
 *   Binance WS "şam bağlandı" (k.x) → FINALITY_MS gözlə → REST-dən təsdiqlənmiş
 *   şamlarla buildAnalysis → yoxlamalar → "bar" hadisəsi + yeni alert-lər.
 *
 * Yoxlamalar (köhnə/gecikmiş data yeni kimi təqdim olunmasın):
 *   • Nəticənin son şamı WS-in bağladığı şam olmalıdır; geridədirsə (REST hələ
 *     yeniləməyib, köhnə keş) bir neçə dəfə yenidən cəhd, sonra "delayed"
 *     statusu — "bar" hadisəsi GÖNDƏRİLMİR.
 *   • Son şamın OHLC-si WS-in yekun dəyərləri ilə eyni olmalıdır; fərqlidirsə
 *     (REST cavabı yekun deyil) eyni qayda.
 *   • Kanalın artıq göndərdiyi şamdan köhnə və ya eyni şam heç vaxt yenidən
 *     göndərilmir; alert-lər açarla (sig:/trade:/trend:/regime:) bir dəfə.
 *
 * Resurslar: hesablamalar qlobal növbədədir (eyni anda CPU_CONCURRENCY), bütün
 * TF-lər eyni anda bağlananda (saat başı) event loop bloklanmır; müştəri,
 * kanal və axın sayı limitlidir; yavaş müştərinin buferi dolanda bağlanır.
 */

export interface LiveClient {
  sendRaw(json: string): void;
  comment(text: string): void;
  end(): void;
  /** Göndərilməmiş bayt (backpressure) */
  buffered(): number;
  readonly closed: boolean;
}

export class LiveCapacityError extends Error {
  constructor(message: string, readonly status: 429 | 503) {
    super(message);
    this.name = "LiveCapacityError";
  }
}

/** Kanalın yaratdığı yeni siqnallar — DB-yə yazmaq və bildiriş üçün */
export interface SignalBatch {
  ctx: Omit<SignalContext, "source">;
  items: { signal: EngineSignal; source: SignalContext["source"] }[];
}

export interface LiveHubOptions {
  manager?: KlineStreamManager;
  /** Yeni siqnallar (asinxron; xətası yayımı dayandırmır) */
  onSignals?: (batch: SignalBatch) => void | Promise<void>;
  /** İlk snapshot (keşli) */
  initial?: (req: AnalyzeRequest) => Promise<AnalyzeResponse>;
  /** Şam bağlananda (keşsiz, təzə) */
  compute?: (req: AnalyzeRequest, now: number) => Promise<AnalyzeResponse>;
  now?: () => number;
  maxClients?: number;
  maxClientsPerOwner?: number;
  maxChannels?: number;
  /** Bağlanma ilə hesablama arasında gözləmə (closeTime-dan) */
  settleMs?: number;
  retryBaseMs?: number;
  maxRetries?: number;
  channelGraceMs?: number;
  heartbeatMs?: number;
  maxBufferedBytes?: number;
  cpuConcurrency?: number;
}

interface Job {
  /** WS-in bağladığı şamın openTime-ı; null = reconnect sonrası tutma (catch-up) */
  expectedOpen: number | null;
  ws: ClosedKlineEvent | null;
  attempt: number;
  /** Ən tez nə vaxt işə düşsün (retry gözləməsi itməsin) */
  dueAt: number;
}

interface Channel {
  key: string;
  req: AnalyzeRequest;
  clients: Map<LiveClient, string>;
  /** Kanal hazır olmasını gözləyən müştərilər (hələ yayım almırlar) */
  pending: number;
  /** Müştərisiz canlı saxlayanlar (email abunəlikləri) */
  pins: Set<string>;
  /** Tam SHA-256 parametr imzası (SignalLog açarı) */
  settingsHash: string;
  release: (() => void) | null;
  ready: Promise<void>;
  lastBarOpen: number;
  /** Son göndərilmiş tam nəticə (JSON) — yeni qoşulan müştəriyə snapshot */
  lastJson: string | null;
  seen: Set<string>;
  seenOrder: string[];
  timer: ReturnType<typeof setTimeout> | null;
  busy: boolean;
  next: Job | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

const SEEN_CAP = 500;

export class LiveHub {
  private readonly o: Required<Omit<LiveHubOptions, "manager" | "onSignals">>;
  private readonly onSignals: LiveHubOptions["onSignals"];
  readonly manager: KlineStreamManager;
  private readonly channels = new Map<string, Channel>();
  private readonly pinIndex = new Map<string, Channel>();
  private readonly engineHash = ENGINE_CORE.hash;
  private readonly owners = new Map<string, number>();
  private clientCount = 0;
  private running = 0;
  private readonly queue: Array<() => void> = [];
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private lastStatus: StreamStatus | null = null;
  private stopped = false;
  readonly counters = {
    bars: 0, alerts: 0, lateSignals: 0, retries: 0, delayed: 0, inconsistent: 0,
    duplicateSkips: 0, catchUps: 0, computeErrors: 0, slowClientsDropped: 0,
  };

  constructor(options: LiveHubOptions = {}) {
    this.manager = options.manager ?? new KlineStreamManager();
    this.onSignals = options.onSignals;
    this.o = {
      initial: options.initial ?? analyzeEngine,
      compute: options.compute ?? buildAnalysis,
      now: options.now ?? Date.now,
      maxClients: options.maxClients ?? 300,
      maxClientsPerOwner: options.maxClientsPerOwner ?? 4,
      maxChannels: options.maxChannels ?? 100,
      settleMs: options.settleMs ?? FINALITY_MS + 300,
      retryBaseMs: options.retryBaseMs ?? 1_000,
      maxRetries: options.maxRetries ?? 5,
      channelGraceMs: options.channelGraceMs ?? 30_000,
      heartbeatMs: options.heartbeatMs ?? 25_000,
      maxBufferedBytes: options.maxBufferedBytes ?? 4 * 1024 * 1024,
      cpuConcurrency: options.cpuConcurrency ?? 2,
    };
    this.manager.onClosedKline((e) => this.onClosedKline(e));
    this.manager.onStatus((s) => this.onStatus(s));
  }

  static channelKey(req: AnalyzeRequest): string {
    const sk = createHash("sha1").update(settingsKey(req.settings)).digest("hex").slice(0, 16);
    // İstifadəçinin öz profili ilə açılan kanal ona məxsusdur (siqnal ona yazılır)
    const owner = req.profile?.userId ? `:u:${req.profile.userId}` : "";
    return `${req.symbol}:${req.tf}:${req.limit}:${req.mtfTable ? 1 : 0}:${sk}${owner}`;
  }

  /**
   * Müştərisiz kanalı canlı saxla (server tərəfli email abunəlikləri üçün).
   * Eyni `pinId` ilə təkrar çağırış heç nə etmir. İlk analiz uğursuz olsa xəta atır.
   */
  async pin(req: AnalyzeRequest, pinId: string): Promise<void> {
    if (this.stopped) throw new LiveCapacityError("Live engine is shutting down", 503);
    const key = LiveHub.channelKey(req);
    let ch = this.channels.get(key);
    if (!ch) {
      if (this.channels.size >= this.o.maxChannels) throw new LiveCapacityError("Too many live channels", 503);
      ch = this.createChannel(key, req);
    }
    if (ch.graceTimer) {
      clearTimeout(ch.graceTimer);
      ch.graceTimer = null;
    }
    ch.pins.add(pinId);
    this.pinIndex.set(pinId, ch);
    try {
      await ch.ready;
    } catch (err) {
      ch.pins.delete(pinId);
      this.pinIndex.delete(pinId);
      throw err;
    }
  }

  unpin(pinId: string): void {
    const ch = this.pinIndex.get(pinId);
    if (!ch) return;
    this.pinIndex.delete(pinId);
    ch.pins.delete(pinId);
    this.maybeGrace(ch);
  }

  stats() {
    return {
      clients: this.clientCount,
      channels: [...this.channels.values()].map((c) => ({
        key: c.key, clients: c.clients.size, pins: c.pins.size, lastBarOpen: c.lastBarOpen, busy: c.busy,
      })),
      queue: this.queue.length,
      running: this.running,
      counters: { ...this.counters },
      stream: this.manager.stats(),
    };
  }

  /**
   * Müştərini kanala qoşur: snapshot göndərir və şam bağlandıqca yeniləyir.
   * Qaytarılan funksiya müştərini ayırır (idempotent).
   */
  async subscribe(req: AnalyzeRequest, client: LiveClient, owner: string): Promise<() => void> {
    if (this.stopped) throw new LiveCapacityError("Live engine is shutting down", 503);
    if (this.clientCount >= this.o.maxClients) throw new LiveCapacityError("Too many live clients", 503);
    if ((this.owners.get(owner) ?? 0) >= this.o.maxClientsPerOwner) throw new LiveCapacityError("Too many open streams", 429);

    const key = LiveHub.channelKey(req);
    let ch = this.channels.get(key);
    if (!ch) {
      if (this.channels.size >= this.o.maxChannels) throw new LiveCapacityError("Too many live channels", 503);
      ch = this.createChannel(key, req);
    }
    if (ch.graceTimer) {
      clearTimeout(ch.graceTimer);
      ch.graceTimer = null;
    }
    // Limit yeri əvvəlcədən tutulur, amma müştəri yayım siyahısına yalnız kanal
    // hazır olanda düşür — əks halda status hadisəsi HTTP başlıqlarını vaxtından
    // əvvəl göndərər və ilk analiz xətası (404/503) düzgün qaytarıla bilməz.
    this.reserve(owner);
    const channel = ch;
    channel.pending++;
    try {
      await channel.ready;
    } catch (err) {
      channel.pending--;
      this.unreserve(owner);
      throw err;
    }
    channel.pending--;
    if (client.closed || channel.closed) {
      this.unreserve(owner);
      this.maybeGrace(channel);
      return () => undefined;
    }
    channel.clients.set(client, owner);
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      this.detach(channel, client);
    };
    this.startHeartbeat();
    client.sendRaw(this.envelope("ready", {
      channel: key, symbol: req.symbol, tf: req.tf,
      stream: this.lastStatus?.state ?? "connecting",
    }));
    if (channel.lastJson) client.sendRaw(`{"type":"snapshot","data":${channel.lastJson}}`);
    return detach;
  }

  shutdown(): void {
    this.stopped = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const ch of this.channels.values()) {
      for (const c of ch.clients.keys()) {
        try {
          c.sendRaw(this.envelope("status", { stream: "shutdown" }));
          c.end();
        } catch { /* ignore */ }
      }
      this.destroyChannel(ch);
    }
    this.manager.shutdown();
  }

  // ── Kanal həyat dövrü ──

  private createChannel(key: string, req: AnalyzeRequest): Channel {
    const ch: Channel = {
      key, req, clients: new Map(), pending: 0, pins: new Set(), settingsHash: settingsHash(req.settings), release: null, ready: Promise.resolve(),
      lastBarOpen: 0, lastJson: null, seen: new Set(), seenOrder: [],
      timer: null, busy: false, next: null, graceTimer: null, closed: false,
    };
    this.channels.set(key, ch);
    ch.ready = (async () => {
      try {
        // Əvvəl REST analizi: naməlum simvol burada 404 olur və Binance-ə boş
        // WS abunəliyi açılmır.
        const r = await this.o.initial(req);
        if (ch.closed) return;
        ch.release = this.manager.acquire(req.symbol, req.tf);
        if (r.input.lastOpenTime != null && r.input.lagBars === 0) ch.lastBarOpen = r.input.lastOpenTime;
        for (const a of r.result.lastBarAlerts) this.markSeen(ch, a.key);
        // Server restart/kəsiklik zamanı son şamın siqnalı yazılmamış ola bilər —
        // idempotent yazı (DB unikal açarı) təkrarı kəsir
        const sig = r.result.state?.signal;
        if (sig && r.input.lagBars === 0 && sig.time === r.input.lastOpenTime) {
          this.emitSignals(ch, [{ signal: sig, source: "catch-up" }]);
        }
        ch.lastJson = this.serialize(r, { kind: "snapshot", stale: r.input.lagBars > 0 });
      } catch (err) {
        this.channels.delete(key);
        ch.closed = true;
        if (err instanceof StreamCapacityError) throw new LiveCapacityError("Live stream capacity reached", 503);
        throw err;
      }
    })();
    ch.ready.catch(() => undefined);
    return ch;
  }

  private reserve(owner: string): void {
    this.clientCount++;
    this.owners.set(owner, (this.owners.get(owner) ?? 0) + 1);
  }

  private unreserve(owner: string): void {
    this.clientCount = Math.max(0, this.clientCount - 1);
    const n = (this.owners.get(owner) ?? 1) - 1;
    if (n <= 0) this.owners.delete(owner);
    else this.owners.set(owner, n);
    if (this.clientCount === 0 && this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  private detach(ch: Channel, client: LiveClient): void {
    const owner = ch.clients.get(client);
    if (owner === undefined) return;
    ch.clients.delete(client);
    this.unreserve(owner);
    this.maybeGrace(ch);
  }

  private maybeGrace(ch: Channel): void {
    if (ch.clients.size === 0 && ch.pending === 0 && ch.pins.size === 0 && !ch.graceTimer && !ch.closed) {
      // Səhifə yenilənəndə kanal (və hesablanmış snapshot) qalsın
      ch.graceTimer = setTimeout(() => {
        ch.graceTimer = null;
        if (ch.clients.size === 0 && ch.pins.size === 0) this.destroyChannel(ch);
      }, this.o.channelGraceMs);
      ch.graceTimer.unref?.();
    }
  }

  private destroyChannel(ch: Channel): void {
    ch.closed = true;
    for (const id of ch.pins) if (this.pinIndex.get(id) === ch) this.pinIndex.delete(id);
    ch.pins.clear();
    if (ch.timer) clearTimeout(ch.timer);
    if (ch.graceTimer) clearTimeout(ch.graceTimer);
    ch.timer = null;
    ch.graceTimer = null;
    ch.next = null;
    ch.release?.();
    ch.release = null;
    if (this.channels.get(ch.key) === ch) this.channels.delete(ch.key);
  }

  // ── Hadisələr ──

  private onClosedKline(e: ClosedKlineEvent): void {
    for (const ch of this.channels.values()) {
      if (ch.closed || ch.req.symbol !== e.symbol || ch.req.tf !== e.interval) continue;
      this.schedule(ch, { expectedOpen: e.kline.openTime, ws: e, attempt: 0, dueAt: e.kline.closeTime + this.o.settleMs });
    }
  }

  private onStatus(s: StreamStatus): void {
    this.lastStatus = s;
    const payload =
      s.state === "closed"
        ? { stream: "reconnecting", retryInMs: s.retryInMs, code: s.code }
        : s.state === "open"
          ? { stream: "connected", reconnected: s.reconnected }
          : { stream: "connecting", attempt: s.attempt };
    this.broadcastAll(this.envelope("status", payload));
    if (s.state === "open" && s.reconnected) {
      // Bağlantı kəsik olarkən bağlanmış şamlar ola bilər — REST-dən tut
      for (const ch of this.channels.values()) {
        if (!ch.closed) this.schedule(ch, { expectedOpen: null, ws: null, attempt: 0, dueAt: this.o.now() + this.o.settleMs });
      }
    }
  }

  private schedule(ch: Channel, job: Job): void {
    if (ch.busy) {
      // Hesablama gedir — ən təzə işi saxla (köhnəsini əvəz et)
      if (!ch.next || (job.expectedOpen ?? 0) >= (ch.next.expectedOpen ?? 0)) ch.next = job;
      return;
    }
    if (ch.timer) clearTimeout(ch.timer);
    const delay = Math.max(0, job.dueAt - this.o.now());
    ch.timer = setTimeout(() => {
      ch.timer = null;
      this.enqueue(() => this.run(ch, job));
    }, delay);
    ch.timer.unref?.();
  }

  private enqueue(task: () => Promise<void>): void {
    const start = () => {
      this.running++;
      task().finally(() => {
        this.running--;
        const nextTask = this.queue.shift();
        if (nextTask) nextTask();
      });
    };
    if (this.running < this.o.cpuConcurrency) start();
    else this.queue.push(start);
  }

  private async run(ch: Channel, job: Job): Promise<void> {
    if (ch.closed) return;
    ch.busy = true;
    try {
      await this.process(ch, job);
    } catch (err) {
      this.counters.computeErrors++;
      logger.warn({ err, event: "engine_live_compute_failed", channel: ch.key }, "Live engine compute failed");
      if (job.attempt < this.o.maxRetries) this.retryLater(ch, job);
      else this.broadcast(ch, this.envelope("status", { stream: "error", expectedBar: job.expectedOpen }));
    } finally {
      ch.busy = false;
      const next = ch.next;
      ch.next = null;
      if (next && !ch.closed) this.schedule(ch, next);
    }
  }

  private retryLater(ch: Channel, job: Job): void {
    this.counters.retries++;
    const delay = this.o.retryBaseMs * (job.attempt + 1);
    this.schedule(ch, { ...job, attempt: job.attempt + 1, dueAt: this.o.now() + delay });
  }

  private async process(ch: Channel, job: Job): Promise<void> {
    // Daha yeni şam artıq göndərilibsə, bu iş köhnədir
    if (job.expectedOpen != null && job.expectedOpen <= ch.lastBarOpen) {
      this.counters.duplicateSkips++;
      return;
    }
    const now = this.o.now();
    const r = await this.o.compute(ch.req, now);
    if (ch.closed) return;
    const lastOpen = r.input.lastOpenTime;
    if (lastOpen == null || !r.result.ok) {
      this.broadcast(ch, this.envelope("status", { stream: "error", reason: r.result.reason ?? "no data" }));
      return;
    }

    let crossCheck: { ok: boolean; ws: number[]; rest: number[] } | null = null;
    if (job.expectedOpen != null) {
      const behind = lastOpen < job.expectedOpen;
      const k = job.ws?.kline;
      const lb = r.input.lastBar;
      if (!behind && k && lb && lb.openTime === k.openTime) {
        const ws = [k.open, k.high, k.low, k.close, k.volume];
        const rest = [lb.open, lb.high, lb.low, lb.close, lb.volume];
        const ok = ws.slice(0, 4).every((v, i) => v === rest[i]) && Math.abs(ws[4] - rest[4]) <= Math.abs(ws[4]) * 1e-9;
        crossCheck = { ok, ws, rest };
      }
      if (behind || (crossCheck && !crossCheck.ok)) {
        if (job.attempt < this.o.maxRetries) {
          this.retryLater(ch, job);
          return;
        }
        if (behind) this.counters.delayed++;
        else this.counters.inconsistent++;
        logger.warn(
          { event: behind ? "engine_live_delayed" : "engine_live_inconsistent", channel: ch.key, expected: job.expectedOpen, got: lastOpen },
          "Live engine data not confirmed — bar not published",
        );
        this.broadcast(ch, this.envelope("status", {
          stream: behind ? "delayed" : "inconsistent", expectedBar: job.expectedOpen, gotBar: lastOpen,
        }));
        return;
      }
    } else if (r.input.lagBars > 0) {
      // Reconnect sonrası tutma, amma REST də köhnədir — yeni kimi göstərmə
      this.counters.delayed++;
      this.broadcast(ch, this.envelope("status", { stream: "delayed", gotBar: lastOpen, lagBars: r.input.lagBars }));
      return;
    }

    if (lastOpen <= ch.lastBarOpen) {
      this.counters.duplicateSkips++;
      return;
    }
    const prevBar = ch.lastBarOpen;
    ch.lastBarOpen = lastOpen;
    if (job.expectedOpen == null) this.counters.catchUps++;

    const emittedAt = this.o.now();
    const live = {
      kind: job.expectedOpen == null ? "catch-up" : "bar",
      barOpen: lastOpen,
      prevBarOpen: prevBar || null,
      wsReceivedAt: job.ws?.receivedAt ?? null,
      emittedAt,
      latencyFromCloseMs: r.input.lastCloseTime != null ? emittedAt - r.input.lastCloseTime : null,
      gapBars: job.ws?.gapBars ?? 0,
      crossCheck: crossCheck ? crossCheck.ok : null,
      attempts: job.attempt + 1,
    };
    const json = this.serialize(r, live);
    ch.lastJson = json;
    this.counters.bars++;
    this.broadcast(ch, `{"type":"bar","data":${json}}`);

    // Yeni alert-lər (açar ilə bir dəfə). Son şamın hadisələri:
    const persist: SignalBatch["items"] = [];
    const sym = ch.req.symbol;
    const tf = ch.req.tf;
    const lastSignal = r.result.state?.signal ?? null;
    for (const a of r.result.lastBarAlerts) {
      if (!this.markSeen(ch, a.key)) continue;
      this.counters.alerts++;
      this.broadcast(ch, this.envelope("alert", {
        symbol: sym, tf, barOpen: lastOpen, late: false, alert: a,
        signal: a.key.startsWith("sig:") ? lastSignal : null,
      }));
      if (a.key.startsWith("sig:") && lastSignal && lastSignal.time === lastOpen) {
        persist.push({ signal: lastSignal, source: job.expectedOpen == null ? "catch-up" : "live" });
      }
    }
    // Boşluq (reconnect, gecikmə) zamanı bağlanmış ara şamların siqnalları —
    // "gec" işarəsi ilə, ki, təzə siqnal kimi qəbul edilməsin
    if (prevBar) {
      for (const s of r.result.signals) {
        if (s.time <= prevBar || s.time >= lastOpen) continue;
        const key = `sig:${s.time}:${s.kind}`;
        if (!this.markSeen(ch, key)) continue;
        this.counters.lateSignals++;
        this.broadcast(ch, this.envelope("alert", {
          symbol: sym, tf, barOpen: s.time, late: true,
          alert: { type: s.kind, side: s.side, text: "", key }, signal: s,
        }));
        persist.push({ signal: s, source: "late" });
      }
    }
    this.emitSignals(ch, persist);
  }

  private emitSignals(ch: Channel, items: SignalBatch["items"]): void {
    if (!this.onSignals || items.length === 0) return;
    // Yalnız kanonik pəncərə — bax SIGNAL_LOG_LIMIT
    if (ch.req.limit !== SIGNAL_LOG_LIMIT) return;
    const batch: SignalBatch = {
      ctx: {
        symbol: ch.req.symbol,
        tf: ch.req.tf,
        settingsHash: ch.settingsHash,
        engineHash: this.engineHash,
        preset: ch.req.profile?.preset ?? ch.req.settings.execMode,
        userId: ch.req.profile?.userId ?? null,
      },
      items,
    };
    try {
      void Promise.resolve(this.onSignals(batch)).catch((err) =>
        logger.error({ err, event: "engine_signal_sink_failed", channel: ch.key }, "Signal sink failed"),
      );
    } catch (err) {
      logger.error({ err, event: "engine_signal_sink_failed", channel: ch.key }, "Signal sink failed");
    }
  }

  // ── Köməkçilər ──

  private markSeen(ch: Channel, key: string): boolean {
    if (ch.seen.has(key)) return false;
    ch.seen.add(key);
    ch.seenOrder.push(key);
    if (ch.seenOrder.length > SEEN_CAP) ch.seen.delete(ch.seenOrder.shift()!);
    return true;
  }

  private serialize(r: AnalyzeResponse, live: Record<string, unknown>): string {
    // engine.files (12 hash) hər hadisədə lazım deyil — hash kifayətdir
    return JSON.stringify({ ...r, engine: { hash: r.engine.hash }, live });
  }

  private envelope(type: string, payload: Record<string, unknown>): string {
    return JSON.stringify({ type, ...payload, at: this.o.now() });
  }

  private broadcast(ch: Channel, json: string): void {
    for (const c of [...ch.clients.keys()]) this.sendTo(ch, c, json);
  }

  private broadcastAll(json: string): void {
    for (const ch of this.channels.values()) this.broadcast(ch, json);
  }

  private sendTo(ch: Channel, c: LiveClient, json: string): void {
    if (c.closed) {
      this.detach(ch, c);
      return;
    }
    if (c.buffered() > this.o.maxBufferedBytes) {
      // Yavaş müştəri yaddaşı doldurmasın — bağla, EventSource özü yenidən qoşulur
      this.counters.slowClientsDropped++;
      logger.warn({ event: "engine_live_slow_client", channel: ch.key }, "Dropping slow live client");
      try { c.end(); } catch { /* ignore */ }
      this.detach(ch, c);
      return;
    }
    c.sendRaw(json);
  }

  private startHeartbeat(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      for (const ch of this.channels.values()) {
        for (const c of [...ch.clients.keys()]) {
          if (c.closed) this.detach(ch, c);
          else c.comment("ping");
        }
      }
    }, this.o.heartbeatMs);
    this.heartbeat.unref?.();
  }
}

// ── Prosesdə tək nüsxə (Railway: numReplicas = 1) ──
let hub: LiveHub | null = null;

export function getLiveHub(): LiveHub {
  if (!hub) hub = new LiveHub();
  return hub;
}

/** Testlər üçün: real Binance-ə qoşulmayan hub qoy */
export function __setLiveHub(h: LiveHub | null): void {
  hub = h;
}

export function shutdownEngineLive(): void {
  hub?.shutdown();
  hub = null;
}
