/**
 * Market Structure + Price Action modulu.
 *
 * REPAINT QAYDASI: j-ci şamdakı pivot yalnız j + pivotRight şamı bağlandıqdan
 * sonra "mövcud" sayılır. Bütün səviyyələr (swing, dəstək/müqavimət) bu
 * təsdiq anından etibarən istifadə olunur — pivot heç vaxt keçmişə geri
 * çəkilib siqnal yaratmır. Bunun qiyməti pivotRight şamlıq gecikmədir və bu,
 * şüurlu seçimdir.
 */

import { isNum, NA } from '../library/math';
import type { Series } from './series';
import type { EventSeries } from './types';

export interface Pivot {
  index: number;       // pivot şamı
  confirmedAt: number; // pivotun istifadə oluna bildiyi ilk şam
  price: number;
}

export type StructureLabel = 'HH/HL' | 'LH/LL' | 'Qarışıq' | '—';

export interface StructureSeries {
  pivotHighs: Pivot[];
  pivotLows: Pivot[];
  /** i şamında məlum olan son / əvvəlki swing səviyyələri */
  lastSwingHigh: number[];
  lastSwingLow: number[];
  prevSwingHigh: number[];
  prevSwingLow: number[];
  /** i şamının bağlanışına nəzərən ən yaxın müqavimət / dəstək (təsdiqli pivotlardan) */
  resistance: number[];
  support: number[];
  /** i şamında məlum olan müqavimət/dəstək səviyyələri (son 15) */
  levelsAt: (i: number) => { highs: number[]; lows: number[] };
  structure: StructureLabel[];

  engulfing: EventSeries;
  pinBar: EventSeries;
  star: EventSeries;
  soldiers: EventSeries;
  rejection: EventSeries;
  breakout: EventSeries;
  falseBreakout: EventSeries;
  bos: EventSeries;
  /** Qırılma hadisəsinin həcmlə zəif olduğunu göstərir (keyfiyyət filtri üçün) */
  weakBreakout: EventSeries;
}

function emptyEvents(n: number): EventSeries {
  return { bull: new Array<number>(n).fill(0), bear: new Array<number>(n).fill(0) };
}

const MAX_LEVELS = 15;

export function computeStructure(s: Series, left: number, right: number): StructureSeries {
  const { n, open, high, low, close, atr, rvol, hasVolume } = s;

  const pivotHighs: Pivot[] = [];
  const pivotLows: Pivot[] = [];
  const lastSwingHigh = new Array<number>(n).fill(NA);
  const lastSwingLow = new Array<number>(n).fill(NA);
  const prevSwingHigh = new Array<number>(n).fill(NA);
  const prevSwingLow = new Array<number>(n).fill(NA);
  const resistance = new Array<number>(n).fill(NA);
  const support = new Array<number>(n).fill(NA);
  const structure = new Array<StructureLabel>(n).fill('—');
  // Hər şam üçün o anda məlum olan pivot sayı — levelsAt() bunu istifadə edir
  const phCountAt = new Array<number>(n).fill(0);
  const plCountAt = new Array<number>(n).fill(0);

  for (let i = 0; i < n; i++) {
    const j = i - right;
    if (j - left >= 0) {
      let isHigh = true;
      let isLow = true;
      for (let k = 1; k <= left; k++) {
        if (!(high[j] > high[j - k])) isHigh = false;
        if (!(low[j] < low[j - k])) isLow = false;
      }
      for (let k = 1; k <= right; k++) {
        if (!(high[j] >= high[j + k])) isHigh = false;
        if (!(low[j] <= low[j + k])) isLow = false;
      }
      if (isHigh) pivotHighs.push({ index: j, confirmedAt: i, price: high[j] });
      if (isLow) pivotLows.push({ index: j, confirmedAt: i, price: low[j] });
    }
    phCountAt[i] = pivotHighs.length;
    plCountAt[i] = pivotLows.length;

    const ph = pivotHighs.length;
    const pl = pivotLows.length;
    if (ph > 0) lastSwingHigh[i] = pivotHighs[ph - 1].price;
    if (ph > 1) prevSwingHigh[i] = pivotHighs[ph - 2].price;
    if (pl > 0) lastSwingLow[i] = pivotLows[pl - 1].price;
    if (pl > 1) prevSwingLow[i] = pivotLows[pl - 2].price;

    let res = Infinity;
    for (let k = Math.max(0, ph - MAX_LEVELS); k < ph; k++) {
      const v = pivotHighs[k].price;
      if (v > close[i] && v < res) res = v;
    }
    let sup = -Infinity;
    for (let k = Math.max(0, pl - MAX_LEVELS); k < pl; k++) {
      const v = pivotLows[k].price;
      if (v < close[i] && v > sup) sup = v;
    }
    resistance[i] = res === Infinity ? NA : res;
    support[i] = sup === -Infinity ? NA : sup;

    if (isNum(lastSwingHigh[i]) && isNum(prevSwingHigh[i]) && isNum(lastSwingLow[i]) && isNum(prevSwingLow[i])) {
      const hh = lastSwingHigh[i] > prevSwingHigh[i];
      const hl = lastSwingLow[i] > prevSwingLow[i];
      structure[i] = hh && hl ? 'HH/HL' : !hh && !hl ? 'LH/LL' : 'Qarışıq';
    }
  }

  const levelsAt = (i: number) => {
    const hiN = phCountAt[Math.max(0, Math.min(n - 1, i))];
    const loN = plCountAt[Math.max(0, Math.min(n - 1, i))];
    return {
      highs: pivotHighs.slice(Math.max(0, hiN - MAX_LEVELS), hiN).map(p => p.price),
      lows: pivotLows.slice(Math.max(0, loN - MAX_LEVELS), loN).map(p => p.price),
    };
  };

  // ── Şam modelləri ──
  const engulfing = emptyEvents(n);
  const pinBar = emptyEvents(n);
  const star = emptyEvents(n);
  const soldiers = emptyEvents(n);
  for (let i = 2; i < n; i++) {
    const a = atr[i];
    if (!isNum(a) || a <= 0) continue;
    const body = Math.abs(close[i] - open[i]);
    const range = high[i] - low[i];
    const pBody = Math.abs(close[i - 1] - open[i - 1]);
    const upperWick = high[i] - Math.max(open[i], close[i]);
    const lowerWick = Math.min(open[i], close[i]) - low[i];

    if (close[i] > open[i] && close[i - 1] < open[i - 1]
      && close[i] >= open[i - 1] && open[i] <= close[i - 1] && body > pBody && body >= 0.3 * a) {
      engulfing.bull[i] = 1;
    }
    if (close[i] < open[i] && close[i - 1] > open[i - 1]
      && close[i] <= open[i - 1] && open[i] >= close[i - 1] && body > pBody && body >= 0.3 * a) {
      engulfing.bear[i] = 1;
    }

    if (range >= 0.5 * a) {
      if (lowerWick >= 2 * body && lowerWick >= 0.6 * range && upperWick <= 0.25 * range) pinBar.bull[i] = 0.8;
      if (upperWick >= 2 * body && upperWick >= 0.6 * range && lowerWick <= 0.25 * range) pinBar.bear[i] = 0.8;
    }

    // Morning / Evening star (3 şam)
    const b2 = Math.abs(close[i - 2] - open[i - 2]);
    const b1 = pBody;
    const mid2 = (open[i - 2] + close[i - 2]) / 2;
    if (close[i - 2] < open[i - 2] && b2 >= 0.6 * a && b1 <= 0.35 * b2
      && close[i] > open[i] && close[i] > mid2) star.bull[i] = 0.9;
    if (close[i - 2] > open[i - 2] && b2 >= 0.6 * a && b1 <= 0.35 * b2
      && close[i] < open[i] && close[i] < mid2) star.bear[i] = 0.9;

    // Three white soldiers / three black crows
    let up3 = true;
    let dn3 = true;
    for (let k = 0; k < 3; k++) {
      const x = i - k;
      const bd = Math.abs(close[x] - open[x]);
      if (!(close[x] > open[x] && bd >= 0.4 * a && (k === 2 || close[x] > close[x - 1]))) up3 = false;
      if (!(close[x] < open[x] && bd >= 0.4 * a && (k === 2 || close[x] < close[x - 1]))) dn3 = false;
    }
    if (up3) soldiers.bull[i] = 0.6;
    if (dn3) soldiers.bear[i] = 0.6;
  }

  // ── Səviyyə hadisələri: rejection, breakout, false breakout, BOS ──
  const rejection = emptyEvents(n);
  const breakout = emptyEvents(n);
  const falseBreakout = emptyEvents(n);
  const bos = emptyEvents(n);
  const weakBreakout = emptyEvents(n);

  let upBreakLevel = NA;
  let upBreakBar = -1;
  let dnBreakLevel = NA;
  let dnBreakBar = -1;
  const FB_BARS = 3;

  for (let i = 1; i < n; i++) {
    const a = atr[i];
    if (!isNum(a) || a <= 0) continue;
    // Səviyyələr ƏVVƏLKİ şamın bağlanışında məlum olanlardır
    const R = resistance[i - 1];
    const S = support[i - 1];
    const volOk = !hasVolume || (isNum(rvol[i]) && rvol[i] >= 1.3);
    const volStrength = !hasVolume ? 0.8 : volOk ? 1 : 0.55;

    if (isNum(R)) {
      if (close[i] > R + 0.1 * a && close[i - 1] <= R) {
        breakout.bull[i] = volStrength;
        if (hasVolume && !volOk) weakBreakout.bull[i] = 1;
        upBreakLevel = R;
        upBreakBar = i;
      } else if (high[i] > R && close[i] < R && high[i] - Math.max(open[i], close[i]) >= 0.3 * a) {
        rejection.bear[i] = 0.9;
      }
    }
    if (isNum(S)) {
      if (close[i] < S - 0.1 * a && close[i - 1] >= S) {
        breakout.bear[i] = volStrength;
        if (hasVolume && !volOk) weakBreakout.bear[i] = 1;
        dnBreakLevel = S;
        dnBreakBar = i;
      } else if (low[i] < S && close[i] > S && Math.min(open[i], close[i]) - low[i] >= 0.3 * a) {
        rejection.bull[i] = 0.9;
      }
    }

    // False breakout: qırılmadan sonra FB_BARS içində bağlanış yenidən səviyyənin o tayına
    if (upBreakBar >= 0 && i > upBreakBar && i - upBreakBar <= FB_BARS && close[i] < upBreakLevel) {
      falseBreakout.bear[i] = 1;
      upBreakBar = -1;
    }
    if (dnBreakBar >= 0 && i > dnBreakBar && i - dnBreakBar <= FB_BARS && close[i] > dnBreakLevel) {
      falseBreakout.bull[i] = 1;
      dnBreakBar = -1;
    }

    const lsh = lastSwingHigh[i - 1];
    const lsl = lastSwingLow[i - 1];
    if (isNum(lsh) && close[i] > lsh && close[i - 1] <= lsh) bos.bull[i] = 0.8;
    if (isNum(lsl) && close[i] < lsl && close[i - 1] >= lsl) bos.bear[i] = 0.8;
  }

  return {
    pivotHighs, pivotLows,
    lastSwingHigh, lastSwingLow, prevSwingHigh, prevSwingLow,
    resistance, support, levelsAt, structure,
    engulfing, pinBar, star, soldiers,
    rejection, breakout, falseBreakout, bos, weakBreakout,
  };
}
