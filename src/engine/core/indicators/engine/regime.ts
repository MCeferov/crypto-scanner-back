/**
 * Market Regime Detection — ADX, ATR (nisbi), EMA meyli, Keltner mövqeyi,
 * həcm və RSI ekstremumlarından hər şam üçün:
 *   - 8 regime bayrağı (eyni anda bir neçəsi ola bilər)
 *   - Strategy Selector üçün bir əsas vəziyyət (MarketState)
 *
 * Bütün hesablamalar i və əvvəlki şamlardan aparılır.
 */

import { isNum } from '../library/math';
import type { Series } from './series';
import type { DivergenceSeries } from './divergence';
import type { StructureSeries } from './structure';
import type { MarketState, RegimeFlag } from './types';

export interface RegimeBar {
  state: MarketState;
  flags: RegimeFlag[];
  trendDir: 1 | -1 | 0;
  /** EMA20-nin ATR-ə normallaşdırılmış meyli (5 şam) */
  slope: number;
  adx: number;
  atrRatio: number;
}

export function computeRegime(s: Series, st: StructureSeries, dv: DivergenceSeries): RegimeBar[] {
  const out: RegimeBar[] = new Array(s.n);
  for (let i = 0; i < s.n; i++) {
    const adx = isNum(s.adx[i]) ? s.adx[i] : 0;
    const a = s.atr[i];
    const slope = i >= 5 && isNum(s.ema20[i]) && isNum(s.ema20[i - 5]) && isNum(a) && a > 0
      ? (s.ema20[i] - s.ema20[i - 5]) / (5 * a)
      : 0;
    const ratio = isNum(s.atrRatio[i]) ? s.atrRatio[i] : 1;
    const diUp = (s.diPlus[i] ?? 0) > (s.diMinus[i] ?? 0);
    const adxRising = i >= 3 && isNum(s.adx[i - 3]) && adx > s.adx[i - 3] + 1;
    const adxFalling = i >= 3 && isNum(s.adx[i - 3]) && adx < s.adx[i - 3] - 1;
    const rv = isNum(s.rvol[i]) ? s.rvol[i] : 1;
    const outsideKc = isNum(s.kcUpper[i]) && (s.close[i] > s.kcUpper[i] || s.close[i] < s.kcLower[i]);
    const rsiV = isNum(s.rsi[i]) ? s.rsi[i] : 50;

    let trendDir: 1 | -1 | 0 = 0;
    if (adx >= 18) trendDir = diUp && slope > 0.03 ? 1 : !diUp && slope < -0.03 ? -1 : 0;

    const flags: RegimeFlag[] = [];
    if (adx >= 22 && trendDir !== 0) flags.push('TRENDING');
    if (adx < 18) flags.push('RANGING');
    if (ratio >= 1.5) flags.push('VOLATILE');
    if (ratio <= 0.75) flags.push('LOW_VOLATILITY');
    if (adxRising && ratio >= 1.05) flags.push('MOMENTUM_EXPANSION');
    if (adx >= 30 && adxFalling && (rsiV >= 70 || rsiV <= 30)) flags.push('MOMENTUM_EXHAUSTION');

    // Son 5 şamda divergence və ya RSI ekstremumu + əks şam modeli
    let recentDiv = false;
    for (let k = Math.max(0, i - 5); k <= i; k++) {
      if (dv.regular.bull[k] > 0 || dv.regular.bear[k] > 0) { recentDiv = true; break; }
    }
    const paReversal = (rsiV <= 30 && (st.engulfing.bull[i] > 0 || st.pinBar.bull[i] > 0))
      || (rsiV >= 70 && (st.engulfing.bear[i] > 0 || st.pinBar.bear[i] > 0));
    if (recentDiv || paReversal || flags.includes('MOMENTUM_EXHAUSTION')) flags.push('REVERSAL_POTENTIAL');

    const squeeze = ratio <= 0.85;
    if ((squeeze && adxRising) || (outsideKc && rv >= 1.3 && adxRising)) flags.push('BREAKOUT_POTENTIAL');

    const breakoutNow = (st.breakout.bull[i] > 0 || st.breakout.bear[i] > 0) && (rv >= 1.2 || !s.hasVolume);

    // Strategy Selector üçün əsas vəziyyət (prioritet sırası ilə)
    let state: MarketState;
    if (breakoutNow || (outsideKc && rv >= 1.5 && adxRising)) state = 'BREAKOUT';
    else if (flags.includes('REVERSAL_POTENTIAL')) state = 'POTENTIAL_REVERSAL';
    else if (ratio >= 1.8) state = 'HIGH_VOLATILITY';
    else if (adx >= 25 && trendDir === 1) state = 'STRONG_UPTREND';
    else if (adx >= 25 && trendDir === -1) state = 'STRONG_DOWNTREND';
    else if (adx >= 18 && trendDir !== 0) state = 'WEAK_TREND';
    else if (ratio <= 0.7) state = 'LOW_VOLATILITY';
    else state = 'SIDEWAYS';

    out[i] = { state, flags, trendDir, slope, adx, atrRatio: ratio };
  }
  return out;
}
