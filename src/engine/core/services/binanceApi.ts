/**
 * AVTOMATİK YARADILIB (scripts/sync-engine.mjs) — əl ilə dəyişməyin.
 * Frontend-in src/services/binanceApi.ts faylındakı Kline tipinin eynisi;
 * ortaq mühərrik nüvəsi yalnız bu tipi idxal edir.
 */
export interface Kline {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Binance taker buy base volume — real alıcı həcmi */
  takerBuyVolume?: number;
  closeTime: number;
}
