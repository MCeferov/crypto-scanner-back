import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import { __resetKlineCache, fetchAssetKlinesWithMeta } from "../services/klineBatchService.js";
import { __resetBinanceGate } from "../lib/binanceGate.js";
import {
  __resetEngineCache,
  analyzeEngine,
  buildAnalysis,
  confirmedBars,
  FINALITY_MS,
  htfFor,
  type AnalyzeRequest,
} from "./analyzeService.js";
import { engineSettingsInput, resolveEngineSettings } from "./settingsInput.js";
import { runEngine } from "./core/indicators/engine/engine.js";
import { closedOnly, TF_MS, type EngineTf } from "./core/indicators/engine/mtf.js";
import { DEFAULT_SETTINGS } from "./core/indicators/engine/settings.js";
import { ENGINE_CORE } from "./core/manifest.js";
import engineRouter from "../routes/engine.js";

const realFetch = globalThis.fetch;
const realNow = Date.now;

let now = 0;
let mode: "ok" | "fail" = "ok";
let upstreamCalls = 0;

// ── Sintetik, deterministik Binance /klines ──
// Qiymət vaxtın funksiyasıdır (bir neçə dalğa + hash səs-küyü) — trend,
// dönüş və həcm sıçrayışları yaranır ki, mühərrik siqnal və əməliyyat versin.
function noise(x: number): number {
  const s = Math.sin(x * 12.9898 + 78.233) * 43758.5453;
  return s - Math.floor(s);
}
function price(t: number): number {
  const h = t / 3_600_000;
  return 100 + 12 * Math.sin(h / 9) + 5 * Math.sin(h / 2.3) + 2 * Math.sin(h / 0.7) + (noise(t / 60_000) - 0.5) * 1.5;
}
function fakeKlines(url: URL): (number | string)[][] {
  const tfMs = TF_MS[url.searchParams.get("interval") as EngineTf];
  const limit = Number(url.searchParams.get("limit") ?? 500);
  const start = url.searchParams.get("startTime");
  const end = url.searchParams.get("endTime");
  const lastOpen = Math.floor(now / tfMs) * tfMs;
  let from: number;
  let to: number;
  if (start) {
    from = Number(start);
    to = Math.min(lastOpen, from + (limit - 1) * tfMs);
  } else {
    to = end ? Math.floor(Number(end) / tfMs) * tfMs : lastOpen;
    from = to - (limit - 1) * tfMs;
  }
  const rows: (number | string)[][] = [];
  for (let t = from; t <= to; t += tfMs) {
    // Formalaşan şam: yalnız `now`-a qədərki hissə (Binance kimi)
    const endT = Math.min(t + tfMs - 1, now);
    const o = price(t);
    const c = price(endT);
    const mid = price((t + endT) / 2);
    const hi = Math.max(o, c, mid) + noise(t / 7) * 0.6;
    const lo = Math.min(o, c, mid) - noise(t / 13) * 0.6;
    const vol = (50 + noise(t / 3) * 100 * (noise(t / 17) > 0.93 ? 4 : 1)) * ((endT - t + 1) / tfMs);
    rows.push([t, o.toFixed(4), hi.toFixed(4), lo.toFixed(4), c.toFixed(4), vol.toFixed(3), t + tfMs - 1, "0", 0, (vol / 2).toFixed(3), "0", "0"]);
  }
  return rows;
}

beforeEach(() => {
  __resetKlineCache();
  __resetBinanceGate();
  __resetEngineCache();
  mode = "ok";
  upstreamCalls = 0;
  now = Date.UTC(2026, 5, 10, 14, 7, 30); // 15m şamının ortası
  Date.now = () => now;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") return realFetch(input, init);
    upstreamCalls++;
    if (mode === "fail") return new Response("oops", { status: 500 });
    if (url.searchParams.get("symbol") === "NOPEUSDT") {
      return new Response(JSON.stringify({ code: -1121, msg: "Invalid symbol." }), { status: 400 });
    }
    return new Response(JSON.stringify(fakeKlines(url)), { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

function req(tf: EngineTf, extra: Partial<AnalyzeRequest> = {}): AnalyzeRequest {
  return { symbol: "BTCUSDT", tf, limit: 600, settings: resolveEngineSettings({}), mtfTable: false, ...extra };
}

test("formalaşan şam hesablamaya girmir", async () => {
  const tfMs = TF_MS["15m"];
  const formingOpen = Math.floor(now / tfMs) * tfMs;
  const r = await buildAnalysis(req("15m"), now);
  assert.equal(r.mode, "confirmed-closed-bars");
  assert.equal(r.input.lastOpenTime, formingOpen - tfMs, "son şam sonuncu BAĞLANMIŞ şam olmalıdır");
  assert.ok(r.input.lastCloseTime! < now);
  assert.ok(r.input.droppedBars >= 1);
  assert.equal(r.input.bars, 600);
  assert.equal(r.input.lagBars, 0);
  assert.equal(r.result.ok, true);
  assert.equal(r.result.bars, 600);
  assert.deepEqual(r.input.htf.map((h) => h.tf), htfFor("15m"));
  for (const h of r.input.htf) assert.ok(h.lastCloseTime! < now);
});

test("yenicə bağlanmış şam yekunlaşma pəncərəsində (FINALITY_MS) gözlədilir", async () => {
  const tfMs = TF_MS["15m"];
  const justClosedOpen = Math.floor(now / tfMs) * tfMs;
  now = justClosedOpen + tfMs + 500; // şam 0.5 s əvvəl bağlanıb
  const r = await buildAnalysis(req("15m"), now);
  assert.ok(FINALITY_MS > 500);
  assert.equal(r.input.lastOpenTime, justClosedOpen - tfMs, "yekunlaşmamış şam hələ daxil edilməməlidir");
  assert.equal(r.input.lagBars, 0, "normal yekunlaşma pəncərəsi gecikmə sayılmır");

  now = justClosedOpen + tfMs + 10_000;
  __resetEngineCache();
  const r2 = await buildAnalysis(req("15m"), now);
  assert.equal(r2.input.lastOpenTime, justClosedOpen, "yekunlaşdıqdan sonra daxil edilir");
});

test("upstream xətasında köhnə keşin yarımçıq şamı 'bağlanmış' sayılmır", async () => {
  const tfMs = TF_MS["15m"];
  const formingOpen = Math.floor(now / tfMs) * tfMs; // keşə açıq halda düşəcək şam
  await buildAnalysis(req("15m"), now);

  mode = "fail";
  now += 20 * 60_000; // həmin şam saata görə çoxdan bağlanıb
  __resetEngineCache();

  // Sübut: keş həmin şamı yarımçıq dəyərlərlə qaytarır və sadə
  // closeTime < now yoxlaması onu "bağlanmış" kimi qəbul edərdi.
  const { data, asOf } = await fetchAssetKlinesWithMeta("crypto", "BTCUSDT", "15m", { limit: 602, maxAgeMs: 5_000 });
  const stale = data[data.length - 1];
  assert.equal(stale.openTime, formingOpen);
  assert.equal(closedOnly(data, now, tfMs).at(-1)!.openTime, formingOpen, "sadə yoxlama yarımçıq şamı keçirərdi");
  assert.notEqual(stale.close, Number(price(formingOpen + tfMs - 1).toFixed(4)), "keşdəki dəyər yekun deyil");
  assert.ok(asOf < formingOpen + tfMs);

  const r = await buildAnalysis(req("15m"), now);
  assert.equal(r.input.lastOpenTime, formingOpen - tfMs, "yarımçıq şam atılmalıdır");
  assert.ok(r.input.lagBars >= 1, "cavab köhnə olduğunu bildirməlidir");
});

test("nəticə ortaq nüvənin birbaşa çağırışı ilə eynidir (deterministik)", async () => {
  for (const tf of ["5m", "1h"] as EngineTf[]) {
    const settings = resolveEngineSettings({ strategy: "auto", minScore: 60 });
    const r = await buildAnalysis(req(tf, { settings }), now);
    const base = await fetchAssetKlinesWithMeta("crypto", "BTCUSDT", tf, { limit: 602, maxAgeMs: 5_000 });
    const bars = confirmedBars(base.data, tf, base.asOf, now).bars.slice(-600);
    const htf: Record<string, typeof bars> = {};
    for (const h of htfFor(tf)) {
      const m = await fetchAssetKlinesWithMeta("crypto", "BTCUSDT", h, { limit: 1002, maxAgeMs: 15_000 });
      htf[h] = confirmedBars(m.data, h, m.asOf, now).bars.slice(-1000);
    }
    const direct = runEngine({ klines: bars, tf, htf, settings, lastBarForming: false });
    assert.deepStrictEqual(r.result, direct);
    assert.ok(r.result.signals.length > 0, `${tf}: sintetik datada siqnal olmalıdır`);
  }
});

const frontEngine = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..", "..", "..", "crypto-scanner-front", "src", "indicators", "engine", "engine.ts",
);

test(
  "backend nəticəsi frontend mühərriki ilə eyni data üçün eynidir",
  { skip: !existsSync(frontEngine) && "frontend repo yanında deyil" },
  async () => {
    const front = (await import(pathToFileURL(frontEngine).href)) as typeof import("./core/indicators/engine/engine.js");
    const variants = [
      resolveEngineSettings({}),
      resolveEngineSettings({}, "aggressive"),
      resolveEngineSettings({ strategy: "trend", trailing: "structure", marketType: "futures", leverage: 5 }, "conservative"),
    ];
    for (const tf of ["1m", "15m", "4h"] as EngineTf[]) {
      for (const settings of variants) {
        __resetEngineCache();
        const r = await buildAnalysis(req(tf, { settings }), now);
        const base = await fetchAssetKlinesWithMeta("crypto", "BTCUSDT", tf, { limit: 602, maxAgeMs: 5_000 });
        const bars = confirmedBars(base.data, tf, base.asOf, now).bars.slice(-600);
        const htf: Record<string, typeof bars> = {};
        for (const h of htfFor(tf)) {
          const m = await fetchAssetKlinesWithMeta("crypto", "BTCUSDT", h, { limit: 1002, maxAgeMs: 15_000 });
          htf[h] = confirmedBars(m.data, h, m.asOf, now).bars.slice(-1000);
        }
        const viaFront = front.runEngine({ klines: bars, tf, htf, settings, lastBarForming: false });
        assert.deepStrictEqual(r.result, viaFront, `${tf} / ${settings.execMode}: frontend ilə fərq`);
      }
    }
  },
);

test("eyni şam daxilində nəticə keşdən verilir, yeni şam yekunlaşanda yenilənir", async () => {
  const first = await analyzeEngine(req("15m"));
  const callsAfterFirst = upstreamCalls;
  now += 10_000; // keş ömrü (15 s) daxilində, eyni şam
  const second = await analyzeEngine(req("15m"));
  assert.equal(second, first);
  assert.equal(upstreamCalls, callsAfterFirst, "keşdən gəlməlidir");

  const tfMs = TF_MS["15m"];
  now = Math.floor(now / tfMs) * tfMs + tfMs + 9_000;
  const third = await analyzeEngine(req("15m"));
  assert.notEqual(third, first);
  assert.equal(third.input.lastOpenTime, first.input.lastOpenTime! + tfMs);
});

test("parametrlər: tip yoxlaması, preset, UI sahələri nəticəyə təsir etmir", () => {
  assert.equal(engineSettingsInput.safeParse({ tpRatios: "x" }).success, false);
  assert.equal(engineSettingsInput.safeParse({ strategy: "moon" }).success, false);
  assert.equal(engineSettingsInput.safeParse({ minScore: "70" }).success, false);
  assert.equal(engineSettingsInput.safeParse({ weights: { evil: 1 } }).success, false);
  const parsed = engineSettingsInput.parse({ minScore: 70, panelSide: "left", repaintMode: "fast" });
  assert.deepEqual(parsed, { minScore: 70 });

  const d = resolveEngineSettings({});
  assert.equal(d.repaintMode, "safe");
  assert.equal(d.minScore, DEFAULT_SETTINGS.minScore);
  assert.equal(resolveEngineSettings({}, "conservative").minScore, 72);
  assert.equal(resolveEngineSettings({ minScore: 999 }).minScore, d.minScoreMax, "sanitizeSettings sıxışdırır");
  assert.equal(resolveEngineSettings({ marketType: "spot", leverage: 20 }).leverage, 1);
});

test("HTTP: /api/engine/analyze validasiya və uğurlu cavab", async () => {
  const app = express();
  app.use("/api/engine", engineRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/engine/analyze`;
  try {
    const bad = async (qs: string) => (await fetch(`${base}?${qs}`)).status;
    assert.equal(await bad("interval=15m"), 400);
    assert.equal(await bad("symbol=btc&interval=2h"), 400);
    assert.equal(await bad("symbol=BTC/USDT&interval=15m"), 400);
    assert.equal(await bad("symbol=BTC&interval=15m&preset=yolo"), 400);
    assert.equal(await bad(`symbol=BTC&interval=15m&settings=${encodeURIComponent("{bad")}`), 400);
    assert.equal(await bad(`symbol=BTC&interval=15m&settings=${encodeURIComponent('{"tpRatios":"x"}')}`), 400);
    assert.equal(await bad("symbol=NOPE&interval=15m"), 404);

    const ok = await fetch(`${base}?symbol=btc&interval=15m&limit=500&preset=balanced&mtf=1&settings=${encodeURIComponent('{"minScore":66}')}`);
    assert.equal(ok.status, 200);
    const { data } = (await ok.json()) as { data: Awaited<ReturnType<typeof buildAnalysis>> };
    assert.equal(data.symbol, "BTCUSDT");
    assert.equal(data.engine.hash, ENGINE_CORE.hash);
    assert.equal(data.settings.minScore, 66);
    assert.equal(data.input.bars, 500);
    assert.equal(data.result.ok, true);
    assert.equal(data.mtf?.length, 8);
    assert.ok(data.input.lastCloseTime! < now);
  } finally {
    server.close();
  }
});
