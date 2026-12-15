import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";
import { KlineStreamManager } from "./klineStream.js";
import { FakeWs } from "./fakeWs.testutil.js";
import { LiveHub, LiveCapacityError, __setLiveHub, type LiveClient } from "./liveHub.js";
import { SIGNAL_LOG_LIMIT, type AnalyzeRequest, type AnalyzeResponse } from "../analyzeService.js";
import { resolveEngineSettings } from "../settingsInput.js";
import { BinanceHttpError } from "../../lib/binanceGate.js";
import engineRouter from "../../routes/engine.js";

const MIN = 60_000;
const T0 = Date.UTC(2026, 5, 10, 14, 0, 0); // bağlanmış şam (openTime)

type Opts = {
  lagBars?: number;
  bar?: { open: number; high: number; low: number; close: number; volume: number };
  alerts?: { type: string; key: string }[];
  signals?: { time: number; kind: string; side: string }[];
  signalOnLast?: boolean;
};

/** buildAnalysis cavabının hub-ın istifadə etdiyi hissəsi */
function resp(lastOpen: number, o: Opts = {}): AnalyzeResponse {
  const bar = o.bar ?? { open: 99, high: 101, low: 98, close: 100, volume: 12.5 };
  const sigs = o.signals ?? [];
  return {
    engine: { hash: "h", files: {} },
    symbol: "BTCUSDT",
    tf: "1m",
    generatedAt: lastOpen + 2 * MIN,
    mode: "confirmed-closed-bars",
    input: {
      tf: "1m", bars: 600, firstOpenTime: lastOpen - 599 * MIN, lastOpenTime: lastOpen, lastCloseTime: lastOpen + MIN - 1,
      asOf: 0, cutoff: 0, droppedBars: 1, inputHash: "x", lastClose: bar.close,
      lastBar: { openTime: lastOpen, ...bar }, lagBars: o.lagBars ?? 0, htf: [], htfMissing: [],
    },
    settings: resolveEngineSettings({}),
    settingsHash: "0".repeat(64),
    result: {
      ok: true, tf: "1m", bars: 600, firstTime: 0, lastTime: lastOpen, barMs: MIN,
      state: { signal: o.signalOnLast ? { time: lastOpen, kind: "CONFIRMED_LONG", side: "long" } : null } as never,
      signals: sigs as never, trades: [], openTrade: null, tradeEvents: [],
      lastBarAlerts: (o.alerts ?? []).map((a) => ({ ...a, text: "" })) as never,
      stats: null, split: null, latency: {} as never, longScores: [], shortScores: [], htfUsed: [],
    },
  } as AnalyzeResponse;
}

class Client implements LiveClient {
  events: Record<string, any>[] = [];
  comments: string[] = [];
  ended = false;
  closed = false;
  buf = 0;
  sendRaw(json: string) { this.events.push(JSON.parse(json)); }
  comment(t: string) { this.comments.push(t); }
  end() { this.ended = true; this.closed = true; }
  buffered() { return this.buf; }
  of(type: string) { return this.events.filter((e) => e.type === type); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timeout");
    await sleep(5);
  }
}

let hubs: LiveHub[] = [];
afterEach(() => {
  for (const h of hubs) h.shutdown();
  hubs = [];
  __setLiveHub(null);
});

function setup(compute: (req: AnalyzeRequest, now: number) => Promise<AnalyzeResponse>, extra: Partial<ConstructorParameters<typeof LiveHub>[0]> = {}) {
  FakeWs.all = [];
  const manager = new KlineStreamManager({
    baseUrl: "wss://fake", factory: (u) => new FakeWs(u), unsubscribeGraceMs: 30, controlIntervalMs: 10, backoffMinMs: 10, random: () => 1,
  });
  let initialCalls = 0;
  const hub = new LiveHub({
    manager,
    initial: async () => { initialCalls++; return resp(T0 - MIN); },
    compute,
    now: () => T0 + MIN + 3_000, // şam 3 s əvvəl bağlanıb
    settleMs: 0,
    retryBaseMs: 5,
    maxRetries: 3,
    channelGraceMs: 40,
    heartbeatMs: 30,
    ...extra,
  });
  hubs.push(hub);
  return { hub, manager, initialCalls: () => initialCalls };
}

const req = (symbol = "BTCUSDT"): AnalyzeRequest => ({ symbol, tf: "1m", limit: 600, settings: resolveEngineSettings({}), mtfTable: false });

test("eyni parametrli müştərilər bir kanal, bir hesablama, bir WS axını paylaşır; snapshot alırlar", async () => {
  const { hub, initialCalls } = setup(async () => resp(T0));
  const a = new Client();
  const b = new Client();
  await Promise.all([hub.subscribe(req(), a, "ip1"), hub.subscribe(req(), b, "ip2")]);
  assert.equal(initialCalls(), 1);
  assert.equal(hub.stats().channels.length, 1);
  assert.equal(FakeWs.all.length, 1);
  for (const c of [a, b]) {
    assert.equal(c.events[0].type, "ready");
    assert.equal(c.of("snapshot").length, 1);
    assert.equal(c.of("snapshot")[0].data.input.lastOpenTime, T0 - MIN);
  }
  await until(() => a.comments.includes("ping"));
});

test("şam bağlananda bir 'bar' hadisəsi; dublikat WS mesajı və eyni şam təkrar göndərilmir; siqnal bir dəfə", async () => {
  let computes = 0;
  const { hub } = setup(async () => {
    computes++;
    return resp(T0, { alerts: [{ type: "CONFIRMED_LONG", key: `sig:${T0}:CONFIRMED_LONG` }], signalOnLast: true });
  });
  const a = new Client();
  await hub.subscribe(req(), a, "ip1");
  const ws = FakeWs.all[0];
  ws.open();
  ws.kline("btcusdt@kline_1m", T0, true, 100);
  await until(() => a.of("bar").length === 1);
  ws.kline("btcusdt@kline_1m", T0, true, 100); // Binance təkrarı
  await sleep(40);
  assert.equal(a.of("bar").length, 1);
  assert.equal(computes, 1);
  const bar = a.of("bar")[0];
  assert.equal(bar.data.live.kind, "bar");
  assert.equal(bar.data.live.crossCheck, true);
  assert.equal(bar.data.engine.files, undefined, "fayl hash-ləri hər hadisədə göndərilmir");
  const alerts = a.of("alert");
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].late, false);
  assert.equal(alerts[0].signal.kind, "CONFIRMED_LONG");

  // Yeni qoşulan müştəri son vəziyyəti snapshot kimi alır, alert-i YOX
  const b = new Client();
  await hub.subscribe(req(), b, "ip2");
  assert.equal(b.of("snapshot")[0].data.input.lastOpenTime, T0);
  assert.equal(b.of("alert").length, 0);
});

test("REST hələ yeni şamı vermirsə yenidən cəhd; alınmasa 'delayed' — köhnə nəticə yeni kimi göndərilmir", async () => {
  let calls = 0;
  const { hub } = setup(async () => {
    calls++;
    return resp(T0 - MIN); // həmişə köhnə
  });
  const a = new Client();
  await hub.subscribe(req(), a, "ip1");
  FakeWs.all[0].open();
  FakeWs.all[0].kline("btcusdt@kline_1m", T0, true);
  await until(() => a.of("status").some((s) => s.stream === "delayed"));
  assert.equal(calls, 4, "1 + 3 retry");
  assert.equal(a.of("bar").length, 0);
  assert.equal(hub.counters.delayed, 1);
});

test("REST şamı WS-in yekun dəyərləri ilə uyğun gəlməyənə qədər dərc olunmur", async () => {
  let calls = 0;
  const { hub } = setup(async () => {
    calls++;
    // İlk cavab yekun deyil (close fərqli), ikincisi yekun
    return resp(T0, { bar: { open: 99, high: 101, low: 98, close: calls === 1 ? 99.5 : 100, volume: 12.5 } });
  });
  const a = new Client();
  await hub.subscribe(req(), a, "ip1");
  FakeWs.all[0].open();
  FakeWs.all[0].kline("btcusdt@kline_1m", T0, true, 100);
  await until(() => a.of("bar").length === 1);
  assert.equal(calls, 2);
  assert.equal(a.of("bar")[0].data.live.crossCheck, true);
  assert.equal(a.of("bar")[0].data.live.attempts, 2);
  assert.equal(a.of("bar")[0].data.input.lastBar.close, 100);
});

test("reconnect sonrası buraxılmış şamlar REST-dən tutulur; ara siqnallar 'late' işarəsi ilə, bir dəfə", async () => {
  let lastOpen = T0;
  const { hub } = setup(async () =>
    resp(lastOpen, {
      signals: [
        { time: T0 - 5 * MIN, kind: "EARLY_SHORT", side: "short" }, // kanaldan əvvəl — göndərilməz
        { time: T0 + MIN, kind: "CONFIRMED_SHORT", side: "short" }, // boşluqda
      ],
    }),
  );
  const a = new Client();
  await hub.subscribe(req(), a, "ip1");
  FakeWs.all[0].open();
  FakeWs.all[0].kline("btcusdt@kline_1m", T0, true);
  await until(() => a.of("bar").length === 1);

  lastOpen = T0 + 2 * MIN; // kəsiklikdə 2 şam bağlanıb
  FakeWs.all[0].drop();
  await until(() => FakeWs.all.length === 2);
  FakeWs.all[1].open();
  await until(() => a.of("bar").length === 2);
  const catchUp = a.of("bar")[1];
  assert.equal(catchUp.data.live.kind, "catch-up");
  assert.equal(catchUp.data.input.lastOpenTime, T0 + 2 * MIN);
  const late = a.of("alert").filter((x) => x.late);
  assert.equal(late.length, 1);
  assert.equal(late[0].signal.time, T0 + MIN);
  assert.ok(a.of("status").some((s) => s.stream === "reconnecting"));
  assert.ok(a.of("status").some((s) => s.stream === "connected" && s.reconnected));

  // WS eyni şamı reconnect-dən sonra yenidən bağlı göndərsə — təkrar yoxdur
  FakeWs.all[1].kline("btcusdt@kline_1m", T0 + 2 * MIN, true);
  await sleep(40);
  assert.equal(a.of("bar").length, 2);
});

test("catch-up zamanı REST də köhnədirsə (lagBars>0) bar göndərilmir", async () => {
  const { hub } = setup(async () => resp(T0, { lagBars: 2 }));
  const a = new Client();
  await hub.subscribe(req(), a, "ip1");
  FakeWs.all[0].open();
  FakeWs.all[0].drop();
  await until(() => FakeWs.all.length === 2);
  FakeWs.all[1].open();
  await until(() => a.of("status").some((s) => s.stream === "delayed"));
  assert.equal(a.of("bar").length, 0);
});

test("limitlər: hər istifadəçiyə 429, ümumi 503; naməlum simvol üçün WS abunəliyi açılmır", async () => {
  const { hub } = setup(async () => resp(T0), { maxClientsPerOwner: 2, maxClients: 3 });
  await hub.subscribe(req(), new Client(), "ip1");
  await hub.subscribe(req(), new Client(), "ip1");
  await assert.rejects(hub.subscribe(req(), new Client(), "ip1"), (e: unknown) => e instanceof LiveCapacityError && e.status === 429);
  await hub.subscribe(req(), new Client(), "ip2");
  await assert.rejects(hub.subscribe(req(), new Client(), "ip3"), (e: unknown) => e instanceof LiveCapacityError && e.status === 503);

  const h2 = setup(async () => resp(T0)).hub;
  (h2 as unknown as { o: { initial: () => Promise<never> } }).o.initial = async () => { throw new BinanceHttpError(400, "Invalid symbol"); };
  await assert.rejects(h2.subscribe(req("NOPEUSDT"), new Client(), "ip1"), BinanceHttpError);
  assert.equal(h2.stats().channels.length, 0);
  assert.equal(h2.manager.stats().streams.length, 0);
  assert.equal(h2.stats().clients, 0);
});

test("yavaş müştəri (dolu bufer) bağlanır; müştəri gedəndən sonra kanal və axın buraxılır", async () => {
  const { hub } = setup(async () => resp(T0), { maxBufferedBytes: 1000 });
  const slow = new Client();
  const ok = new Client();
  const detachSlow = await hub.subscribe(req(), slow, "ip1");
  const detachOk = await hub.subscribe(req(), ok, "ip2");
  FakeWs.all[0].open();
  slow.buf = 10_000;
  FakeWs.all[0].kline("btcusdt@kline_1m", T0, true);
  await until(() => ok.of("bar").length === 1);
  assert.equal(slow.ended, true);
  assert.equal(slow.of("bar").length, 0);
  assert.equal(hub.counters.slowClientsDropped, 1);
  detachSlow();
  detachOk();
  await until(() => hub.stats().channels.length === 0);
  await until(() => hub.manager.stats().streams.length === 0);
  await until(() => FakeWs.all[0].readyState === 3);
});

test("HTTP SSE: /api/engine/stream ready + snapshot göndərir; səhv parametr 400, limit 429, naməlum simvol 404", async () => {
  const { hub } = setup(async () => resp(T0), { maxClientsPerOwner: 1 });
  __setLiveHub(hub);
  const app = express();
  app.use("/api/engine", engineRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/engine/stream`;
  const ac = new AbortController();
  try {
    assert.equal((await fetch(`${base}?symbol=BTC&interval=7m`)).status, 400);

    const res = await fetch(`${base}?symbol=btc&interval=1m&limit=600`, { signal: ac.signal, headers: { "accept-encoding": "identity" } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = res.body!.getReader();
    let text = "";
    while (!(text.includes('"type":"snapshot"'))) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    const events = text.split("\n\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    assert.deepEqual(events.map((e) => e.type), ["ready", "snapshot"]);
    assert.equal(events[0].symbol, "BTCUSDT");

    // Eyni IP-dən ikinci axın — limit 1
    assert.equal((await fetch(`${base}?symbol=ETH&interval=1m`)).status, 429);

    (hub as unknown as { o: { initial: () => Promise<never> } }).o.initial = async () => { throw new BinanceHttpError(400, "Invalid symbol"); };
    ac.abort();
    await until(() => hub.stats().clients === 0);
    assert.equal((await fetch(`${base}?symbol=NOPE&interval=1m`)).status, 404);
  } finally {
    ac.abort();
    server.close();
  }
});

test("onSignals (SignalLog): canlı siqnal 'live', boşluqdakı 'late'; kontekstdə parametr imzası və profil", async () => {
  const batches: { ctx: Record<string, unknown>; items: { signal: { time: number; kind: string }; source: string }[] }[] = [];
  let lastOpen = T0;
  const { hub } = setup(
    async () =>
      resp(lastOpen, {
        alerts: [{ type: "CONFIRMED_LONG", key: `sig:${lastOpen}:CONFIRMED_LONG` }],
        signalOnLast: true,
        signals: [{ time: T0 + MIN, kind: "CONFIRMED_SHORT", side: "short" }],
      }),
    { onSignals: (b) => void batches.push(b as never) },
  );
  const r = { ...req(), limit: SIGNAL_LOG_LIMIT, profile: { preset: "custom", userId: "user-1" } };
  // Qeyri-kanonik pəncərə (600) jurnala yazmır — eyni WS axınını paylaşır
  await hub.subscribe(req(), new Client(), "ip0");
  const a = new Client();
  await hub.subscribe(r, a, "ip1");
  FakeWs.all[0].open();
  FakeWs.all[0].kline("btcusdt@kline_1m", T0, true);
  await until(() => batches.length === 1);
  await sleep(30);
  assert.equal(batches.length, 1, "yalnız kanonik pəncərəli kanal yazır");
  assert.equal(batches[0].items[0].source, "live");
  assert.equal(batches[0].items[0].signal.time, T0);
  assert.equal(batches[0].ctx.userId, "user-1");
  assert.equal(batches[0].ctx.preset, "custom");
  assert.match(String(batches[0].ctx.settingsHash), /^[a-f0-9]{64}$/);

  lastOpen = T0 + 2 * MIN;
  FakeWs.all[0].drop();
  await until(() => FakeWs.all.length === 2);
  FakeWs.all[1].open();
  await until(() => batches.length === 2);
  const sources = batches[1].items.map((i) => `${i.source}:${i.signal.time}`).sort();
  assert.deepEqual(sources, [`catch-up:${T0 + 2 * MIN}`, `late:${T0 + MIN}`].sort());
});

test("pin: müştərisiz kanal açıq qalır (email bildirişləri), unpin sonra buraxılır", async () => {
  const { hub, manager } = setup(async () => resp(T0));
  await hub.pin(req(), "sub:1");
  await hub.pin(req(), "sub:1"); // təkrar — eyni
  assert.equal(hub.stats().channels.length, 1);
  await sleep(80); // channelGraceMs 40-dan uzun
  assert.equal(hub.stats().channels.length, 1);
  const c = new Client();
  const detach = await hub.subscribe(req(), c, "ip1");
  assert.equal(hub.stats().channels.length, 1, "müştəri eyni kanalı paylaşır");
  detach();
  await sleep(80);
  assert.equal(hub.stats().channels.length, 1);
  hub.unpin("sub:1");
  await until(() => hub.stats().channels.length === 0, 1_000);
  await until(() => manager.stats().streams.length === 0, 1_000);
});
