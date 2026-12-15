/**
 * Strategy Tester statistikası. Nəticələr komissiya + sürüşmə çıxılmaqla
 * XALİS hesablanır. Balans mürəkkəbləşmir (sabit balansla risk) — bu,
 * nəticələri əməliyyat sayından asılı olmayaraq müqayisə edilə bilən saxlayır.
 */

import type { MarketState, Side, StrategyKind, TradeStatus } from './types';

export interface TradeFill {
  bar: number;
  price: number;
  qty: number;
  reason: 'TP1' | 'TP2' | 'TP3' | 'SL' | 'BE' | 'TRAIL' | 'REVERSE' | 'END';
}

export interface TradeRecord {
  id: number;
  side: Side;
  strategy: StrategyKind;
  regime: MarketState;
  score: number;
  early: boolean;
  signalBar: number;
  entryBar: number;
  exitBar: number;
  entry: number;
  stopLoss: number;
  tp: [number, number, number];
  qty: number;
  fills: TradeFill[];
  tpHit: [boolean, boolean, boolean];
  pnl: number;
  fees: number;
  /** Xalis nəticə / planlaşdırılmış risk */
  rMultiple: number;
  holdingBars: number;
  finalStatus: TradeStatus;
  /** Əməliyyat hələ açıqdır (son şamda bağlanmayıb) */
  open: boolean;
}

export interface Stats {
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  netProfit: number;
  grossProfit: number;
  grossLoss: number;
  profitFactor: number;
  maxDrawdown: number;
  maxDrawdownPct: number;
  avgWin: number;
  avgLoss: number;
  expectancyR: number;
  longTrades: number;
  longNet: number;
  longWinRate: number;
  shortTrades: number;
  shortNet: number;
  shortWinRate: number;
  tp1Rate: number;
  tp2Rate: number;
  tp3Rate: number;
  avgHoldingBars: number;
  maxConsecWins: number;
  maxConsecLosses: number;
  totalFees: number;
}

export function computeStats(trades: TradeRecord[], balance: number): Stats {
  const closed = trades.filter(t => !t.open);
  const n = closed.length;
  const wins = closed.filter(t => t.pnl > 0);
  const losses = closed.filter(t => t.pnl <= 0);
  const grossProfit = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = -losses.reduce((s, t) => s + t.pnl, 0);
  const netProfit = grossProfit - grossLoss;

  let equity = balance;
  let peak = balance;
  let maxDd = 0;
  let maxDdPct = 0;
  let cw = 0; let cl = 0; let mcw = 0; let mcl = 0;
  for (const t of closed) {
    equity += t.pnl;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDd) maxDd = dd;
    if (peak > 0 && dd / peak > maxDdPct) maxDdPct = dd / peak;
    if (t.pnl > 0) { cw++; cl = 0; } else { cl++; cw = 0; }
    mcw = Math.max(mcw, cw);
    mcl = Math.max(mcl, cl);
  }

  const side = (sd: Side) => {
    const arr = closed.filter(t => t.side === sd);
    const w = arr.filter(t => t.pnl > 0).length;
    return { n: arr.length, net: arr.reduce((s, t) => s + t.pnl, 0), wr: arr.length ? w / arr.length : 0 };
  };
  const L = side('long');
  const S = side('short');

  return {
    totalTrades: n,
    wins: wins.length,
    losses: losses.length,
    winRate: n ? wins.length / n : 0,
    netProfit,
    grossProfit,
    grossLoss,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0,
    maxDrawdown: maxDd,
    maxDrawdownPct: maxDdPct * 100,
    avgWin: wins.length ? grossProfit / wins.length : 0,
    avgLoss: losses.length ? grossLoss / losses.length : 0,
    expectancyR: n ? closed.reduce((s, t) => s + t.rMultiple, 0) / n : 0,
    longTrades: L.n, longNet: L.net, longWinRate: L.wr,
    shortTrades: S.n, shortNet: S.net, shortWinRate: S.wr,
    tp1Rate: n ? closed.filter(t => t.tpHit[0]).length / n : 0,
    tp2Rate: n ? closed.filter(t => t.tpHit[1]).length / n : 0,
    tp3Rate: n ? closed.filter(t => t.tpHit[2]).length / n : 0,
    avgHoldingBars: n ? closed.reduce((s, t) => s + t.holdingBars, 0) / n : 0,
    maxConsecWins: mcw,
    maxConsecLosses: mcl,
    totalFees: closed.reduce((s, t) => s + t.fees, 0),
  };
}

export interface SplitStats {
  inSample: Stats;
  outOfSample: Stats;
  /** Ardıcıl seqmentlər (walk-forward) */
  folds: { from: number; to: number; stats: Stats }[];
  /** PF > 1 olan seqment sayı / seqment sayı */
  consistency: number;
  byRegime: { key: MarketState; stats: Stats }[];
  byStrategy: { key: StrategyKind; stats: Stats }[];
}

/**
 * In-sample / out-of-sample bölgüsü şam indeksinə görədir (giriş şamı).
 * Qeyd: mühərrikin baza parametrləri bu məlumata görə OPTİMALLAŞDIRILMAYIB;
 * adaptiv düzəlişlər yalnız keçmiş bağlanmış əməliyyatlardan gəlir. Ona görə
 * bu bölgü "parametr uyğunlaşdırması"nı yox, nəticənin zamanla sabitliyini
 * yoxlayır.
 */
export function splitStats(trades: TradeRecord[], bars: number, balance: number, folds = 4): SplitStats {
  const cut = Math.floor(bars * 0.7);
  const closed = trades.filter(t => !t.open);
  const foldSize = Math.max(1, Math.floor(bars / folds));
  const fl = Array.from({ length: folds }, (_, k) => {
    const from = k * foldSize;
    const to = k === folds - 1 ? bars : (k + 1) * foldSize;
    return { from, to, stats: computeStats(closed.filter(t => t.entryBar >= from && t.entryBar < to), balance) };
  });
  const withTrades = fl.filter(f => f.stats.totalTrades > 0);
  const regimes = [...new Set(closed.map(t => t.regime))];
  const strategies = [...new Set(closed.map(t => t.strategy))];
  return {
    inSample: computeStats(closed.filter(t => t.entryBar < cut), balance),
    outOfSample: computeStats(closed.filter(t => t.entryBar >= cut), balance),
    folds: fl,
    consistency: withTrades.length
      ? withTrades.filter(f => f.stats.profitFactor > 1).length / withTrades.length
      : 0,
    byRegime: regimes.map(r => ({ key: r, stats: computeStats(closed.filter(t => t.regime === r), balance) })),
    byStrategy: strategies.map(s => ({ key: s, stats: computeStats(closed.filter(t => t.strategy === s), balance) })),
  };
}

/** Rolling profit factor — adaptiv modul üçün (son N bağlanmış əməliyyat) */
export function rollingPf(trades: TradeRecord[], lastN: number): { pf: number; n: number } {
  const arr = trades.slice(-lastN);
  let gp = 0;
  let gl = 0;
  for (const t of arr) {
    if (t.pnl > 0) gp += t.pnl; else gl -= t.pnl;
  }
  return { pf: gl > 0 ? gp / gl : gp > 0 ? 9.99 : 1, n: arr.length };
}
