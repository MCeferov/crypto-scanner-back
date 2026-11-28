import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { atrWilder, computeTrend4x4, mtfWindow, trendLine, type TrendBar } from "./trend4x4";

const HOUR = 3_600_000;

/** Sadə sintetik seriya: verilmiş close-lar, ±1 high/low */
function bars(closes: number[]): TrendBar[] {
  return closes.map((c, i) => ({ openTime: i * HOUR, high: c + 1, low: c - 1, close: c }));
}

function ramp(from: number, to: number, n: number): number[] {
  return Array.from({ length: n }, (_, i) => from + ((to - from) * i) / (n - 1));
}

describe("trend4x4", () => {
  it("ATR warms up for exactly `period` bars", () => {
    const atr = atrWilder(bars(ramp(100, 120, 30)), 10);
    assert.equal(atr.slice(0, 10).every((v) => v === null), true);
    assert.equal(typeof atr[10], "number");
  });

  it("trend line sits below price in an uptrend and above in a downtrend", () => {
    const up = trendLine(bars(ramp(100, 200, 80)), { period: 10, multiplier: 2 });
    const lastUp = up[up.length - 1]!;
    assert.equal(lastUp.trend, 1);
    assert.ok(lastUp.value < 200);

    const down = trendLine(bars(ramp(200, 100, 80)), { period: 10, multiplier: 2 });
    const lastDown = down[down.length - 1]!;
    assert.equal(lastDown.trend, -1);
    assert.ok(lastDown.value > 100);
  });

  it("emits a SELL after an up→down reversal and a BUY after down→up", () => {
    const series = [...ramp(100, 200, 80), ...ramp(199, 80, 80), ...ramp(81, 220, 80)];
    const r = computeTrend4x4(bars(series));
    const types = r.signals.map((s) => s.type);
    assert.deepEqual(types, ["SELL", "BUY"]);
    assert.equal(r.current?.state, 1);
    assert.equal(r.current?.lastSignal?.type, "BUY");
  });

  it("never repeats the same signal type back to back", () => {
    const noisy = Array.from({ length: 400 }, (_, i) => 100 + Math.sin(i / 7) * 15 + Math.sin(i / 2) * 4);
    const { signals } = computeTrend4x4(bars(noisy));
    for (let i = 1; i < signals.length; i++) assert.notEqual(signals[i].type, signals[i - 1].type);
  });

  it("returns an empty result for too little history", () => {
    const r = computeTrend4x4(bars([1, 2, 3]));
    assert.equal(r.current, null);
    assert.equal(r.signals.length, 0);
    assert.equal(r.fast.length, 0);
  });

  it("always yields a 4-timeframe window that contains the chart interval", () => {
    assert.deepEqual(mtfWindow("1m"), ["1m", "5m", "15m", "1h"]);
    assert.deepEqual(mtfWindow("1h"), ["1h", "4h", "1d", "1w"]);
    assert.deepEqual(mtfWindow("1w"), ["1h", "4h", "1d", "1w"]);
    assert.deepEqual(mtfWindow("1d"), ["1h", "4h", "1d", "1w"]);
  });
});
