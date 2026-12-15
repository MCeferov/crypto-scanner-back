import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  __resetKlineCache,
  batchFetchKlinesForAssets,
  fetchCachedAssetKlines,
  fetchSingleAssetKlines,
  getKlineCacheStats,
  normalizeKlineAsset,
} from "./klineBatchService.js";
import { __resetBinanceGate, isBinanceBlocked } from "../lib/binanceGate.js";

const MIN = 60_000;
const realFetch = globalThis.fetch;
const realNow = Date.now;

let calls: URL[] = [];
let now = 0;
let mode: "ok" | "429" | "fail" = "ok";

/** Sintetik Binance /klines: hər dəqiqə bir şam, `now`-a qədər */
function fakeKlines(url: URL): (number | string)[][] {
  const limit = Number(url.searchParams.get("limit") ?? 500);
  const start = url.searchParams.get("startTime");
  const end = url.searchParams.get("endTime");
  const lastOpen = Math.floor(now / MIN) * MIN;
  let from: number;
  let to: number;
  if (start) {
    from = Number(start);
    to = Math.min(lastOpen, from + (limit - 1) * MIN);
  } else {
    to = end ? Math.floor(Number(end) / MIN) * MIN : lastOpen;
    from = to - (limit - 1) * MIN;
  }
  from = Math.max(from, lastOpen - 5000 * MIN); // "listinq tarixi"
  const rows: (number | string)[][] = [];
  for (let t = from; t <= to; t += MIN) {
    const p = String(100 + (t / MIN) % 50);
    rows.push([t, p, p, p, p, "10", t + MIN - 1, "0", 0, "5", "0", "0"]);
  }
  return rows;
}

beforeEach(() => {
  __resetKlineCache();
  __resetBinanceGate();
  calls = [];
  mode = "ok";
  now = Date.UTC(2026, 0, 1, 12, 0, 30);
  Date.now = () => now;
  globalThis.fetch = (async (input: string | URL) => {
    const url = new URL(String(input));
    calls.push(url);
    await new Promise((r) => setTimeout(r, 5));
    if (mode === "429") return new Response("{}", { status: 429, headers: { "retry-after": "30" } });
    if (mode === "fail") return new Response("oops", { status: 500 });
    return new Response(JSON.stringify(fakeKlines(url)), {
      status: 200,
      headers: { "x-mbx-used-weight-1m": String(calls.length * 5) },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

test("eyni seriya üçün eyni anda gələn sorğular bir upstream çağırışını bölüşür", async () => {
  const results = await Promise.all([
    fetchCachedAssetKlines("crypto", "BTCUSDT", "1m"),
    fetchCachedAssetKlines("crypto", "BTC", "1m"),
    fetchCachedAssetKlines("crypto", "BTCUSDT", "1m"),
  ]);
  assert.equal(calls.length, 1);
  for (const r of results) assert.equal(r.length, 1000);
});

test("köhnəlmiş seriya yalnız son şamlarla (weight 1) yenilənir", async () => {
  await fetchCachedAssetKlines("crypto", "BTCUSDT", "1m");
  assert.equal(calls.length, 1);
  now += 3 * MIN; // TTL keçdi, 3 yeni şam
  const after = await fetchCachedAssetKlines("crypto", "BTCUSDT", "1m");
  assert.equal(calls.length, 2);
  const inc = calls[1];
  assert.ok(inc.searchParams.get("startTime"), "artımlı sorğu startTime ilə getməlidir");
  assert.ok(Number(inc.searchParams.get("limit")) < 100, "weight 1 limiti");
  assert.equal(after.length, 1000);
  const last = after[after.length - 1];
  assert.equal(last.openTime, Math.floor(now / MIN) * MIN);
  // ardıcıllıq və dublikat yoxdur
  for (let i = 1; i < after.length; i++) assert.equal(after[i].openTime - after[i - 1].openTime, MIN);
});

test("TTL daxilində keşdən verilir, upstream-ə getmir", async () => {
  await fetchCachedAssetKlines("crypto", "ETHUSDT", "1h");
  now += 10_000;
  await fetchCachedAssetKlines("crypto", "ETHUSDT", "1h");
  assert.equal(calls.length, 1);
  assert.equal(getKlineCacheStats().counters.hits, 1);
});

test("chart daha uzun tarixçə istəyəndə tam yüklənir, sonra cədvəl ondan kəsilir", async () => {
  const chart = await fetchSingleAssetKlines("crypto", "SOLUSDT", "1m", 3000);
  assert.equal(chart.length, 3000);
  assert.equal(calls.length, 3); // 3 səhifə
  const table = await fetchCachedAssetKlines("crypto", "SOLUSDT", "1m");
  assert.equal(table.length, 1000);
  assert.equal(calls.length, 3);
  assert.equal(table[999].openTime, chart[2999].openTime);
});

test("429-dan sonra upstream dayandırılır və köhnə keş qaytarılır", async () => {
  await fetchCachedAssetKlines("crypto", "BTCUSDT", "5m");
  const before = calls.length;
  now += 2 * MIN;
  mode = "429";
  const stale = await fetchCachedAssetKlines("crypto", "BTCUSDT", "5m");
  assert.equal(stale.length, 1000);
  assert.equal(calls.length, before + 1);
  assert.ok(isBinanceBlocked());
  // Ban müddətində (Retry-After 30 s) heç bir sorğu Binance-ə getmir
  now += 10_000;
  await fetchCachedAssetKlines("crypto", "BTCUSDT", "5m");
  const fresh = await batchFetchKlinesForAssets([normalizeKlineAsset("crypto", "XRP")], ["1m"]);
  assert.equal(calls.length, before + 1);
  assert.deepEqual(fresh["crypto:XRP"]["1m"], []);
  // Ban bitəndən sonra yenidən işləyir
  now += 30_000;
  mode = "ok";
  const recovered = await fetchCachedAssetKlines("crypto", "BTCUSDT", "5m");
  assert.equal(calls.length, before + 2);
  assert.equal(recovered.length, 1000);
});

test("SSE bağlananda (abort) qalan tapşırıqlar başlamır", async () => {
  const ctrl = new AbortController();
  const assets = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S", "T"]
    .map((s) => normalizeKlineAsset("crypto", `${s}X`));
  let seen = 0;
  await batchFetchKlinesForAssets(assets, ["1m", "5m"], () => {
    seen++;
    if (seen === 1) ctrl.abort();
  }, { signal: ctrl.signal });
  assert.ok(calls.length < assets.length * 2, `abort-dan sonra daha az sorğu olmalıdır (${calls.length})`);
});
