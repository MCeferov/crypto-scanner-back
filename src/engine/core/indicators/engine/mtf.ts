/**
 * Multi-Timeframe Analysis.
 *
 * LOOKAHEAD QAYDASI (Pine-dakı lookahead_off + [1] ekvivalenti):
 * cari TF-in i şamı bağlananda (closeTime_i) yalnız closeTime ≤ closeTime_i
 * olan HTF şamları məlumdur. Formalaşan HTF şamı heç vaxt "təsdiqlənmiş"
 * kimi istifadə olunmur. Bu uyğunlaşdırma həm canlı, həm də backtest-də
 * eynidir — tarixi nəticə canlıdan yaxşı görünmür.
 *
 * 3m Binance-dən ayrıca yüklənmir: 1m şamlarından yığılır (əlavə sorğu yoxdur).
 */

import type { Kline } from '../../services/binanceApi';
import { ema, isNum } from '../library/math';
import { computeSeries, type Series } from './series';

export const MTF_ORDER = ['1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d'] as const;
export type EngineTf = (typeof MTF_ORDER)[number];

export const TF_MS: Record<EngineTf, number> = {
  '1m': 60_000,
  '3m': 180_000,
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
};

export const TF_LABEL: Record<EngineTf, string> = {
  '1m': '1m', '3m': '3m', '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1H', '4h': '4H', '1d': '1D',
};

export function isEngineTf(tf: string): tf is EngineTf {
  return (MTF_ORDER as readonly string[]).includes(tf);
}

/** 1m şamlarından N-dəqiqəlik şamlar yığır (yalnız tam qruplar + sonuncu natamam) */
export function resampleKlines(src: Kline[], targetMs: number): Kline[] {
  const out: Kline[] = [];
  let cur: Kline | null = null;
  let bucket = -1;
  for (const k of src) {
    const b = Math.floor(k.openTime / targetMs);
    if (b !== bucket || !cur) {
      if (cur) out.push(cur);
      bucket = b;
      cur = {
        openTime: b * targetMs,
        open: k.open,
        high: k.high,
        low: k.low,
        close: k.close,
        volume: k.volume,
        takerBuyVolume: k.takerBuyVolume,
        closeTime: b * targetMs + targetMs - 1,
      };
    } else {
      cur.high = Math.max(cur.high, k.high);
      cur.low = Math.min(cur.low, k.low);
      cur.close = k.close;
      cur.volume += k.volume;
      if (k.takerBuyVolume !== undefined) cur.takerBuyVolume = (cur.takerBuyVolume ?? 0) + k.takerBuyVolume;
    }
  }
  if (cur) out.push(cur);
  // İlk qrup natamam ola bilər (məs. 1m seriyası :01-də başlayır) — at
  if (out.length > 1 && src.length > 0 && src[0].openTime > out[0].openTime) out.shift();
  return out;
}

/** Bağlanmış şamlar: closeTime < now. Yahoo-da closeTime yoxdursa openTime + interval */
export function closedOnly(klines: Kline[], now: number, tfMs?: number): Kline[] {
  let end = klines.length;
  while (end > 0) {
    const k = klines[end - 1];
    const ct = k.closeTime && k.closeTime > k.openTime ? k.closeTime : k.openTime + (tfMs ?? 0) - 1;
    if (ct < now) break;
    end--;
  }
  return end === klines.length ? klines : klines.slice(0, end);
}

export type HtfDir = 1 | -1 | 0;

/** HTF trend istiqaməti: Supertrend + EMA20/50 + ADX, hər HTF şamı üçün */
export function htfTrendSeries(s: Series): HtfDir[] {
  const e50 = s.ema50.length ? s.ema50 : ema(s.close, 50);
  const out: HtfDir[] = new Array(s.n).fill(0);
  for (let i = 0; i < s.n; i++) {
    let v = 0;
    if (s.stDir[i] === 1) v += 1; else if (s.stDir[i] === -1) v -= 1;
    if (isNum(s.ema20[i]) && isNum(e50[i])) v += s.ema20[i] > e50[i] ? 1 : -1;
    if (isNum(s.diPlus[i]) && isNum(s.diMinus[i]) && isNum(s.adx[i]) && s.adx[i] >= 18) {
      v += s.diPlus[i] > s.diMinus[i] ? 1 : -1;
    }
    out[i] = v >= 2 ? 1 : v <= -2 ? -1 : 0;
  }
  return out;
}

export interface HtfAligned {
  tf: EngineTf;
  /** Cari TF-in hər şamı üçün o anda məlum olan HTF istiqaməti */
  dirAt: HtfDir[];
}

/** HTF istiqamətini cari TF-in şamlarına lookahead-siz uyğunlaşdırır */
export function alignHtf(baseCloseTimes: number[], htfKlines: Kline[], tf: EngineTf): HtfAligned {
  const s = computeSeries(htfKlines);
  const dirs = htfTrendSeries(s);
  const out: HtfDir[] = new Array(baseCloseTimes.length).fill(0);
  let k = -1;
  for (let i = 0; i < baseCloseTimes.length; i++) {
    const t = baseCloseTimes[i];
    while (k + 1 < htfKlines.length && htfCloseTime(htfKlines[k + 1], tf) <= t) k++;
    out[i] = k >= 0 ? dirs[k] : 0;
  }
  return { tf, dirAt: out };
}

function htfCloseTime(k: Kline, tf: EngineTf): number {
  return k.closeTime && k.closeTime > k.openTime ? k.closeTime : k.openTime + TF_MS[tf] - 1;
}

/** Cari TF üçün istifadə ediləcək yuxarı TF-lər (ən yaxın 2) */
export function higherTfs(tf: EngineTf, available: string[]): EngineTf[] {
  const idx = MTF_ORDER.indexOf(tf);
  return MTF_ORDER.slice(idx + 1).filter(t => available.includes(t)).slice(0, 2);
}

export interface MtfRow {
  tf: EngineTf;
  dir: HtfDir;
  /** Son istifadə olunan şam bağlanıbmı (false = məlumat yoxdur) */
  available: boolean;
  closedBars: number;
  rsi: number | null;
  adx: number | null;
}

/** Dashboard üçün 1m…1D cədvəli — yalnız bağlanmış şamlar */
export function computeMtfTable(klineMap: Record<string, Kline[]>, now: number): MtfRow[] {
  const map: Record<string, Kline[]> = { ...klineMap };
  if (!map['3m'] && (map['1m']?.length ?? 0) >= 60) map['3m'] = resampleKlines(map['1m'], TF_MS['3m']);

  return MTF_ORDER.map(tf => {
    const raw = map[tf] ?? [];
    const closed = closedOnly(raw, now, TF_MS[tf]);
    if (closed.length < 60) {
      return { tf, dir: 0 as HtfDir, available: false, closedBars: closed.length, rsi: null, adx: null };
    }
    const s = computeSeries(closed);
    const dirs = htfTrendSeries(s);
    const last = s.n - 1;
    return {
      tf,
      dir: dirs[last],
      available: true,
      closedBars: closed.length,
      rsi: isNum(s.rsi[last]) ? s.rsi[last] : null,
      adx: isNum(s.adx[last]) ? s.adx[last] : null,
    };
  });
}
