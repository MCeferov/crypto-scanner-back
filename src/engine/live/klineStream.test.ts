import { test } from "node:test";
import assert from "node:assert/strict";
import { KlineStreamManager, StreamCapacityError, type ClosedKlineEvent, type StreamStatus } from "./klineStream.js";
import { FakeWs } from "./fakeWs.testutil.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timeout");
    await sleep(5);
  }
}

function make(opts: Partial<ConstructorParameters<typeof KlineStreamManager>[0]> = {}) {
  FakeWs.all = [];
  const m = new KlineStreamManager({
    baseUrl: "wss://fake",
    factory: (url) => new FakeWs(url),
    unsubscribeGraceMs: 40,
    controlIntervalMs: 30,
    backoffMinMs: 20,
    backoffMaxMs: 200,
    random: () => 1,
    ...opts,
  });
  const closed: ClosedKlineEvent[] = [];
  const status: StreamStatus[] = [];
  m.onClosedKline((e) => closed.push(e));
  m.onStatus((s) => status.push(s));
  return { m, closed, status };
}

test("bir neçə istifadəçi, bir neçə axın — TƏK WebSocket bağlantısı", async () => {
  const { m } = make();
  const r1 = m.acquire("BTCUSDT", "1m");
  const r2 = m.acquire("BTCUSDT", "1m");
  m.acquire("ETHUSDT", "1m");
  assert.equal(FakeWs.all.length, 1, "bağlantı qurularkən ikinci socket açılmamalıdır");
  // Socket ilk acquire anında yaranır; qurularkən əlavə olunan axınlar açılışdan sonra SUBSCRIBE ilə
  assert.match(FakeWs.all[0].url, /\/stream\?streams=btcusdt@kline_1m$/);
  FakeWs.all[0].open();
  m.acquire("SOLUSDT", "5m");
  m.acquire("SOLUSDT", "5m");
  await until(() => FakeWs.all[0].sent.length === 1);
  await sleep(60);
  assert.equal(FakeWs.all.length, 1);
  assert.deepEqual(
    FakeWs.all[0].sent.map((s) => [s.msg.method, s.msg.params]),
    [["SUBSCRIBE", ["ethusdt@kline_1m", "solusdt@kline_5m"]]],
    "bir paketdə, hər axın bir dəfə",
  );
  const st = m.stats();
  assert.equal(st.streams.find((s) => s.name === "btcusdt@kline_1m")!.refs, 2);
  r1(); r1(); // idempotent
  r2();
  m.shutdown();
});

test("bağlanmış şam bir dəfə ötürülür; dublikat və köhnə şam atılır; boşluq sayılır", () => {
  const { m, closed } = make();
  m.acquire("BTCUSDT", "1m");
  const ws = FakeWs.all[0];
  ws.open();
  const t = 1_700_000_000_000 - (1_700_000_000_000 % 60_000);
  ws.kline("btcusdt@kline_1m", t, false);
  ws.kline("btcusdt@kline_1m", t, true, 101);
  ws.kline("btcusdt@kline_1m", t, true, 101); // dublikat (Binance bəzən təkrar göndərir)
  ws.kline("btcusdt@kline_1m", t - 60_000, true); // köhnə
  ws.kline("btcusdt@kline_1m", t + 3 * 60_000, true); // 2 şam buraxılıb
  ws.kline("ethusdt@kline_1m", t, true); // abunə olmadığımız axın
  assert.equal(closed.length, 2);
  assert.equal(closed[0].kline.openTime, t);
  assert.equal(closed[0].kline.close, 101);
  assert.equal(closed[0].kline.closeTime, t + 59_999);
  assert.equal(closed[0].gapBars, 0);
  assert.equal(closed[1].gapBars, 2);
  assert.equal(m.counters.duplicateBars, 2);
  m.shutdown();
});

test("qırılanda backoff ilə avtomatik reconnect, bütün axınlar bərpa olunur, dublikat socket yoxdur", async () => {
  const { m, status } = make();
  m.acquire("BTCUSDT", "1m");
  FakeWs.all[0].open();
  m.acquire("ETHUSDT", "15m");
  await until(() => FakeWs.all[0].sent.length === 1);

  FakeWs.all[0].drop();
  assert.equal(m.stats().reconnectScheduled, true);
  m.acquire("XRPUSDT", "1m"); // kəsiklik zamanı yeni axın — dərhal yeni socket AÇILMAMALIDIR
  assert.equal(FakeWs.all.length, 1);

  await until(() => FakeWs.all.length === 2);
  const ws2 = FakeWs.all[1];
  for (const s of ["btcusdt@kline_1m", "ethusdt@kline_15m", "xrpusdt@kline_1m"]) assert.ok(ws2.url.includes(s), s);
  ws2.open();
  assert.ok(status.some((s) => s.state === "open" && s.reconnected));

  // Ardıcıl uğursuzluqlarda gecikmə artır
  ws2.drop();
  const d1 = (status.at(-1) as { retryInMs: number }).retryInMs;
  await until(() => FakeWs.all.length === 3);
  FakeWs.all[2].drop();
  const d2 = (status.at(-1) as { retryInMs: number }).retryInMs;
  assert.ok(d2 > d1, `backoff artmalıdır (${d1} → ${d2})`);
  await until(() => FakeWs.all.length === 4);
  assert.equal(FakeWs.all.filter((w) => w.readyState !== 3).length, 1, "eyni anda yalnız bir canlı socket");
  m.shutdown();
});

test("səssiz (yarımaçıq) bağlantını watchdog bağlayıb yenidən qoşur", async () => {
  const { m } = make({ watchdogMs: 200 });
  m.acquire("BTCUSDT", "1m");
  FakeWs.all[0].open();
  await until(() => FakeWs.all.length === 2, 3_000);
  assert.equal(m.counters.watchdogKills, 1);
  assert.equal(FakeWs.all[0].readyState, 3);
  m.shutdown();
});

test("nəzarət mesajları sürət limiti ilə (Binance: ≤5/san) və paketlənərək göndərilir", async () => {
  const { m } = make({ controlIntervalMs: 50 });
  m.acquire("BTCUSDT", "1m");
  const ws = FakeWs.all[0];
  ws.open();
  for (let i = 0; i < 30; i++) m.acquire(`C${i}USDT`, "1m");
  await sleep(20);
  for (let i = 30; i < 40; i++) m.acquire(`C${i}USDT`, "1m");
  await until(() => ws.sent.flatMap((s) => s.msg.params).length === 40);
  assert.ok(ws.sent.length <= 3, `paketlənməlidir (${ws.sent.length} mesaj)`);
  for (let i = 1; i < ws.sent.length; i++) assert.ok(ws.sent[i].at - ws.sent[i - 1].at >= 45);
  m.shutdown();
});

test("son istifadəçi gedəndən sonra gecikmə ilə UNSUBSCRIBE; heç axın qalmayanda bağlantı bağlanır", async () => {
  const { m } = make();
  const a = m.acquire("BTCUSDT", "1m");
  const b = m.acquire("ETHUSDT", "1m");
  const ws = FakeWs.all[0];
  ws.open();
  a();
  // Grace ərzində geri qayıtsa (səhifə yeniləndi) — heç bir mesaj yox
  const a2 = m.acquire("BTCUSDT", "1m");
  await sleep(80);
  const unsubs = () => ws.sent.filter((x) => x.msg.method === "UNSUBSCRIBE");
  assert.equal(unsubs().length, 0);
  a2();
  await until(() => unsubs().length === 1);
  assert.deepEqual(unsubs()[0].msg.params, ["btcusdt@kline_1m"]);
  b();
  await until(() => ws.readyState === 3);
  await sleep(80);
  assert.equal(FakeWs.all.length, 1, "istifadəçi yoxdursa reconnect olmamalıdır");
  m.shutdown();
});

test("axın limiti aşılanda StreamCapacityError", () => {
  const { m } = make({ maxStreams: 2 });
  m.acquire("BTCUSDT", "1m");
  m.acquire("ETHUSDT", "1m");
  m.acquire("ETHUSDT", "1m"); // mövcud axın — limitə düşmür
  assert.throws(() => m.acquire("SOLUSDT", "1m"), StreamCapacityError);
  m.shutdown();
});
