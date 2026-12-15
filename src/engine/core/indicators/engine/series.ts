/**
 * Indicator Calculation Engine — bütün indikatorlar BİR DƏFƏ, vektor şəklində
 * hesablanır və bütün modullar (rejim, fusion, divergence, risk, backtest)
 * eyni massivləri paylaşır. Eyni indikator iki dəfə hesablanmır.
 *
 * Hər massiv klines ilə eyni uzunluqdadır; i-ci dəyər YALNIZ 0..i şamlarından
 * hesablanır (gələcəyə baxış yoxdur). Warm-up mövqeləri NaN-dır.
 *
 * Düsturlar TradingView-un daxili ta.* funksiyaları ilə uyğundur:
 *  - EMA SMA ilə toxumlanır, RSI/ATR/ADX Wilder (RMA) hamarlaması
 *  - Stoch RSI: K = SMA(stoch, 3), D = SMA(K, 3)
 *  - Supertrend: TV-nin "final band" məntiqi
 *  - TRIX: 10000 × Δ EMA³(log close)
 *  - TSI: 100 × EMA(EMA(Δ)) / EMA(EMA(|Δ|))
 */

import type { Kline } from '../../services/binanceApi';
import { sma, ema, rma, rsi, cci, dmi, trueRange, isNum, NA } from '../library/math';

/** Zəncirvari hamarlama: funksiyanı ilk sonlu dəyərdən başlayan quyruğa tətbiq et */
export function onTail(values: number[], fn: (v: number[]) => number[]): number[] {
  const out = new Array<number>(values.length).fill(NA);
  const first = values.findIndex(isNum);
  if (first < 0) return out;
  const res = fn(values.slice(first));
  for (let i = 0; i < res.length; i++) out[first + i] = res[i];
  return out;
}

export interface IndicatorParams {
  emaFast: number;      // 3
  emaSlow: number;      // 5
  stPeriod: number;     // 10
  stMult: number;       // 3
  adxPeriod: number;    // 14
  kcLength: number;     // 20
  kcAtr: number;        // 10
  kcMult: number;       // 2
  rsiPeriod: number;    // 14
  srsiRsi: number;      // 8
  srsiStoch: number;    // 10
  srsiK: number;        // 3
  srsiD: number;        // 3
  cciLength: number;    // 25
  cciSmooth: number;    // 20
  cciLevel: number;     // 90
  macdFast: number;
  macdSlow: number;
  macdSignal: number;
  trixLength: number;   // 18
  trixSignal: number;   // 9
  tsiLong: number;      // 25
  tsiShort: number;     // 13
  tsiSignal: number;    // 13
  volLength: number;    // 20
  atrPeriod: number;    // 14
  atrBaseline: number;  // 50
  pivotLeft: number;
  pivotRight: number;
}

export const DEFAULT_PARAMS: IndicatorParams = {
  emaFast: 3, emaSlow: 5,
  stPeriod: 10, stMult: 3,
  adxPeriod: 14,
  kcLength: 20, kcAtr: 10, kcMult: 2,
  rsiPeriod: 14,
  srsiRsi: 8, srsiStoch: 10, srsiK: 3, srsiD: 3,
  cciLength: 25, cciSmooth: 20, cciLevel: 90,
  macdFast: 12, macdSlow: 26, macdSignal: 9,
  trixLength: 18, trixSignal: 9,
  tsiLong: 25, tsiShort: 13, tsiSignal: 13,
  volLength: 20,
  atrPeriod: 14, atrBaseline: 50,
  pivotLeft: 5, pivotRight: 3,
};

export interface Series {
  n: number;
  open: number[]; high: number[]; low: number[]; close: number[]; volume: number[];
  openTime: number[]; closeTime: number[];
  hasVolume: boolean;

  emaFast: number[]; emaSlow: number[]; ema20: number[]; ema50: number[];
  stDir: number[]; stLine: number[];
  adx: number[]; diPlus: number[]; diMinus: number[];
  kcMid: number[]; kcUpper: number[]; kcLower: number[];
  rsi: number[];
  stochK: number[]; stochD: number[];
  cci: number[]; cciMa: number[];
  macd: number[]; macdSignal: number[]; macdHist: number[];
  trix: number[]; trixSignal: number[];
  tsi: number[]; tsiSignal: number[];
  obv: number[]; obvEma: number[];
  volSma: number[]; rvol: number[];
  atr: number[]; atrBase: number[]; atrRatio: number[];
}

function supertrend(h: number[], l: number[], c: number[], period: number, mult: number) {
  const n = c.length;
  const a = rma(trueRange(h, l, c), period);
  const dir = new Array<number>(n).fill(0);
  const line = new Array<number>(n).fill(NA);
  let up = NA;
  let dn = NA;
  let d = 1;
  for (let i = 0; i < n; i++) {
    if (!isNum(a[i])) continue;
    const hl2 = (h[i] + l[i]) / 2;
    let u = hl2 - mult * a[i];
    let dd = hl2 + mult * a[i];
    if (isNum(up) && i > 0) {
      u = c[i - 1] > up ? Math.max(u, up) : u;
      dd = c[i - 1] < dn ? Math.min(dd, dn) : dd;
      // Flip yoxlaması ƏVVƏLKİ şamın final band-ları ilə (TV: up[1], dn[1])
      if (d === -1 && c[i] > dn) d = 1;
      else if (d === 1 && c[i] < up) d = -1;
    }
    up = u;
    dn = dd;
    dir[i] = d;
    line[i] = d === 1 ? up : dn;
  }
  return { dir, line };
}

export function computeSeries(klines: Kline[], p: IndicatorParams = DEFAULT_PARAMS): Series {
  const n = klines.length;
  const open = klines.map(k => k.open);
  const high = klines.map(k => k.high);
  const low = klines.map(k => k.low);
  const close = klines.map(k => k.close);
  const volume = klines.map(k => k.volume || 0);
  const openTime = klines.map(k => k.openTime);
  const closeTime = klines.map(k => k.closeTime ?? k.openTime);
  const hasVolume = volume.filter(v => v > 0).length >= Math.min(n, 20) * 0.8;

  const emaFast = ema(close, p.emaFast);
  const emaSlow = ema(close, p.emaSlow);
  const ema20 = ema(close, 20);
  const ema50 = ema(close, 50);

  const st = supertrend(high, low, close, p.stPeriod, p.stMult);
  const { adx, diPlus, diMinus } = dmi(high, low, close, p.adxPeriod);

  // Keltner — TV default: EMA basis, ATR(10) range
  const kcMid = ema(close, p.kcLength);
  const kcRange = rma(trueRange(high, low, close), p.kcAtr);
  const kcUpper = kcMid.map((m, i) => (isNum(m) && isNum(kcRange[i]) ? m + p.kcMult * kcRange[i] : NA));
  const kcLower = kcMid.map((m, i) => (isNum(m) && isNum(kcRange[i]) ? m - p.kcMult * kcRange[i] : NA));

  const rsiArr = rsi(close, p.rsiPeriod);

  // Stochastic RSI (8, 10, 3, 3)
  const rFast = rsi(close, p.srsiRsi);
  const stoch = new Array<number>(n).fill(NA);
  for (let i = p.srsiStoch - 1; i < n; i++) {
    let lo = Infinity;
    let hi = -Infinity;
    let ok = true;
    for (let j = i - p.srsiStoch + 1; j <= i; j++) {
      const v = rFast[j];
      if (!isNum(v)) { ok = false; break; }
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (!ok) continue;
    stoch[i] = hi === lo ? 50 : ((rFast[i] - lo) / (hi - lo)) * 100;
  }
  const stochK = onTail(stoch, v => sma(v, p.srsiK));
  const stochD = onTail(stochK, v => sma(v, p.srsiD));

  // CCI (25) + hamarlama xətti SMA(20)
  const typical = klines.map(k => (k.high + k.low + k.close) / 3);
  const cciArr = cci(typical, p.cciLength);
  const cciMa = onTail(cciArr, v => sma(v, p.cciSmooth));

  // MACD
  const ef = ema(close, p.macdFast);
  const es = ema(close, p.macdSlow);
  const macd = ef.map((v, i) => (isNum(v) && isNum(es[i]) ? v - es[i] : NA));
  const macdSignal = onTail(macd, v => ema(v, p.macdSignal));
  const macdHist = macd.map((v, i) => (isNum(v) && isNum(macdSignal[i]) ? v - macdSignal[i] : NA));

  // TRIX
  const logC = close.map(v => (v > 0 ? Math.log(v) : NA));
  const t1 = onTail(logC, v => ema(v, p.trixLength));
  const t2 = onTail(t1, v => ema(v, p.trixLength));
  const t3 = onTail(t2, v => ema(v, p.trixLength));
  const trix = t3.map((v, i) => (i > 0 && isNum(v) && isNum(t3[i - 1]) ? 10000 * (v - t3[i - 1]) : NA));
  const trixSignal = onTail(trix, v => ema(v, p.trixSignal));

  // TSI
  const pc = close.map((v, i) => (i > 0 ? v - close[i - 1] : NA));
  const apc = pc.map(v => (isNum(v) ? Math.abs(v) : NA));
  const ds = onTail(onTail(pc, v => ema(v, p.tsiLong)), v => ema(v, p.tsiShort));
  const dsa = onTail(onTail(apc, v => ema(v, p.tsiLong)), v => ema(v, p.tsiShort));
  const tsi = ds.map((v, i) => (isNum(v) && isNum(dsa[i]) ? (dsa[i] === 0 ? 0 : (100 * v) / dsa[i]) : NA));
  const tsiSignal = onTail(tsi, v => ema(v, p.tsiSignal));

  // OBV
  const obv = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) {
    const s = close[i] > close[i - 1] ? 1 : close[i] < close[i - 1] ? -1 : 0;
    obv[i] = obv[i - 1] + s * volume[i];
  }
  const obvEma = ema(obv, 20);

  const volSma = sma(volume, p.volLength);
  const rvol = volume.map((v, i) => (isNum(volSma[i]) && volSma[i] > 0 ? v / volSma[i] : NA));

  const atrArr = rma(trueRange(high, low, close), p.atrPeriod);
  const atrBase = onTail(atrArr, v => sma(v, p.atrBaseline));
  const atrRatio = atrArr.map((v, i) => (isNum(v) && isNum(atrBase[i]) && atrBase[i] > 0 ? v / atrBase[i] : NA));

  return {
    n, open, high, low, close, volume, openTime, closeTime, hasVolume,
    emaFast, emaSlow, ema20, ema50,
    stDir: st.dir, stLine: st.line,
    adx, diPlus, diMinus,
    kcMid, kcUpper, kcLower,
    rsi: rsiArr, stochK, stochD,
    cci: cciArr, cciMa,
    macd, macdSignal, macdHist,
    trix, trixSignal, tsi, tsiSignal,
    obv, obvEma, volSma, rvol,
    atr: atrArr, atrBase, atrRatio,
  };
}

/** Kəsişmə köməkçiləri (yalnız i və i-1 — gələcəyə baxmır) */
export function crossOver(a: number[], b: number[] | number, i: number): boolean {
  if (i < 1) return false;
  const b0 = typeof b === 'number' ? b : b[i];
  const b1 = typeof b === 'number' ? b : b[i - 1];
  return isNum(a[i]) && isNum(a[i - 1]) && isNum(b0) && isNum(b1) && a[i - 1] <= b1 && a[i] > b0;
}

export function crossUnder(a: number[], b: number[] | number, i: number): boolean {
  if (i < 1) return false;
  const b0 = typeof b === 'number' ? b : b[i];
  const b1 = typeof b === 'number' ? b : b[i - 1];
  return isNum(a[i]) && isNum(a[i - 1]) && isNum(b0) && isNum(b1) && a[i - 1] >= b1 && a[i] < b0;
}
