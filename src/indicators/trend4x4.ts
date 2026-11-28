/**
 * 4x4 Trend — "Trendci Hoca 4x4 Trend" indikatorunun funksional alternativi.
 *
 * Orijinal skriptin mənbəyi qapalıdır (protected), ona görə bu modul onun
 * açıq təsvir olunan davranışını öz formulumuzla təkrarlayır:
 *  - qısa müddətli (fast, sarı) və uzun müddətli (slow, mavi) iki trend xətti;
 *  - hər iki xətt eyni istiqamətdə birləşəndə güclü BUY / SELL siqnalı;
 *  - 4 timeframe üzrə trend vəziyyəti (multi-timeframe cədvəli).
 *
 * Xətlərin özü ATR əsaslı trailing stop-dur (Supertrend məntiqi). Hesablama
 * YALNIZ bağlanmış şamlar üzərində aparılır — siqnallar repaint etmir.
 *
 * Bu fayl təmiz funksiyalardan ibarətdir: şəbəkə, keş və ya Express yoxdur.
 */

export interface TrendBar {
  openTime: number;
  high: number;
  low: number;
  close: number;
}

export type TrendDir = 1 | -1;

export interface TrendLineParams {
  period: number;
  multiplier: number;
}

export interface TrendLinePoint {
  /** Şamın açılış vaxtı (ms) — chart bu vaxta bağlayır */
  time: number;
  value: number;
  trend: TrendDir;
}

export interface TrendSignal {
  time: number;
  type: "BUY" | "SELL";
  /** Marker-in yerləşdiyi qiymət: BUY üçün şamın low-u, SELL üçün high-ı */
  price: number;
}

/** 1 = hər iki xətt bullish, -1 = hər ikisi bearish, 0 = ziddiyyət (neytral) */
export type TrendState = 1 | -1 | 0;

export interface Trend4x4Result {
  fast: TrendLinePoint[];
  slow: TrendLinePoint[];
  signals: TrendSignal[];
  current: {
    fast: TrendDir;
    slow: TrendDir;
    state: TrendState;
    lastSignal: TrendSignal | null;
  } | null;
}

export const TREND4X4_PARAMS = {
  /** Qısa trend xətti — tez reaksiya, short-term trade üçün */
  fast: { period: 10, multiplier: 2 } satisfies TrendLineParams,
  /** Uzun trend xətti — əsas istiqamət, long-term trade üçün */
  slow: { period: 21, multiplier: 4 } satisfies TrendLineParams,
} as const;

/** Wilder ATR. İlk `period` bar üçün null qaytarır (isinmə). */
export function atrWilder(bars: TrendBar[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(bars.length).fill(null);
  if (period < 1 || bars.length <= period) return out;

  let sum = 0;
  let atr = 0;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    const prevClose = bars[i - 1].close;
    const tr = Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
    if (i <= period) {
      sum += tr;
      if (i === period) {
        atr = sum / period;
        out[i] = atr;
      }
    } else {
      atr = (atr * (period - 1) + tr) / period;
      out[i] = atr;
    }
  }
  return out;
}

/**
 * ATR trailing trend xətti. Bullish trenddə xətt şamların altında (dəstək),
 * bearish trenddə üstündə (müqavimət) gedir.
 */
export function trendLine(bars: TrendBar[], params: TrendLineParams): (TrendLinePoint | null)[] {
  const atr = atrWilder(bars, params.period);
  const out: (TrendLinePoint | null)[] = new Array(bars.length).fill(null);

  let upper = NaN;
  let lower = NaN;
  let trend: TrendDir = 1;
  let started = false;

  for (let i = 0; i < bars.length; i++) {
    const a = atr[i];
    if (a == null) continue;
    const b = bars[i];
    const hl2 = (b.high + b.low) / 2;
    const basicUpper = hl2 + params.multiplier * a;
    const basicLower = hl2 - params.multiplier * a;

    if (!started) {
      upper = basicUpper;
      lower = basicLower;
      trend = b.close >= hl2 ? 1 : -1;
      started = true;
    } else {
      const prevClose = bars[i - 1].close;
      const prevUpper = upper;
      const prevLower = lower;
      upper = basicUpper < prevUpper || prevClose > prevUpper ? basicUpper : prevUpper;
      lower = basicLower > prevLower || prevClose < prevLower ? basicLower : prevLower;

      if (trend === -1 && b.close > prevUpper) trend = 1;
      else if (trend === 1 && b.close < prevLower) trend = -1;
    }

    out[i] = { time: b.openTime, value: trend === 1 ? lower : upper, trend };
  }
  return out;
}

export function combineState(fast: TrendDir, slow: TrendDir): TrendState {
  return fast === slow ? fast : 0;
}

/**
 * Tam hesablama. `bars` yalnız BAĞLANMIŞ şamlar olmalıdır (çağıran filtr edir),
 * və vaxta görə artan sıralanmalıdır.
 *
 * Siqnal qaydası: iki xətt eyni istiqamətə birləşdiyi ilk bar — BUY (hər ikisi
 * bullish) və ya SELL (hər ikisi bearish). Eyni tipli siqnal ardıcıl təkrar
 * olunmur; aradakı neytral fazalar siqnal yaratmır.
 */
export function computeTrend4x4(
  bars: TrendBar[],
  params: { fast: TrendLineParams; slow: TrendLineParams } = TREND4X4_PARAMS,
): Trend4x4Result {
  const fastRaw = trendLine(bars, params.fast);
  const slowRaw = trendLine(bars, params.slow);

  const fast: TrendLinePoint[] = [];
  const slow: TrendLinePoint[] = [];
  const signals: TrendSignal[] = [];
  let lastType: TrendSignal["type"] | null = null;
  let current: Trend4x4Result["current"] = null;

  for (let i = 0; i < bars.length; i++) {
    const f = fastRaw[i];
    const s = slowRaw[i];
    if (f) fast.push(f);
    if (s) slow.push(s);
    if (!f || !s) continue;

    const state = combineState(f.trend, s.trend);
    if (state === 1 && lastType !== "BUY") {
      lastType = "BUY";
      signals.push({ time: bars[i].openTime, type: "BUY", price: bars[i].low });
    } else if (state === -1 && lastType !== "SELL") {
      lastType = "SELL";
      signals.push({ time: bars[i].openTime, type: "SELL", price: bars[i].high });
    }
    current = {
      fast: f.trend,
      slow: s.trend,
      state,
      lastSignal: signals[signals.length - 1] ?? null,
    };
  }

  // İlk siqnal xətlərin "isinməsi" ilə yaranır, real dönüş deyil — atılır.
  // Yəni yalnız birinci tam birləşmədən SONRAKI dönüşlər siqnaldır.
  if (signals.length > 0 && current) {
    signals.shift();
    current.lastSignal = signals[signals.length - 1] ?? null;
  }

  return { fast, slow, signals, current };
}

/** Chart-ın dəstəklədiyi timeframe-lər, kiçikdən böyüyə */
export const TREND_TIMEFRAME_LADDER = ["1m", "5m", "15m", "1h", "4h", "1d", "1w"] as const;
export type TrendTimeframe = (typeof TREND_TIMEFRAME_LADDER)[number];

/**
 * "4x4"-ün multi-timeframe hissəsi: cari timeframe + ondan böyük 3 timeframe.
 * Nərdivanın sonunda (1d, 1w) pəncərə geri sürüşür ki, həmişə 4 TF olsun.
 */
export function mtfWindow(interval: TrendTimeframe): TrendTimeframe[] {
  const idx = TREND_TIMEFRAME_LADDER.indexOf(interval);
  const start = Math.max(0, Math.min(idx, TREND_TIMEFRAME_LADDER.length - 4));
  return TREND_TIMEFRAME_LADDER.slice(start, start + 4);
}
