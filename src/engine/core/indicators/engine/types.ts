/**
 * Vahid Adaptiv Qərar Mühərriki — ortaq tiplər.
 *
 * Mühərrik saf funksiyadır: klines + parametrlər → nəticə. React, şəbəkə və
 * ya qlobal vəziyyət yoxdur, ona görə eyni kod həm canlı dashboard, həm
 * strategy tester (backtest), həm də cədvəl skanı üçün işləyir — "indikator
 * və tester eyni qaydalarla siqnal yaradır" tələbi bununla təmin olunur.
 */

export type Side = 'long' | 'short';

export type GroupKey =
  | 'trend' | 'momentum' | 'volume' | 'priceAction'
  | 'structure' | 'volatility' | 'mtf' | 'sr';

export const GROUP_KEYS: GroupKey[] = [
  'trend', 'momentum', 'volume', 'priceAction', 'structure', 'volatility', 'mtf', 'sr',
];

export const GROUP_LABELS: Record<GroupKey, string> = {
  trend: 'Trend',
  momentum: 'Momentum',
  volume: 'Həcm',
  priceAction: 'Price Action',
  structure: 'Bazar strukturu',
  volatility: 'Volatillik',
  mtf: 'Multi-TF',
  sr: 'Dəstək / Müqavimət',
};

export type StrategyKind = 'trend' | 'reversal' | 'breakout';
export const STRATEGY_LABELS: Record<StrategyKind | 'none', string> = {
  trend: 'Trend Following',
  reversal: 'Reversal',
  breakout: 'Breakout',
  none: 'Kənarda dur',
};

/** Strategy Selector-un 8 bazar vəziyyəti */
export type MarketState =
  | 'STRONG_UPTREND' | 'STRONG_DOWNTREND' | 'WEAK_TREND' | 'SIDEWAYS'
  | 'HIGH_VOLATILITY' | 'LOW_VOLATILITY' | 'BREAKOUT' | 'POTENTIAL_REVERSAL';

export const MARKET_STATE_LABELS: Record<MarketState, string> = {
  STRONG_UPTREND: 'Güclü yüksəliş',
  STRONG_DOWNTREND: 'Güclü eniş',
  WEAK_TREND: 'Zəif trend',
  SIDEWAYS: 'Yatay (range)',
  HIGH_VOLATILITY: 'Yüksək volatillik',
  LOW_VOLATILITY: 'Aşağı volatillik',
  BREAKOUT: 'Qırılma',
  POTENTIAL_REVERSAL: 'Potensial dönüş',
};

/** Market Regime modulunun 8 bayrağı (eyni anda bir neçəsi ola bilər) */
export type RegimeFlag =
  | 'TRENDING' | 'RANGING' | 'VOLATILE' | 'LOW_VOLATILITY'
  | 'MOMENTUM_EXPANSION' | 'MOMENTUM_EXHAUSTION' | 'REVERSAL_POTENTIAL' | 'BREAKOUT_POTENTIAL';

export const REGIME_FLAG_LABELS: Record<RegimeFlag, string> = {
  TRENDING: 'Trending',
  RANGING: 'Ranging',
  VOLATILE: 'Volatile',
  LOW_VOLATILITY: 'Low Volatility',
  MOMENTUM_EXPANSION: 'Momentum Expansion',
  MOMENTUM_EXHAUSTION: 'Momentum Exhaustion',
  REVERSAL_POTENTIAL: 'Reversal Potential',
  BREAKOUT_POTENTIAL: 'Breakout Potential',
};

export type SignalKind = 'EARLY_LONG' | 'CONFIRMED_LONG' | 'EARLY_SHORT' | 'CONFIRMED_SHORT';

export const SIGNAL_LABELS: Record<SignalKind, string> = {
  EARLY_LONG: 'EARLY LONG',
  CONFIRMED_LONG: 'CONFIRMED LONG',
  EARLY_SHORT: 'EARLY SHORT',
  CONFIRMED_SHORT: 'CONFIRMED SHORT',
};

/** Bal səviyyələri — qazanma ehtimalı DEYİL, texniki uyğunluq dərəcəsidir */
export type Grade = 'Weak' | 'Moderate' | 'Strong' | 'Very Strong' | 'Premium';

export function gradeOf(score: number): Grade | null {
  if (score >= 90) return 'Premium';
  if (score >= 80) return 'Very Strong';
  if (score >= 70) return 'Strong';
  if (score >= 60) return 'Moderate';
  if (score >= 50) return 'Weak';
  return null;
}

export type TradeStatus =
  | 'PENDING_ENTRY'
  | 'ENTRY_ACTIVE'
  | 'TP1_HIT'
  | 'TP2_HIT'
  | 'TP3_HIT'
  | 'STOP_LOSS_HIT'
  | 'BREAK_EVEN'
  | 'TRAILING_STOP_ACTIVE'
  | 'TRAILING_STOP_HIT'
  | 'CLOSED_REVERSE'
  | 'CANCELLED';

export const TRADE_STATUS_LABELS: Record<TradeStatus, string> = {
  PENDING_ENTRY: 'GİRİŞ GÖZLƏNİLİR',
  ENTRY_ACTIVE: 'ENTRY ACTIVE',
  TP1_HIT: 'TP1 HIT',
  TP2_HIT: 'TP2 HIT',
  TP3_HIT: 'TP3 HIT',
  STOP_LOSS_HIT: 'STOP LOSS HIT',
  BREAK_EVEN: 'BREAK EVEN',
  TRAILING_STOP_ACTIVE: 'TRAILING STOP ACTIVE',
  TRAILING_STOP_HIT: 'TRAILING STOP HIT',
  CLOSED_REVERSE: 'ƏKS SİQNALLA BAĞLANDI',
  CANCELLED: 'LƏĞV EDİLDİ',
};

/** Şam başına hadisə gücü (0 = hadisə yoxdur, 1 = tam güc) */
export interface EventSeries {
  bull: number[];
  bear: number[];
}

/** Hadisə mənbəyi — Signal Fusion bunları asinxron birləşdirir */
export interface EventSource {
  id: string;
  label: string;
  group: GroupKey;
  /**
   * Eyni məlumatı ölçən indikatorlar bir ailədədir (məs. RSI, Stoch RSI, CCI
   * = 'oscillator'). Ailə daxilində yalnız ən güclü hadisə sayılır — eyni
   * məlumat iki müstəqil təsdiq kimi iki dəfə sayılmır.
   */
  family: string;
  /** Bu hadisə "trigger" sayılırmı (CONFIRMED üçün təzə trigger lazımdır) */
  trigger: boolean;
  series: EventSeries;
}

export interface GroupScore {
  long: number;
  short: number;
  /** Bu qrup hesablamaya daxil edildimi (məs. forex-də həcm yoxdur) */
  active: boolean;
  weight: number;
}

export type GroupScores = Record<GroupKey, GroupScore>;
