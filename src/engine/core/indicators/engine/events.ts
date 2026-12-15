/**
 * Hadisə reyestri — hər indikatorun TRIGGER-lərini (kəsişmə, flip, model)
 * şam-şam güclə çıxarır. Fusion modulu bunları müxtəlif şamlarda
 * yaransalar belə zaman pəncərəsi + decay ilə birləşdirir.
 *
 * Early Momentum Detection: MACD/TRIX/TSI üçün yalnız klassik kəsişmə yox —
 * histoqram/xəttin istiqamət dəyişməsi və sürətlənməsi də (zəif güclə)
 * hadisədir. Bu, kəsişmədən adətən 1–3 şam əvvəl gəlir.
 */

import { isNum } from '../library/math';
import { crossOver, crossUnder, type Series } from './series';
import type { StructureSeries } from './structure';
import type { DivergenceSeries } from './divergence';
import type { EventSeries, EventSource } from './types';

function blank(n: number): EventSeries {
  return { bull: new Array<number>(n).fill(0), bear: new Array<number>(n).fill(0) };
}

function put(e: EventSeries, i: number, side: 'bull' | 'bear', v: number) {
  if (v > e[side][i]) e[side][i] = v;
}

/** x[i] > x[i-1] və artım sürətlənir (ikinci törəmə müsbət) */
function accelUp(x: number[], i: number): boolean {
  if (i < 2 || !isNum(x[i]) || !isNum(x[i - 1]) || !isNum(x[i - 2])) return false;
  const d1 = x[i] - x[i - 1];
  const d0 = x[i - 1] - x[i - 2];
  return d1 > 0 && d1 > d0;
}

function accelDown(x: number[], i: number): boolean {
  if (i < 2 || !isNum(x[i]) || !isNum(x[i - 1]) || !isNum(x[i - 2])) return false;
  const d1 = x[i] - x[i - 1];
  const d0 = x[i - 1] - x[i - 2];
  return d1 < 0 && d1 < d0;
}

/** İstiqamət dönüşü: əvvəl enirdi, indi qalxır */
function turnUp(x: number[], i: number): boolean {
  return i >= 2 && isNum(x[i - 2]) && x[i] > x[i - 1] && x[i - 1] <= x[i - 2];
}

function turnDown(x: number[], i: number): boolean {
  return i >= 2 && isNum(x[i - 2]) && x[i] < x[i - 1] && x[i - 1] >= x[i - 2];
}

export function buildEventSources(
  s: Series,
  st: StructureSeries,
  dv: DivergenceSeries,
  cciLevel: number,
): EventSource[] {
  const n = s.n;
  const ema35 = blank(n);
  const stFlip = blank(n);
  const dmiX = blank(n);
  const rsiE = blank(n);
  const stochE = blank(n);
  const cciE = blank(n);
  const macdE = blank(n);
  const trixE = blank(n);
  const tsiE = blank(n);
  const obvE = blank(n);
  const volSpike = blank(n);

  for (let i = 2; i < n; i++) {
    // ── Trend ──
    if (crossOver(s.emaFast, s.emaSlow, i)) put(ema35, i, 'bull', 1);
    if (crossUnder(s.emaFast, s.emaSlow, i)) put(ema35, i, 'bear', 1);
    if (s.stDir[i] === 1 && s.stDir[i - 1] === -1) put(stFlip, i, 'bull', 1);
    if (s.stDir[i] === -1 && s.stDir[i - 1] === 1) put(stFlip, i, 'bear', 1);
    if (isNum(s.adx[i]) && s.adx[i] >= 15) {
      if (crossOver(s.diPlus, s.diMinus, i)) put(dmiX, i, 'bull', 0.8);
      if (crossUnder(s.diPlus, s.diMinus, i)) put(dmiX, i, 'bear', 0.8);
    }

    // ── RSI ──
    if (crossOver(s.rsi, 30, i)) put(rsiE, i, 'bull', 1);
    if (crossOver(s.rsi, 50, i)) put(rsiE, i, 'bull', 0.5);
    if (s.rsi[i] < 40 && accelUp(s.rsi, i) && turnUp(s.rsi, i)) put(rsiE, i, 'bull', 0.5);
    if (crossUnder(s.rsi, 70, i)) put(rsiE, i, 'bear', 1);
    if (crossUnder(s.rsi, 50, i)) put(rsiE, i, 'bear', 0.5);
    if (s.rsi[i] > 60 && accelDown(s.rsi, i) && turnDown(s.rsi, i)) put(rsiE, i, 'bear', 0.5);

    // ── Stochastic RSI ──
    if (crossOver(s.stochK, s.stochD, i)) {
      put(stochE, i, 'bull', s.stochK[i - 1] < 20 ? 1 : s.stochK[i - 1] < 50 ? 0.5 : 0.25);
    }
    if (crossUnder(s.stochK, s.stochD, i)) {
      put(stochE, i, 'bear', s.stochK[i - 1] > 80 ? 1 : s.stochK[i - 1] > 50 ? 0.5 : 0.25);
    }

    // ── CCI (±level) ──
    if (crossOver(s.cci, -cciLevel, i)) put(cciE, i, 'bull', 1);
    if (crossOver(s.cci, 0, i)) put(cciE, i, 'bull', 0.5);
    if (crossOver(s.cci, s.cciMa, i) && s.cci[i] < 0) put(cciE, i, 'bull', 0.4);
    if (crossUnder(s.cci, cciLevel, i)) put(cciE, i, 'bear', 1);
    if (crossUnder(s.cci, 0, i)) put(cciE, i, 'bear', 0.5);
    if (crossUnder(s.cci, s.cciMa, i) && s.cci[i] > 0) put(cciE, i, 'bear', 0.4);

    // ── MACD: kəsişmə + erkən histoqram sürətlənməsi ──
    if (crossOver(s.macdHist, 0, i)) put(macdE, i, 'bull', 1);
    if (crossUnder(s.macdHist, 0, i)) put(macdE, i, 'bear', 1);
    if (s.macdHist[i] < 0 && turnUp(s.macdHist, i)) put(macdE, i, 'bull', 0.5);
    if (s.macdHist[i] < 0 && accelUp(s.macdHist, i) && s.macdHist[i - 1] > s.macdHist[i - 2]) put(macdE, i, 'bull', 0.6);
    if (s.macdHist[i] > 0 && turnDown(s.macdHist, i)) put(macdE, i, 'bear', 0.5);
    if (s.macdHist[i] > 0 && accelDown(s.macdHist, i) && s.macdHist[i - 1] < s.macdHist[i - 2]) put(macdE, i, 'bear', 0.6);
    if (crossOver(s.macd, 0, i)) put(macdE, i, 'bull', 0.6);
    if (crossUnder(s.macd, 0, i)) put(macdE, i, 'bear', 0.6);

    // ── TRIX ──
    if (crossOver(s.trix, 0, i)) put(trixE, i, 'bull', 1);
    if (crossOver(s.trix, s.trixSignal, i)) put(trixE, i, 'bull', 0.8);
    if (s.trix[i] < 0 && turnUp(s.trix, i)) put(trixE, i, 'bull', 0.5);
    if (crossUnder(s.trix, 0, i)) put(trixE, i, 'bear', 1);
    if (crossUnder(s.trix, s.trixSignal, i)) put(trixE, i, 'bear', 0.8);
    if (s.trix[i] > 0 && turnDown(s.trix, i)) put(trixE, i, 'bear', 0.5);

    // ── TSI ──
    if (crossOver(s.tsi, 0, i)) put(tsiE, i, 'bull', 1);
    if (crossOver(s.tsi, s.tsiSignal, i)) put(tsiE, i, 'bull', 0.8);
    if (s.tsi[i] < 0 && turnUp(s.tsi, i)) put(tsiE, i, 'bull', 0.5);
    if (crossUnder(s.tsi, 0, i)) put(tsiE, i, 'bear', 1);
    if (crossUnder(s.tsi, s.tsiSignal, i)) put(tsiE, i, 'bear', 0.8);
    if (s.tsi[i] > 0 && turnDown(s.tsi, i)) put(tsiE, i, 'bear', 0.5);

    // ── Həcm ──
    if (s.hasVolume) {
      if (crossOver(s.obv, s.obvEma, i)) put(obvE, i, 'bull', 0.6);
      if (crossUnder(s.obv, s.obvEma, i)) put(obvE, i, 'bear', 0.6);
      const a = s.atr[i];
      const body = Math.abs(s.close[i] - s.open[i]);
      if (isNum(s.rvol[i]) && s.rvol[i] >= 1.8 && isNum(a) && body >= 0.3 * a) {
        put(volSpike, i, s.close[i] > s.open[i] ? 'bull' : 'bear', 0.8);
      }
    }
  }

  const src = (
    id: string, label: string, group: EventSource['group'], family: string,
    trigger: boolean, series: EventSeries,
  ): EventSource => ({ id, label, group, family, trigger, series });

  const list: EventSource[] = [
    src('ema35', 'EMA 3/5', 'trend', 'trend', true, ema35),
    src('st', 'Supertrend', 'trend', 'trend', true, stFlip),
    src('dmi', 'ADX/DMI', 'trend', 'trend', true, dmiX),
    src('rsi', 'RSI', 'momentum', 'osc', true, rsiE),
    src('stoch', 'Stoch RSI', 'momentum', 'osc', true, stochE),
    src('cci', 'CCI', 'momentum', 'osc', true, cciE),
    src('macd', 'MACD', 'momentum', 'mom', true, macdE),
    src('trix', 'TRIX', 'momentum', 'mom', true, trixE),
    src('tsi', 'TSI', 'momentum', 'mom', true, tsiE),
    src('divReg', 'Divergence (regular)', 'momentum', 'div', true, dv.regular),
    src('divHid', 'Divergence (hidden)', 'momentum', 'div', true, dv.hidden),
    src('engulf', 'Engulfing', 'priceAction', 'pa', true, st.engulfing),
    src('pin', 'Pin Bar', 'priceAction', 'pa', true, st.pinBar),
    src('star', 'Morning/Evening Star', 'priceAction', 'pa', true, st.star),
    src('soldiers', '3 Soldiers/Crows', 'priceAction', 'pa', true, st.soldiers),
    src('rejection', 'Rejection', 'priceAction', 'pa', true, st.rejection),
    src('breakout', 'Breakout', 'structure', 'struct', true, st.breakout),
    src('bos', 'Break of Structure', 'structure', 'struct', true, st.bos),
    src('falseBreak', 'False Breakout', 'structure', 'struct', true, st.falseBreakout),
  ];
  if (s.hasVolume) {
    list.push(src('obv', 'OBV', 'volume', 'vol', false, obvE));
    list.push(src('volSpike', 'Volume spike', 'volume', 'vol', false, volSpike));
  }
  return list;
}
