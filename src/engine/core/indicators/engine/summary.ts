/**
 * Cədvəl (heatmap) üçün qısa Engine nəticəsi — mühərrik nəticəsindən sırf
 * xəritələmə, hesablama yoxdur. Ayrıca faylda saxlanır ki, backend eyni
 * funksiyanı (sync-engine.mjs ilə bayt-bayt nüsxə) istifadə etsin və
 * server/brauzer cədvəl dəyərləri eyni olsun.
 */
import type { EngineResult } from './engine';
import type { MarketState, SignalKind, StrategyKind, TradeStatus } from './types';

/** Cədvəl üçün qısa nəticə */
export interface EngineSummary {
  tf: string;
  signal: SignalKind | null;
  signalBarsAgo: number;
  signalScore: number;
  longScore: number;
  shortScore: number;
  strategy: StrategyKind | 'none';
  state: MarketState;
  stopLoss: number | null;
  tp1: number | null;
  tp2: number | null;
  rr: number | null;
  tradeStatus: TradeStatus | null;
}

export const SCAN_MAX_BARS = 1000;
export const RECENT_BARS = 3;

export function summaryFromResult(res: EngineResult, tf: string): EngineSummary | null {
  if (!res.ok || !res.state) return null;
  const last = res.bars - 1;
  const sig = [...res.signals].reverse().find(s => last - s.bar < RECENT_BARS) ?? null;
  const plan = res.openTrade?.plan ?? sig?.plan ?? null;
  return {
    tf,
    signal: sig?.kind ?? null,
    signalBarsAgo: sig ? last - sig.bar : 0,
    signalScore: sig?.score ?? 0,
    longScore: Math.round(res.state.longScore),
    shortScore: Math.round(res.state.shortScore),
    strategy: res.state.strategy,
    state: res.state.regime.state,
    stopLoss: plan?.stopLoss ?? null,
    tp1: plan?.tp[0] ?? null,
    tp2: plan?.tp[1] ?? null,
    rr: plan ? plan.effectiveRr : null,
    tradeStatus: res.openTrade?.status ?? null,
  };
}
