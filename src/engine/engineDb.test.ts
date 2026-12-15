/**
 * Mərhələ 4–5 inteqrasiya testləri — REAL PostgreSQL ilə.
 *
 * Yalnız ENGINE_TEST_DATABASE_URL verildikdə işləyir və yalnız lokal host-a
 * (127.0.0.1 / localhost) qoşulur: .env-dəki istehsal bazasına heç vaxt.
 *   ENGINE_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/engine_test npm test
 * Baza migrasiya olunmuş olmalıdır (prisma migrate deploy).
 */
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";

const URL_ = process.env.ENGINE_TEST_DATABASE_URL ?? "";
const host = (() => {
  try {
    return new URL(URL_).hostname;
  } catch {
    return "";
  }
})();
const enabled = host === "127.0.0.1" || host === "localhost";
if (enabled) {
  process.env.DATABASE_URL = URL_;
  process.env.JWT_SECRET = "engine-test-secret-engine-test-secret-1234";
  process.env.NODE_ENV = "test";
}

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 2, 10, 0, 0);

describe("engine DB integration", { skip: enabled ? false : "ENGINE_TEST_DATABASE_URL (local) not set" }, () => {
  // Dinamik import: env yuxarıda qurulandan SONRA (Prisma klienti DATABASE_URL-i oxuyur)
  let prisma: import("@prisma/client").PrismaClient;
  let mods: {
    settingsStore: typeof import("./persistence/settingsStore.js");
    signalStore: typeof import("./persistence/signalStore.js");
    sink: typeof import("./persistence/signalSink.js");
    bt: typeof import("./backtest/backtestService.js");
    alerts: typeof import("./alerts/alertService.js");
    settingsInput: typeof import("./settingsInput.js");
    jwt: typeof import("../lib/jwt.js");
    runtime: typeof import("./runtime.js");
    pool: typeof import("./worker/workerPool.js");
  };
  let userA: string;
  let userB: string;

  before(async () => {
    ({ prisma } = await import("../db/prisma.js"));
    mods = {
      settingsStore: await import("./persistence/settingsStore.js"),
      signalStore: await import("./persistence/signalStore.js"),
      sink: await import("./persistence/signalSink.js"),
      bt: await import("./backtest/backtestService.js"),
      alerts: await import("./alerts/alertService.js"),
      settingsInput: await import("./settingsInput.js"),
      jwt: await import("../lib/jwt.js"),
      runtime: await import("./runtime.js"),
      pool: await import("./worker/workerPool.js"),
    };
    await clean();
    const a = await prisma.user.create({ data: { username: "eng_a", email: "eng_a@test.local", passwordHash: "x", emailVerifiedAt: new Date() } });
    const b = await prisma.user.create({ data: { username: "eng_b", email: "eng_b@test.local", passwordHash: "x" } });
    userA = a.id;
    userB = b.id;
  });

  after(async () => {
    await clean();
    await mods.pool.shutdownWorkerPool();
    await prisma.$disconnect();
  });

  async function clean() {
    await prisma.alertDelivery.deleteMany({});
    await prisma.alertSubscription.deleteMany({});
    await prisma.signalLog.deleteMany({});
    await prisma.backtestRun.deleteMany({});
    await prisma.engineSettings.deleteMany({});
    await prisma.user.deleteMany({ where: { email: { endsWith: "@test.local" } } });
  }

  // ───────── EngineSettings ─────────

  describe("settings store", () => {
    beforeEach(async () => {
      await prisma.engineSettings.deleteMany({});
    });

    test("default → create(v0) → update(v1) → stale conflict → delete", async () => {
      const { getProfile, putProfile, deleteProfile, SettingsConflictError } = mods.settingsStore;
      const { sanitizeStoredSettings } = mods.settingsInput;
      const d = await getProfile(prisma, userA);
      assert.equal(d.exists, false);
      assert.equal(d.version, 0);

      const s1 = sanitizeStoredSettings({ minScore: 72, execMode: "conservative", panelSide: "left" });
      const p1 = await putProfile(prisma, userA, "custom", s1, 0);
      assert.equal(p1.version, 1);
      assert.equal(p1.settings.minScore, 72);
      assert.equal(p1.settings.panelSide, "left");

      // İkinci cihaz da "profil yoxdur" sanır → 409 + cari vəziyyət
      await assert.rejects(putProfile(prisma, userA, "custom", s1, 0), (e: unknown) => e instanceof SettingsConflictError && e.current.version === 1);

      const p2 = await putProfile(prisma, userA, "balanced", sanitizeStoredSettings({ minScore: 60 }), 1);
      assert.equal(p2.version, 2);
      // Köhnə versiya ilə yazmaq — rədd, DB dəyişmir
      await assert.rejects(putProfile(prisma, userA, "custom", s1, 1), SettingsConflictError);
      assert.equal((await getProfile(prisma, userA)).settings.minScore, 60);

      // Versiyasız yazı (son yazan qalib) — artırır
      const p3 = await putProfile(prisma, userA, "custom", s1);
      assert.equal(p3.version, 3);

      await deleteProfile(prisma, userA);
      assert.equal((await getProfile(prisma, userA)).exists, false);
    });

    test("concurrent writes with the same version: exactly one wins", async () => {
      const { putProfile, SettingsConflictError } = mods.settingsStore;
      const { sanitizeStoredSettings } = mods.settingsInput;
      await putProfile(prisma, userA, "custom", sanitizeStoredSettings({}), 0);
      const res = await Promise.allSettled(
        [61, 62, 63, 64, 65].map((m) => putProfile(prisma, userA, "custom", sanitizeStoredSettings({ minScore: m }), 1)),
      );
      const ok = res.filter((r) => r.status === "fulfilled");
      const conflicts = res.filter((r) => r.status === "rejected" && r.reason instanceof SettingsConflictError);
      assert.equal(ok.length, 1);
      assert.equal(conflicts.length, 4);
    });

    test("corrupt stored JSON is re-sanitised on read", async () => {
      await prisma.engineSettings.create({ data: { userId: userA, preset: "weird", settings: { minScore: "lots", atrMult: -5 } } });
      const p = await mods.settingsStore.getProfile(prisma, userA);
      assert.equal(p.preset, "custom");
      assert.equal(typeof p.settings.minScore, "number");
      assert.ok(p.settings.atrMult > 0);
    });

    test("sanitize clamps out-of-range numbers through the shared engine sanitizer", () => {
      const s = mods.settingsInput.sanitizeStoredSettings({ minScore: 100, riskPct: 0.0001 } as never);
      const again = mods.settingsInput.sanitizeStoredSettings(s as never);
      assert.deepEqual(again, s); // idempotent
    });
  });

  // ───────── SignalLog ─────────

  function fakeSignal(time: number, kind = "CONFIRMED_LONG", score = 80) {
    const side = kind.endsWith("LONG") ? "long" : "short";
    return {
      time, kind, side, early: kind.startsWith("EARLY"), score, grade: "A", strategy: "trend", regime: "TRENDING_UP",
      syncScore: 70, delay: 0, reasons: ["r1"], contributors: [],
      plan: { entry: 100, stopLoss: 95, tp: [105, 110, 115], effectiveRr: 2, rr: [1, 2, 3], plannedRr: 2, rrTooLow: false, slSource: "atr", notes: [] },
      money: null,
    } as never;
  }
  const ctx = (h: string, extra: Partial<{ userId: string | null; source: "live" | "catch-up" | "late" }> = {}) => ({
    symbol: "BTCUSDT", tf: "1m", settingsHash: h, engineHash: "e".repeat(64), preset: "balanced", userId: null, source: "live" as const, ...extra,
  });

  describe("signal log", () => {
    beforeEach(async () => {
      await prisma.alertDelivery.deleteMany({});
      await prisma.signalLog.deleteMany({});
    });

    test("duplicate writes (reconnect / catch-up / snapshot) keep one row", async () => {
      const { recordSignals, toSignalRow } = mods.signalStore;
      const h = "a".repeat(64);
      const rows = [toSignalRow(fakeSignal(T0), ctx(h)), toSignalRow(fakeSignal(T0 + MIN, "EARLY_SHORT", 66), ctx(h))];
      const first = await recordSignals(prisma, rows);
      assert.deepEqual(first.map((r) => r.created), [true, true]);
      const again = await recordSignals(prisma, rows.map((r) => ({ ...r, source: "catch-up" })));
      assert.deepEqual(again.map((r) => r.created), [false, false]);
      assert.deepEqual(again.map((r) => r.id).sort(), first.map((r) => r.id).sort());
      assert.equal(await prisma.signalLog.count(), 2);
      const row = await prisma.signalLog.findFirst({ where: { kind: "CONFIRMED_LONG" } });
      assert.equal(row?.source, "live"); // ilk yazı qalır
      assert.equal(row?.entry, 100);
      assert.equal(row?.tp3, 115);
    });

    test("parallel writers race on the same signal: unique constraint keeps one", async () => {
      const { recordSignals, toSignalRow } = mods.signalStore;
      const h = "b".repeat(64);
      await Promise.all(Array.from({ length: 8 }, () => recordSignals(prisma, [toSignalRow(fakeSignal(T0), ctx(h))])));
      assert.equal(await prisma.signalLog.count({ where: { settingsHash: h } }), 1);
    });

    test("raw insert of a duplicate key is rejected by the database itself", async () => {
      const { toSignalRow } = mods.signalStore;
      const row = toSignalRow(fakeSignal(T0), ctx("c".repeat(64)));
      await prisma.signalLog.create({ data: row as never });
      await assert.rejects(prisma.signalLog.create({ data: row as never }), (e: { code?: string }) => e.code === "P2002");
    });

    test("different settings hash = different row (same bar, same kind)", async () => {
      const { recordSignals, toSignalRow } = mods.signalStore;
      await recordSignals(prisma, [toSignalRow(fakeSignal(T0), ctx("d".repeat(64))), toSignalRow(fakeSignal(T0), ctx("e".repeat(64)))]);
      assert.equal(await prisma.signalLog.count(), 2);
    });

    test("keyset pagination: stable, no gaps or overlaps, filters", async () => {
      const { recordSignals, toSignalRow, listSignals } = mods.signalStore;
      const h = "f".repeat(64);
      const rows = [];
      for (let i = 0; i < 25; i++) rows.push(toSignalRow(fakeSignal(T0 + i * MIN, i % 2 ? "CONFIRMED_SHORT" : "CONFIRMED_LONG"), ctx(h)));
      // Eyni barTime-da iki növ — sıralamada id ikinci açardır
      rows.push(toSignalRow(fakeSignal(T0 + 24 * MIN, "EARLY_LONG", 60), ctx(h)));
      await recordSignals(prisma, rows);

      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await listSignals(prisma, { settingsHash: h, limit: 10, cursor });
        for (let i = 1; i < page.items.length; i++) {
          const a = page.items[i - 1], b = page.items[i];
          assert.ok(a.barTime > b.barTime || (a.barTime.getTime() === b.barTime.getTime() && a.id > b.id));
        }
        seen.push(...page.items.map((x) => x.id));
        cursor = page.nextCursor ?? undefined;
        pages++;
        // Səhifələr arası yeni (daha yeni) siqnal gəlsə də sonrakı səhifə pozulmur
        if (pages === 1) await recordSignals(prisma, [toSignalRow(fakeSignal(T0 + 99 * MIN), ctx(h))]);
      } while (cursor);
      assert.equal(pages, 3);
      assert.equal(seen.length, 26);
      assert.equal(new Set(seen).size, 26);

      const shorts = await listSignals(prisma, { settingsHash: h, side: "short", limit: 100 });
      assert.ok(shorts.items.length === 12 && shorts.items.every((x) => x.side === "short"));
      const confirmed = await listSignals(prisma, { settingsHash: h, confirmedOnly: true, limit: 100 });
      assert.ok(confirmed.items.every((x) => !x.early));
      const ranged = await listSignals(prisma, { settingsHash: h, from: new Date(T0 + 5 * MIN), to: new Date(T0 + 9 * MIN), limit: 100 });
      assert.equal(ranged.items.length, 5);
    });

    test("SignalSink: hub batches twice → written once, onStored sees created flag", async () => {
      const seen: { created: boolean; source: string }[] = [];
      const sink = new mods.sink.SignalSink(prisma, async (s) => {
        seen.push(...s.map((x) => ({ created: x.created, source: x.source })));
      });
      const batch = { ctx: ctx("1".repeat(64)), items: [{ signal: fakeSignal(T0), source: "live" as const }] };
      await sink.handle(batch as never);
      await sink.handle({ ...batch, items: [{ signal: fakeSignal(T0), source: "catch-up" as const }] } as never);
      assert.equal(sink.counters.written, 1);
      assert.equal(sink.counters.duplicates, 1);
      assert.deepEqual(seen, [{ created: true, source: "live" }, { created: false, source: "catch-up" }]);
      sink.stop();
    });

    test("SignalSink: DB failure → queued and retried idempotently", async () => {
      let fail = true;
      const flaky = {
        signalLog: new Proxy(prisma.signalLog, {
          get(t, p) {
            if (p === "create" && fail) return async () => { throw Object.assign(new Error("down"), { code: "P1001" }); };
            return (t as never)[p];
          },
        }),
      };
      const sink = new mods.sink.SignalSink(flaky as never);
      const batch = { ctx: ctx("2".repeat(64)), items: [{ signal: fakeSignal(T0), source: "live" as const }] };
      await sink.handle(batch as never);
      assert.equal(sink.counters.failures, 1);
      assert.equal(await prisma.signalLog.count({ where: { settingsHash: "2".repeat(64) } }), 0);
      fail = false;
      await sink.handle(batch as never); // canlı yenidən yazdı
      await sink.flush(); // növbədəki eyni sətir — təkrar yaranmır
      assert.equal(await prisma.signalLog.count({ where: { settingsHash: "2".repeat(64) } }), 1);
      sink.stop();
    });
  });

  // ───────── Alerts ─────────

  describe("alerts", () => {
    class FakeHub {
      pins = new Map<string, unknown>();
      failNext = false;
      async pin(req: unknown, id: string) {
        if (this.failNext) {
          this.failNext = false;
          throw new Error("channel failed");
        }
        this.pins.set(id, req);
      }
      unpin(id: string) {
        this.pins.delete(id);
      }
    }
    let sent: { to: string; subject: string }[] = [];
    const mailer = () => ({ send: async (m: { to: string; subject: string }) => void sent.push(m) });
    let now = T0 + 2 * MIN;

    beforeEach(async () => {
      sent = [];
      now = T0 + 2 * MIN;
      await prisma.alertDelivery.deleteMany({});
      await prisma.alertSubscription.deleteMany({});
      await prisma.signalLog.deleteMany({});
    });

    function svc(hub = new FakeHub()) {
      return { hub, s: new mods.alerts.AlertService(prisma, hub as never, mailer as never, () => now, "https://example.test") };
    }

    test("create requires verified email; duplicate → 409; failed pin rolls back", async () => {
      const { s, hub } = svc();
      const settings = mods.settingsInput.resolveEngineSettings({});
      const input = { symbol: "BTCUSDT", tf: "1m" as const, kinds: ["CONFIRMED_LONG"], minScore: 70, preset: "balanced", settings };
      await assert.rejects(s.create(userB, false, input), (e: { status?: number }) => e.status === 403);
      const row = await s.create(userA, true, input);
      assert.ok(hub.pins.has(`sub:${row.id}`));
      await assert.rejects(s.create(userA, true, input), (e: { status?: number }) => e.status === 409);
      hub.failNext = true;
      await assert.rejects(s.create(userA, true, { ...input, tf: "5m" }));
      assert.equal(await prisma.alertSubscription.count({ where: { userId: userA } }), 1);

      await s.update(userA, row.id, { enabled: false });
      assert.ok(!hub.pins.has(`sub:${row.id}`));
      await s.update(userA, row.id, { enabled: true });
      assert.ok(hub.pins.has(`sub:${row.id}`));
      assert.equal(await s.update(userB, row.id, { enabled: false }), null); // başqasının abunəliyi
      assert.equal(await s.remove(userB, row.id), false);
      assert.equal(await s.remove(userA, row.id), true);
      assert.equal(hub.pins.size, 0);
    });

    test("dispatch: one email per (subscription, signal) — even on repeated dispatch / restart", async () => {
      const { s } = svc();
      const settings = mods.settingsInput.resolveEngineSettings({});
      const h = mods.settingsInput.settingsHash(settings);
      await s.create(userA, true, { symbol: "BTCUSDT", tf: "1m", kinds: ["CONFIRMED_LONG", "EARLY_SHORT"], minScore: 70, preset: "balanced", settings });

      const sink = new mods.sink.SignalSink(prisma, (x) => s.dispatch(x));
      const sig = { ctx: ctx(h), items: [{ signal: fakeSignal(T0, "CONFIRMED_LONG", 82), source: "live" as const }] };
      await sink.handle(sig as never);
      await sink.handle({ ...sig, items: [{ ...sig.items[0], source: "catch-up" as const }] } as never);
      // Yeni AlertService nüsxəsi (server restart) eyni siqnalı yenə görür
      await svc().s.dispatch((await mods.signalStore.recordSignals(prisma, [mods.signalStore.toSignalRow(fakeSignal(T0, "CONFIRMED_LONG", 82), ctx(h))])).map((x) => ({ ...x, source: "live" })));
      assert.equal(sent.length, 1);
      assert.match(sent[0].subject, /BTCUSDT/);
      assert.equal(sent[0].to, "eng_a@test.local");
      assert.equal(await prisma.alertDelivery.count({ where: { status: "sent" } }), 1);

      // Filtr: aşağı skor, abunə olunmamış növ, late, köhnə
      await sink.handle({ ctx: ctx(h), items: [{ signal: fakeSignal(T0 + MIN, "CONFIRMED_LONG", 50), source: "live" }] } as never);
      await sink.handle({ ctx: ctx(h), items: [{ signal: fakeSignal(T0 + MIN, "CONFIRMED_SHORT", 90), source: "live" }] } as never);
      await sink.handle({ ctx: ctx(h), items: [{ signal: fakeSignal(T0 + MIN, "EARLY_SHORT", 90), source: "late" }] } as never);
      now = T0 + 60 * MIN;
      await sink.handle({ ctx: ctx(h), items: [{ signal: fakeSignal(T0 - 30 * MIN, "EARLY_SHORT", 90), source: "live" }] } as never);
      assert.equal(sent.length, 1);
      // Başqa parametr imzası — bu abunəliyə aid deyil
      now = T0 + 2 * MIN;
      await sink.handle({ ctx: ctx("9".repeat(64)), items: [{ signal: fakeSignal(T0 + MIN, "EARLY_SHORT", 90), source: "live" }] } as never);
      assert.equal(sent.length, 1);
      // Uyğun ikinci siqnal → ikinci email
      await sink.handle({ ctx: ctx(h), items: [{ signal: fakeSignal(T0 + MIN, "EARLY_SHORT", 75), source: "live" }] } as never);
      assert.equal(sent.length, 2);
      sink.stop();
    });

    test("start() re-pins enabled subscriptions only", async () => {
      const settings = mods.settingsInput.resolveEngineSettings({});
      const first = svc();
      const a = await first.s.create(userA, true, { symbol: "ETHUSDT", tf: "5m", kinds: ["CONFIRMED_LONG"], minScore: 0, preset: "balanced", settings });
      const b = await first.s.create(userA, true, { symbol: "SOLUSDT", tf: "5m", kinds: ["CONFIRMED_LONG"], minScore: 0, preset: "balanced", settings });
      await first.s.update(userA, b.id, { enabled: false });
      const restarted = svc();
      await restarted.s.start();
      assert.deepEqual([...restarted.hub.pins.keys()], [`sub:${a.id}`]);
    });
  });

  // ───────── Backtests ─────────

  describe("backtests", () => {
    function synth(n: number, tfMs: number, endOpen: number) {
      const k = [];
      let p = 100;
      for (let i = 0; i < n; i++) {
        const o = p;
        p = p * (1 + Math.sin(i / 17) * 0.006 + (((i * 7919) % 13) - 6) / 1500);
        const openTime = endOpen - (n - 1 - i) * tfMs;
        k.push({ openTime, open: o, high: Math.max(o, p) * 1.003, low: Math.min(o, p) * 0.997, close: p, volume: 100 + (i % 50), closeTime: openTime + tfMs - 1 });
      }
      return k;
    }

    beforeEach(async () => {
      await prisma.backtestRun.deleteMany({});
    });

    async function waitFor(id: string, ms = 30_000) {
      const end = Date.now() + ms;
      for (;;) {
        const r = await prisma.backtestRun.findUnique({ where: { id } });
        if (r && ["done", "failed", "cancelled"].includes(r.status)) return r;
        if (Date.now() > end) throw new Error(`timeout: ${r?.status}`);
        await new Promise((res) => setTimeout(res, 50));
      }
    }

    test("runs in worker on confirmed bars only; result equals direct engine run", async () => {
      const now = Date.UTC(2026, 10, 20, 12, 7, 30);
      const tf = 15 * MIN;
      // Son şam hələ formalaşır (now-dan sonra bağlanır) — atılmalıdır
      const lastOpen = Math.floor(now / tf) * tf;
      const data = synth(900, tf, lastOpen);
      const history = async (_s: string, _i: string, limit: number) => ({ data: data.slice(-limit), asOf: now, exhausted: false });
      const svcB = new mods.bt.BacktestService({ db: prisma, history: history as never, now: () => now });
      const settings = mods.settingsInput.resolveEngineSettings({ useMtf: false });
      const run = await svcB.create({ userId: userA, symbol: "BTCUSDT", tf: "15m", bars: 800, preset: "custom", settings });
      const done = await waitFor(run.id);
      assert.equal(done.status, "done", done.error ?? "");
      assert.equal(done.barsUsed, 800);
      assert.equal(done.toTime?.getTime(), lastOpen - 1); // formalaşan şam atıldı
      const { runEngine } = await import("./core/indicators/engine/engine.js");
      const direct = runEngine({ klines: data.slice(-801, -1), tf: "15m", htf: {}, settings, lastBarForming: false });
      // jsonb ədədləri ~15 rəqəmə qədər saxlayır — son ulp fərqi ola bilər
      const exp = JSON.parse(JSON.stringify(direct.stats)) as Record<string, number>;
      const got = done.stats as Record<string, number>;
      assert.deepEqual(Object.keys(got).sort(), Object.keys(exp).sort());
      for (const k of Object.keys(exp)) {
        if (typeof exp[k] === "number") assert.ok(Math.abs(got[k] - exp[k]) <= 1e-12 * Math.max(1, Math.abs(exp[k])), k);
        else assert.deepEqual(got[k], exp[k], k);
      }
      assert.equal(done.tradesTotal, direct.trades.length);
      assert.equal(done.signalsTotal, direct.signals.length);
      svcB.shutdown();
    });

    test("per-user active limit, cancel of queued job, not enough history → failed", async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const now = Date.UTC(2026, 10, 20, 12, 0, 0);
      const data = synth(250, MIN, now - MIN); // < BACKTEST_MIN_BARS
      const history = async (_s: string, _i: string, limit: number) => {
        await gate;
        return { data: data.slice(-limit), asOf: now, exhausted: false };
      };
      const svcB = new mods.bt.BacktestService({ db: prisma, history: history as never, now: () => now });
      const settings = mods.settingsInput.resolveEngineSettings({ useMtf: false });
      const req = { userId: userB, symbol: "BTCUSDT", tf: "1m" as const, bars: 1000, preset: "custom", settings };
      const r1 = await svcB.create(req);
      const r2 = await svcB.create(req);
      await assert.rejects(svcB.create(req), (e: { status?: number }) => e.status === 429);
      assert.equal(await svcB.cancel(userA, r2.id), false); // başqasının işi
      assert.equal(await svcB.cancel(userB, r2.id), true);
      release();
      const d1 = await waitFor(r1.id);
      assert.equal(d1.status, "failed"); // 250 şam < minimum
      assert.match(d1.error ?? "", /tarixçə/);
      assert.equal((await prisma.backtestRun.findUnique({ where: { id: r2.id } }))?.status, "cancelled");
      svcB.shutdown();
    });

    test("recover(): running → failed, queued → re-run", async () => {
      const now = Date.UTC(2026, 10, 20, 12, 0, 0);
      const data = synth(700, MIN, now - MIN);
      const settings = mods.settingsInput.resolveEngineSettings({ useMtf: false });
      const base = { userId: userA, symbol: "BTCUSDT", tf: "1m", bars: 600, preset: "custom", settings: settings as never, settingsHash: "x".repeat(64), engineHash: "y".repeat(64) };
      const stuck = await prisma.backtestRun.create({ data: { ...base, status: "running" } });
      const queued = await prisma.backtestRun.create({ data: { ...base, status: "queued" } });
      const svcB = new mods.bt.BacktestService({ db: prisma, history: (async () => ({ data, asOf: now, exhausted: false })) as never, now: () => now });
      await svcB.recover();
      assert.equal((await prisma.backtestRun.findUnique({ where: { id: stuck.id } }))?.status, "failed");
      assert.equal((await waitFor(queued.id)).status, "done");
      svcB.shutdown();
    });
  });

  // ───────── HTTP routes ─────────

  describe("routes", () => {
    let base = "";
    let server: import("node:http").Server;
    let tokenA = "";
    let tokenB = "";
    const sent: unknown[] = [];

    before(async () => {
      const express = (await import("express")).default;
      const { default: engineRouter } = await import("../routes/engine.js");
      // Runtime: real DB, saxta hub (Binance-ə qoşulmur), saxta mailer
      const rt = mods.runtime.createEngineRuntime({ db: prisma, mailer: () => ({ send: async (m) => void sent.push(m) }) });
      const pins = new Map<string, unknown>();
      (rt.hub as unknown as { pin: unknown }).pin = async (_r: unknown, id: string) => void pins.set(id, _r);
      (rt.hub as unknown as { unpin: unknown }).unpin = (id: string) => void pins.delete(id);
      mods.runtime.__setEngineRuntime(rt);
      const app = express();
      app.use(express.json());
      app.use("/api/engine", engineRouter);
      server = app.listen(0);
      await new Promise((r) => server.once("listening", r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/engine`;
      tokenA = mods.jwt.signToken({ userId: userA, email: "eng_a@test.local", username: "eng_a", tv: 0 });
      tokenB = mods.jwt.signToken({ userId: userB, email: "eng_b@test.local", username: "eng_b", tv: 0 });
      await prisma.engineSettings.deleteMany({});
    });

    after(async () => {
      server?.close();
      await mods.runtime.shutdownEngineRuntime();
    });

    const call = (method: string, path: string, token?: string, body?: unknown) =>
      fetch(base + path, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });

    test("auth is required for private endpoints", async () => {
      for (const [m, p] of [["GET", "/settings"], ["PUT", "/settings"], ["DELETE", "/settings"], ["GET", "/backtests"], ["POST", "/backtests"], ["GET", "/alerts"], ["POST", "/alerts"]] as const) {
        assert.equal((await call(m, p)).status, 401, `${m} ${p}`);
      }
      assert.equal((await call("GET", "/settings", "garbage")).status, 401);
      assert.equal((await call("GET", "/signals?mine=1")).status, 401);
      assert.equal((await call("GET", "/analyze?symbol=BTCUSDT&profile=me")).status, 401);
    });

    test("settings CRUD with version lock over HTTP", async () => {
      let r = await call("GET", "/settings", tokenA);
      let j = (await r.json()) as { data: { exists: boolean; version: number; settingsHash: string } };
      assert.equal(j.data.exists, false);
      const defaultHash = j.data.settingsHash;

      r = await call("PUT", "/settings", tokenA, { preset: "custom", settings: { minScore: 77, panelSide: "left" }, version: 0 });
      j = await r.json() as never;
      assert.equal(r.status, 200);
      assert.equal(j.data.version, 1);
      assert.notEqual(j.data.settingsHash, defaultHash);

      r = await call("PUT", "/settings", tokenA, { preset: "custom", settings: { minScore: 70 }, version: 0 });
      assert.equal(r.status, 409);
      const c = (await r.json()) as { current: { version: number; settings: { minScore: number } } };
      assert.equal(c.current.version, 1);
      assert.equal(c.current.settings.minScore, 77);

      // Yoxlama: naməlum açar, səhv tip, səhv preset
      // Naməlum açar rədd edilmir, sadəcə atılır (köhnə/yeni frontend versiyaları uyğun qalsın)
      const stripped = await call("PUT", "/settings", tokenA, { preset: "custom", settings: { minScore: 77, panelSide: "left", hack: 1 } });
      assert.equal(stripped.status, 200);
      assert.ok(!("hack" in ((await stripped.json()) as { data: { settings: object } }).data.settings));
      assert.equal((await call("PUT", "/settings", tokenA, { preset: "custom", settings: { minScore: "x" } })).status, 400);
      assert.equal((await call("PUT", "/settings", tokenA, { preset: "yolo", settings: {} })).status, 400);

      // B istifadəçisi A-nın profilini görmür
      j = (await (await call("GET", "/settings", tokenB)).json()) as never;
      assert.equal(j.data.exists, false);

      assert.equal((await call("DELETE", "/settings", tokenA)).status, 204);
      j = (await (await call("GET", "/settings", tokenA)).json()) as never;
      assert.equal(j.data.exists, false);
    });

    test("signals listing: validation, mine=1 uses stored profile hash, cursor", async () => {
      await prisma.signalLog.deleteMany({});
      await call("PUT", "/settings", tokenA, { preset: "custom", settings: { minScore: 66 } });
      const prof = (await (await call("GET", "/settings", tokenA)).json()) as { data: { settingsHash: string } };
      const { recordSignals, toSignalRow } = mods.signalStore;
      const rows = [];
      for (let i = 0; i < 5; i++) rows.push(toSignalRow(fakeSignal(T0 + i * MIN), ctx(prof.data.settingsHash, { userId: userA })));
      rows.push(toSignalRow(fakeSignal(T0), ctx("0".repeat(64))));
      await recordSignals(prisma, rows);

      assert.equal((await call("GET", "/signals?interval=7m")).status, 400);
      assert.equal((await call("GET", "/signals?cursor=%%%")).status, 400);
      assert.equal((await call("GET", "/signals?limit=1000")).status, 400);

      let r = await call("GET", "/signals?mine=1&limit=2", tokenA);
      let j = (await r.json()) as { data: { items: { mine: boolean; barTime: number }[]; nextCursor: string | null } };
      assert.equal(j.data.items.length, 2);
      assert.ok(j.data.items.every((x) => x.mine));
      assert.ok(j.data.nextCursor);
      r = await call("GET", `/signals?mine=1&limit=10&cursor=${j.data.nextCursor}`, tokenA);
      j = await r.json() as never;
      assert.equal(j.data.items.length, 3);
      const all = (await (await call("GET", "/signals?symbol=BTC")).json()) as { data: { items: unknown[] } };
      assert.equal(all.data.items.length, 6);
    });

    test("backtests over HTTP: validation, ownership", async () => {
      assert.equal((await call("POST", "/backtests", tokenA, { symbol: "BTCUSDT", interval: "15m", bars: 10 })).status, 400);
      assert.equal((await call("POST", "/backtests", tokenA, { symbol: "BTCUSDT", interval: "2m", bars: 1000 })).status, 400);
      const run = await prisma.backtestRun.create({
        data: { userId: userA, symbol: "BTCUSDT", tf: "1m", bars: 500, preset: "custom", settings: {}, settingsHash: "x".repeat(64), engineHash: "y".repeat(64), status: "done" },
      });
      assert.equal((await call("GET", `/backtests/${run.id}`, tokenB)).status, 404);
      const r = await call("GET", `/backtests/${run.id}`, tokenA);
      assert.equal(r.status, 200);
      const j = (await r.json()) as { data: Record<string, unknown> };
      assert.equal(j.data.id, run.id);
      assert.ok(!("userId" in j.data));
      const list = (await (await call("GET", "/backtests", tokenA)).json()) as { data: { items: { id: string }[] } };
      assert.ok(list.data.items.some((x) => x.id === run.id));
      assert.equal((await call("DELETE", `/backtests/${run.id}`, tokenB)).status, 404);
      assert.equal((await call("DELETE", `/backtests/${run.id}`, tokenA)).status, 204);
    });

    test("alerts over HTTP: unverified email → 403, CRUD for verified user", async () => {
      await prisma.alertSubscription.deleteMany({});
      const body = { symbol: "ETHUSDT", interval: "15m", kinds: ["CONFIRMED_LONG"], minScore: 70 };
      assert.equal((await call("POST", "/alerts", tokenB, body)).status, 403);
      assert.equal((await call("POST", "/alerts", tokenA, { ...body, kinds: ["NOPE"] })).status, 400);
      let r = await call("POST", "/alerts", tokenA, body);
      assert.equal(r.status, 201);
      const created = (await r.json()) as { data: { id: string; kinds: string[] } };
      assert.deepEqual(created.data.kinds, ["CONFIRMED_LONG"]);
      assert.equal((await call("POST", "/alerts", tokenA, body)).status, 409);
      r = await call("PATCH", `/alerts/${created.data.id}`, tokenA, { enabled: false, minScore: 80 });
      assert.equal(r.status, 200);
      assert.equal((await call("PATCH", `/alerts/${created.data.id}`, tokenA, { userId: "x" })).status, 400);
      assert.equal((await call("PATCH", `/alerts/${created.data.id}`, tokenB, { enabled: true })).status, 404);
      const list = (await (await call("GET", "/alerts", tokenA)).json()) as { data: { items: { enabled: boolean; minScore: number }[]; emailVerified: boolean } };
      assert.equal(list.data.emailVerified, true);
      assert.equal(list.data.items[0].enabled, false);
      assert.equal(list.data.items[0].minScore, 80);
      assert.equal((await call("DELETE", `/alerts/${created.data.id}`, tokenB)).status, 404);
      assert.equal((await call("DELETE", `/alerts/${created.data.id}`, tokenA)).status, 204);
    });
  });
});
