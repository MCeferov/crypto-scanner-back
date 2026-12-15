/**
 * VAHİD ADAPTİV QƏRAR MÜHƏRRİKİ
 *
 * Bir bar-bar dövrə hər şeyi edir: qrup balları → strategiya seçimi →
 * keyfiyyət filtri → EARLY/CONFIRMED siqnal → SL/TP planı → əməliyyat idarəsi
 * → adaptiv parametrlər. Canlı dashboard, cədvəl skanı və Strategy Tester
 * EYNİ funksiyanı çağırır; ona görə tarixi nəticə ilə canlı davranış eyni
 * qaydalardan çıxır.
 *
 * Asinxron Signal Fusion:
 *   Hər indikator hadisəsi (kəsişmə, flip, model) öz şamında yaranır və
 *   W şamlıq pəncərədə decay ilə yaşayır: dəyər = güc × 0.5^(yaş / (W/2)).
 *   Yəni 4 şam əvvəlki RSI siqnalı bugünkü MACD təsdiqi ilə bərabər sayılmır.
 *   W adaptivdir (volatillik, ADX, timeframe) və istifadəçi sərhədlərindədir.
 *
 * Double-counting qadağası:
 *   Eyni məlumatı ölçən indikatorlar bir "ailə"dədir (RSI/Stoch/CCI = osc,
 *   MACD/TRIX/TSI = mom). Ailədən yalnız ən güclü hadisə götürülür; ikinci
 *   müstəqil ailə yalnız qismən (0.35) əlavə edir.
 */

import type { Kline } from '../../services/binanceApi';
import { isNum } from '../library/math';
import { computeSeries, DEFAULT_PARAMS, type Series } from './series';
import { computeStructure, type StructureSeries, type StructureLabel } from './structure';
import { computeDivergences, type DivergenceHit } from './divergence';
import { computeRegime, type RegimeBar } from './regime';
import { buildEventSources } from './events';
import { alignHtf, higherTfs, resampleKlines, TF_MS, type EngineTf, type HtfAligned } from './mtf';
import { buildPlan, computeMoney, type MoneyPlan, type TradePlan } from './risk';
import { computeStats, rollingPf, splitStats, type SplitStats, type Stats, type TradeFill, type TradeRecord } from './stats';
import type { AlertType, EngineSettings } from './settings';
import {
  GROUP_KEYS, gradeOf,
  type EventSource, type Grade, type GroupKey, type GroupScores, type MarketState,
  type RegimeFlag, type Side, type SignalKind, type StrategyKind, type TradeStatus,
} from './types';

const WARMUP = 65;

export interface EngineInput {
  klines: Kline[];
  tf: EngineTf;
  /** Yuxarı TF-lər üçün klines (formalaşan şam ola bilər — lookahead-siz uyğunlaşdırılır) */
  htf?: Record<string, Kline[]>;
  settings: EngineSettings;
  /** FAST rejimdə son şam formalaşır */
  lastBarForming?: boolean;
  /** Cədvəl skanında backtest statistikası lazım deyil */
  light?: boolean;
}

export interface Penalty {
  label: string;
  points: number;
  block?: boolean;
}

export interface Contributor {
  id: string;
  label: string;
  group: GroupKey;
  age: number;
  value: number;
}

export interface SideEval {
  rawScore: number;
  score: number;
  penalties: Penalty[];
  blocked: boolean;
  gates: Record<StrategyKind, boolean>;
  hasTrigger: boolean;
  freshTrigger: boolean;
  contributors: Contributor[];
  earliestAge: number;
  syncScore: number;
}

export interface EngineSignal {
  bar: number;
  time: number;
  kind: SignalKind;
  side: Side;
  early: boolean;
  forming: boolean;
  score: number;
  grade: Grade | null;
  strategy: StrategyKind | 'none';
  regime: MarketState;
  plan: TradePlan | null;
  money: MoneyPlan | null;
  delay: number;
  syncScore: number;
  contributors: { label: string; age: number }[];
  reasons: string[];
}

export interface TradeEvent {
  bar: number;
  type: AlertType;
  side: Side;
  price: number;
  tradeId: number;
}

export interface IndicatorStatus {
  key: string;
  label: string;
  value: string;
  bias: 1 | -1 | 0;
}

export interface LatencyStats {
  avgDelay: number;
  currentDelay: number | null;
  fastest: string | null;
  slowest: string | null;
  perIndicator: { label: string; avgLead: number; count: number }[];
  avgSync: number;
}

export interface OpenTradeView {
  record: TradeRecord;
  status: TradeStatus;
  stop: number;
  remainingQty: number;
  unrealized: number;
  money: MoneyPlan | null;
  plan: TradePlan;
}

export interface EngineState {
  bar: number;
  time: number;
  close: number;
  forming: boolean;
  longScore: number;
  shortScore: number;
  long: SideEval;
  short: SideEval;
  groups: GroupScores;
  regime: RegimeBar;
  strategy: StrategyKind | 'none';
  threshold: number;
  window: number;
  atrMult: number;
  leadSide: Side | null;
  status: 'EARLY' | 'CONFIRMED' | 'NONE';
  signal: EngineSignal | null;
  structure: StructureLabel;
  trendDir: 1 | -1 | 0;
  atr: number;
  atrPct: number;
  indicators: IndicatorStatus[];
  hypotheticalPlan: TradePlan | null;
  hypotheticalMoney: MoneyPlan | null;
  recentDivergences: DivergenceHit[];
  adaptive: {
    perfAdj: Record<StrategyKind, number>;
    tightened: StrategyKind[];
    weights: Record<GroupKey, number>;
  };
}

export interface EngineResult {
  ok: boolean;
  reason?: string;
  tf: EngineTf;
  bars: number;
  firstTime: number;
  lastTime: number;
  barMs: number;
  state: EngineState | null;
  signals: EngineSignal[];
  trades: TradeRecord[];
  openTrade: OpenTradeView | null;
  tradeEvents: TradeEvent[];
  /** Son şamda yaranan alert hadisələri */
  lastBarAlerts: { type: AlertType; side?: Side; text: string; key: string }[];
  stats: Stats | null;
  split: SplitStats | null;
  latency: LatencyStats;
  longScores: number[];
  shortScores: number[];
  htfUsed: EngineTf[];
}

// ── Strategiya / rejim çəki vuruqları ──
const STRATEGY_MULT: Record<StrategyKind | 'none', Record<GroupKey, number>> = {
  trend:    { trend: 1.5, momentum: 1.1, volume: 0.9, priceAction: 0.7, structure: 1.0, volatility: 0.7, mtf: 1.4, sr: 0.7 },
  reversal: { trend: 0.5, momentum: 1.4, volume: 0.9, priceAction: 1.4, structure: 0.9, volatility: 1.0, mtf: 0.7, sr: 1.5 },
  breakout: { trend: 0.9, momentum: 1.0, volume: 1.5, priceAction: 0.8, structure: 1.5, volatility: 1.2, mtf: 0.9, sr: 1.0 },
  none:     { trend: 1, momentum: 1, volume: 1, priceAction: 1, structure: 1, volatility: 1, mtf: 1, sr: 1 },
};

/** Qrupda state (cari vəziyyət) və event (təzə hadisə) payı */
const STATE_MIX: Record<GroupKey, number> = {
  trend: 0.6, momentum: 0.45, volume: 0.6, priceAction: 0.35,
  structure: 0.5, volatility: 1, mtf: 1, sr: 1,
};

function selectStrategy(r: RegimeBar): StrategyKind | 'none' {
  switch (r.state) {
    case 'STRONG_UPTREND':
    case 'STRONG_DOWNTREND':
    case 'WEAK_TREND':
      return 'trend';
    case 'BREAKOUT':
      return 'breakout';
    case 'POTENTIAL_REVERSAL':
    case 'SIDEWAYS':
      return 'reversal';
    case 'LOW_VOLATILITY':
      return r.flags.includes('BREAKOUT_POTENTIAL') ? 'breakout' : 'reversal';
    case 'HIGH_VOLATILITY':
      return r.adx >= 25 ? 'trend' : 'none';
  }
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const fmt = (v: number, d = 2) => (isNum(v) ? v.toFixed(d) : '—');

function emptyResult(tf: EngineTf, reason: string): EngineResult {
  return {
    ok: false, reason, tf, bars: 0, firstTime: 0, lastTime: 0, barMs: TF_MS[tf],
    state: null, signals: [], trades: [], openTrade: null, tradeEvents: [], lastBarAlerts: [],
    stats: null, split: null,
    latency: { avgDelay: 0, currentDelay: null, fastest: null, slowest: null, perIndicator: [], avgSync: 0 },
    longScores: [], shortScores: [], htfUsed: [],
  };
}

interface Pos {
  rec: TradeRecord;
  plan: TradePlan;
  money: MoneyPlan;
  dir: 1 | -1;
  fill: number;
  stop: number;
  remaining: number;
  nextTp: number;
  trailActive: boolean;
  /** Trailing stopu ən azı bir dəfə irəli çəkib */
  trailMoved: boolean;
  beLevel: number | null;
  status: TradeStatus;
  realized: number;
  fees: number;
  reverseAt: number | null;
}

export function runEngine(input: EngineInput): EngineResult {
  const { settings: cfg, tf } = input;
  const klines = input.klines;
  if (klines.length < WARMUP + 20) return emptyResult(tf, `Kifayət qədər şam yoxdur (${klines.length})`);

  // ── 1. İndikatorlar (bir dəfə) ──
  const s: Series = computeSeries(klines, DEFAULT_PARAMS);
  const st: StructureSeries = computeStructure(s, DEFAULT_PARAMS.pivotLeft, DEFAULT_PARAMS.pivotRight);
  const dv = computeDivergences(s, st);
  const regimes = computeRegime(s, st, dv);
  const sources: EventSource[] = buildEventSources(s, st, dv, DEFAULT_PARAMS.cciLevel);
  const n = s.n;
  const lastForming = !!input.lastBarForming;

  // ── 2. MTF (lookahead-siz) ──
  const htfMap: Record<string, Kline[]> = { ...(input.htf ?? {}) };
  if (tf === '1m' && !htfMap['3m'] && klines.length >= 60) htfMap['3m'] = resampleKlines(klines, TF_MS['3m']);
  const htfTfs = cfg.useMtf
    ? higherTfs(tf, Object.keys(htfMap).filter(k => (htfMap[k]?.length ?? 0) >= 80))
    : [];
  const htfAligned: HtfAligned[] = htfTfs.map(h => alignHtf(s.closeTime, htfMap[h], h));

  // Likvidlik: son 50 şamda sıfır həcmli şam payı (prefix sum)
  const zeroPrefix = new Array<number>(n + 1).fill(0);
  for (let i = 0; i < n; i++) zeroPrefix[i + 1] = zeroPrefix[i] + (s.volume[i] <= 0 ? 1 : 0);

  const tfFactor = TF_MS[tf] <= TF_MS['5m'] ? 1.2 : TF_MS[tf] >= TF_MS['4h'] ? 0.8 : 1;

  const longScores = new Array<number>(n).fill(NaN);
  const shortScores = new Array<number>(n).fill(NaN);
  const signals: EngineSignal[] = [];
  const trades: TradeRecord[] = [];
  const tradeEvents: TradeEvent[] = [];

  const latencyAgg = new Map<string, { sum: number; count: number }>();
  let delaySum = 0;
  let delayCount = 0;
  let syncSum = 0;

  let pos: Pos | null = null;
  interface Pending { side: Side; signal: EngineSignal; entryBar: number }
  let pending: Pending | null = null;
  let lastExitBar = -Infinity;
  const rearmed: Record<Side, boolean> = { long: true, short: true };
  const prevConfirmed: Record<Side, boolean> = { long: false, short: false };
  const prevEarly: Record<Side, boolean> = { long: false, short: false };
  const lastEarlyBar: Record<Side, number> = { long: -Infinity, short: -Infinity };
  let tradeId = 0;
  const closedByStrategy: Record<StrategyKind, TradeRecord[]> = { trend: [], reversal: [], breakout: [] };

  let lastState: EngineState | null = null;
  let prevStrategy: StrategyKind | 'none' | null = null;
  const lastBarAlerts: EngineResult['lastBarAlerts'] = [];

  const entryOnEarly = cfg.execMode === 'aggressive' && cfg.signalMode !== 'confirmed';
  const fee = cfg.feePct / 100;
  const slip = cfg.slippagePct / 100;

  const perfAdjOf = (k: StrategyKind): number => {
    if (!cfg.adaptive) return 0;
    const { pf, n: cnt } = rollingPf(closedByStrategy[k], 10);
    if (cnt < 5) return 0;
    if (pf < 0.5) return 8;
    if (pf < 0.8) return 5;
    if (pf > 1.5) return -3;
    return 0;
  };

  const closePos = (p: Pos, bar: number, price: number, qty: number, reason: TradeFill['reason']) => {
    const q = Math.min(qty, p.remaining);
    if (q <= 0) return;
    const pnl = q * p.dir * (price - p.fill);
    const f = q * price * fee;
    p.realized += pnl - f;
    p.fees += f;
    p.remaining -= q;
    p.rec.fills.push({ bar, price, qty: q, reason });
  };

  const finalize = (p: Pos, bar: number, status: TradeStatus) => {
    p.status = status;
    p.rec.exitBar = bar;
    p.rec.pnl = p.realized;
    p.rec.fees = p.fees;
    p.rec.finalStatus = status;
    p.rec.holdingBars = bar - p.rec.entryBar + 1;
    p.rec.rMultiple = p.money.slNetLoss > 0 ? p.realized / p.money.slNetLoss : 0;
    p.rec.open = false;
    trades.push(p.rec);
    closedByStrategy[p.rec.strategy].push(p.rec);
    lastExitBar = bar;
    if (status === 'STOP_LOSS_HIT') rearmed[p.rec.side] = false;
  };

  const pushEvent = (bar: number, type: AlertType, p: Pos, price: number) => {
    tradeEvents.push({ bar, type, side: p.rec.side, price, tradeId: p.rec.id });
  };

  for (let i = WARMUP; i < n; i++) {
    const forming = lastForming && i === n - 1;
    const r = regimes[i];
    const a = isNum(s.atr[i]) ? s.atr[i] : NaN;
    if (!isNum(a) || a <= 0) continue;
    const ratio = isNum(s.atrRatio[i]) ? s.atrRatio[i] : 1;

    // ── 3. Adaptiv parametrlər (sərhədlər daxilində) ──
    let W = cfg.syncWindow;
    let atrMult = cfg.atrMult;
    if (cfg.adaptive) {
      const volF = ratio > 1.4 ? 0.75 : ratio < 0.8 ? 1.3 : 1;
      const momF = r.adx > 30 ? 0.85 : 1;
      W = Math.round(cfg.syncWindow * volF * tfFactor * momF);
      atrMult = cfg.atrMult * (ratio > 1.5 ? 1.2 : ratio < 0.8 ? 0.85 : 1);
    }
    W = clamp(W, cfg.syncWindowMin, cfg.syncWindowMax);
    atrMult = clamp(atrMult, cfg.atrMultMin, cfg.atrMultMax);
    const halfLife = Math.max(1, W / 2);

    // ── 4. Hadisələrin decay ilə toplanması ──
    const best: Record<Side, { val: number; raw: number; age: number }[]> = { long: [], short: [] };
    for (const side of ['long', 'short'] as Side[]) {
      const key = side === 'long' ? 'bull' : 'bear';
      for (const src of sources) {
        let bv = 0; let br = 0; let ba = -1;
        // Divergence pivot-təsdiqi ilə gecikir — pəncərəsi 2× uzundur
        const win = src.family === 'div' ? W * 2 : W;
        for (let ag = 0; ag <= win && i - ag >= 0; ag++) {
          const raw = src.series[key][i - ag];
          if (raw <= 0) continue;
          const v = raw * Math.pow(0.5, ag / halfLife);
          if (v > bv) { bv = v; br = raw; ba = ag; }
        }
        best[side].push({ val: bv, raw: br, age: ba });
      }
    }

    // ── 5. Qrup balları ──
    const dirOf = (side: Side) => (side === 'long' ? 1 : -1);
    const htfDirs = htfAligned.map(h => h.dirAt[i]);

    const stateScore = (g: GroupKey, side: Side): number | null => {
      const d = dirOf(side);
      const c = s.close[i];
      const sgn = (x: number) => (isNum(x) ? (d * x > 0 ? 1 : 0) : 0.5);
      switch (g) {
        case 'trend': {
          const diPart = isNum(s.adx[i]) && s.adx[i] >= 18 ? sgn(s.diPlus[i] - s.diMinus[i]) : 0.5;
          const slopeUp = i >= 3 && isNum(s.ema20[i - 3]) ? sgn(s.ema20[i] - s.ema20[i - 3]) : 0.5;
          return (sgn(s.emaFast[i] - s.emaSlow[i]) + (s.stDir[i] === d ? 1 : 0)
            + diPart + sgn(c - s.ema20[i]) + slopeUp) / 5;
        }
        case 'momentum': {
          const parts = [
            sgn(s.macdHist[i]),
            sgn(s.macdHist[i] - s.macdHist[i - 1]),
            sgn(s.rsi[i] - 50),
            sgn(s.tsi[i] - s.tsiSignal[i]),
            sgn(s.trix[i] - s.trixSignal[i]),
            sgn(s.stochK[i] - s.stochD[i]),
          ];
          return parts.reduce((x, y) => x + y, 0) / parts.length;
        }
        case 'volume': {
          if (!s.hasVolume) return null;
          const candleDir = d * (c - s.open[i]) > 0;
          return (sgn(s.obv[i] - s.obvEma[i]) + (i >= 5 ? sgn(s.obv[i] - s.obv[i - 5]) : 0.5)
            + (isNum(s.rvol[i]) && s.rvol[i] >= 1 && candleDir ? 1 : candleDir ? 0.5 : 0)) / 3;
        }
        case 'priceAction': {
          const range = s.high[i] - s.low[i];
          const pos = range > 0 ? (c - s.low[i]) / range : 0.5;
          const closeLoc = d === 1 ? pos : 1 - pos;
          return (sgn(c - s.open[i]) + (closeLoc >= 0.67 ? 1 : closeLoc >= 0.4 ? 0.5 : 0)
            + sgn(d === 1 ? c - s.high[i - 1] : c - s.low[i - 1])) / 3;
        }
        case 'structure': {
          const lbl = st.structure[i];
          const sPart = lbl === 'HH/HL' ? (d === 1 ? 1 : 0) : lbl === 'LH/LL' ? (d === 1 ? 0 : 1) : 0.5;
          const lsh = st.lastSwingHigh[i];
          const lsl = st.lastSwingLow[i];
          let lvl = 0.5;
          if (isNum(lsh) && isNum(lsl)) {
            if (d === 1) lvl = c > lsh ? 1 : c > lsl ? 0.5 : 0;
            else lvl = c < lsl ? 1 : c < lsh ? 0.5 : 0;
          }
          return (sPart + lvl) / 2;
        }
        case 'volatility': {
          const okRatio = ratio >= 0.8 && ratio <= 2.2 ? 1 : 0.4;
          const range = s.high[i] - s.low[i];
          const expand = d * (c - s.open[i]) > 0 ? (range > a ? 1 : 0.5) : 0;
          let kc = 0.5;
          if (isNum(s.kcMid[i])) {
            if (d === 1) kc = c > s.kcMid[i] ? 1 : c < s.kcLower[i] ? 0.8 : 0.3;
            else kc = c < s.kcMid[i] ? 1 : c > s.kcUpper[i] ? 0.8 : 0.3;
          }
          return (okRatio + expand + kc) / 3;
        }
        case 'sr': {
          const sup = d === 1 ? st.support[i] : st.resistance[i];
          const res = d === 1 ? st.resistance[i] : st.support[i];
          let near = 0.5;
          if (isNum(sup)) {
            const dist = Math.abs(c - sup) / a;
            near = dist <= 1 ? 1 : dist <= 2.5 ? 0.6 : 0.3;
          }
          let room = 0.8;
          if (isNum(res)) {
            const dist = Math.abs(res - c) / a;
            room = dist >= 2 ? 1 : dist >= 1 ? 0.6 : 0.1;
          }
          return (near + room) / 2;
        }
        case 'mtf': {
          if (!htfDirs.length) return null;
          return htfDirs.reduce<number>((acc, h) => acc + (h === d ? 1 : h === 0 ? 0.5 : 0), 0) / htfDirs.length;
        }
      }
    };

    const eventScore = (g: GroupKey, side: Side): number => {
      const fam = new Map<string, number>();
      sources.forEach((src, k) => {
        if (src.group !== g) return;
        const v = best[side][k].val;
        if (v > (fam.get(src.family) ?? 0)) fam.set(src.family, v);
      });
      const vals = [...fam.values()].sort((x, y) => y - x);
      return Math.min(1, (vals[0] ?? 0) + 0.35 * (vals[1] ?? 0) + 0.15 * (vals[2] ?? 0));
    };

    // Strategiya — rejimə görə və ya istifadəçi seçimi
    let strategy: StrategyKind | 'none' = cfg.strategy === 'auto' ? selectStrategy(r) : cfg.strategy;
    const perfAdj: Record<StrategyKind, number> = {
      trend: perfAdjOf('trend'), reversal: perfAdjOf('reversal'), breakout: perfAdjOf('breakout'),
    };

    const mult = STRATEGY_MULT[strategy];
    const weights = {} as Record<GroupKey, number>;
    const groups = {} as GroupScores;
    for (const g of GROUP_KEYS) {
      let w = cfg.weights[g] * mult[g];
      if (g === 'priceAction' && r.flags.includes('VOLATILE')) w *= 0.8;
      weights[g] = w;
      const sl = stateScore(g, 'long');
      const ss = stateScore(g, 'short');
      const active = sl !== null && ss !== null && w > 0;
      const mix = STATE_MIX[g];
      groups[g] = {
        long: active ? clamp(mix * sl! + (1 - mix) * eventScore(g, 'long'), 0, 1) : 0,
        short: active ? clamp(mix * ss! + (1 - mix) * eventScore(g, 'short'), 0, 1) : 0,
        active,
        weight: w,
      };
    }

    const rawScore = (side: Side) => {
      let num = 0; let den = 0;
      for (const g of GROUP_KEYS) {
        if (!groups[g].active) continue;
        num += groups[g].weight * groups[g][side];
        den += groups[g].weight;
      }
      return den > 0 ? (100 * num) / den : 0;
    };

    // ── 6. Strategiya gate-ləri ──
    const srcIdx = (id: string) => sources.findIndex(x => x.id === id);
    const recent = (side: Side, ids: string[], minRaw = 0.5) =>
      ids.some(id => { const k = srcIdx(id); return k >= 0 && best[side][k].raw >= minRaw; });

    const gatesFor = (side: Side, score: number): Record<StrategyKind, boolean> => {
      const d = dirOf(side);
      const stOk = s.stDir[i] === d;
      const emaOk = d * (s.emaFast[i] - s.emaSlow[i]) > 0;
      const strongAgainst = side === 'long' ? r.state === 'STRONG_DOWNTREND' : r.state === 'STRONG_UPTREND';
      const hasDiv = recent(side, ['divReg', 'divHid'], 0.3);
      const revTrigger = recent(side, ['rsi', 'stoch', 'cci']) || hasDiv
        || recent(side, ['engulf', 'pin', 'star', 'rejection']);
      const weakKey = side === 'long' ? 'bull' : 'bear';
      const fbOppKey = side === 'long' ? 'bear' : 'bull';
      let weakBo = false;
      let fbAgainst = false;
      for (let ag = 0; ag <= W && i - ag >= 0; ag++) {
        if (st.weakBreakout[weakKey][i - ag] > 0) weakBo = true;
        if (st.falseBreakout[fbOppKey][i - ag] > 0) fbAgainst = true;
      }
      return {
        trend: groups.trend[side] >= 0.6 && (stOk || emaOk) && !strongAgainst && score > 0,
        reversal: revTrigger && (groups.sr.active ? groups.sr[side] >= 0.5 : true)
          && !(strongAgainst && r.adx > 30 && !hasDiv),
        breakout: recent(side, ['breakout', 'bos'], 0.55) && !weakBo && !fbAgainst,
      };
    };

    const evalSide = (side: Side): SideEval => {
      const d = dirOf(side);
      const raw = rawScore(side);
      const penalties: Penalty[] = [];
      const c = s.close[i];

      const contributors: Contributor[] = [];
      sources.forEach((src, k) => {
        const b = best[side][k];
        if (src.trigger && b.raw >= 0.5 && b.age >= 0) {
          contributors.push({ id: src.id, label: src.label, group: src.group, age: b.age, value: b.val });
        }
      });
      const nonDiv = contributors.filter(x => x.id !== 'divReg' && x.id !== 'divHid');
      const hasTrigger = nonDiv.length > 0;
      const freshTrigger = nonDiv.some(x => x.age <= 1
        && (x.group === 'momentum' || x.group === 'priceAction' || x.group === 'trend' || x.group === 'structure'));
      const earliestAge = contributors.length ? Math.max(...contributors.map(x => x.age)) : 0;
      const syncScore = contributors.length
        ? (100 * contributors.reduce((acc, x) => acc + Math.pow(0.5, x.age / halfLife), 0)) / contributors.length
        : 0;

      // ── 7. Signal Quality Filter ──
      if (s.hasVolume && isNum(s.rvol[i]) && s.rvol[i] < 0.6) penalties.push({ label: 'Aşağı həcm', points: 8 });
      if (s.hasVolume && i >= 50) {
        const zeroFrac = (zeroPrefix[i + 1] - zeroPrefix[i - 49]) / 50;
        if (zeroFrac > 0.2) penalties.push({ label: 'Aşağı likvidlik', points: 10 });
      }
      if (groups.momentum[side] < 0.35) penalties.push({ label: 'Zəif momentum', points: 6 });
      if (groups.mtf.active && groups.mtf[side] < 0.3) {
        penalties.push({ label: 'Ziddiyyətli timeframe-lər', points: 10, block: cfg.execMode === 'conservative' });
      }
      const res = side === 'long' ? st.resistance[i] : st.support[i];
      const breakoutFresh = recent(side, ['breakout', 'bos'], 0.55);
      if (isNum(res) && Math.abs(res - c) / a < 0.6 && !breakoutFresh) {
        penalties.push({ label: side === 'long' ? 'Yaxın müqavimət' : 'Yaxın dəstək', points: 10 });
      }
      if (isNum(s.ema20[i]) && d * (c - s.ema20[i]) / a > 2.5 && strategy !== 'reversal') {
        penalties.push({ label: 'Həddindən artıq uzanmış qiymət', points: 8 });
      }
      if (ratio > 3.5) penalties.push({ label: 'Anormal ATR', points: 15, block: true });
      else if (ratio > 2.5) penalties.push({ label: 'Anormal ATR', points: 10 });
      const fbKey = side === 'long' ? 'bear' : 'bull';
      for (let ag = 0; ag <= W && i - ag >= 0; ag++) {
        if (st.falseBreakout[fbKey][i - ag] > 0) { penalties.push({ label: 'False breakout', points: 12 }); break; }
      }
      if (hasTrigger && i - earliestAge >= 0 && d * (c - s.close[i - earliestAge]) / a > 1.5) {
        penalties.push({ label: 'Gecikmiş giriş (qiymət artıq gedib)', points: 8 });
      }
      if (cfg.newsBlock) penalties.push({ label: 'Xəbər filtri (manual)', points: 0, block: true });

      const pts = penalties.reduce((acc, p) => acc + p.points, 0);
      const score = clamp(raw - pts, 0, 100);
      return {
        rawScore: raw, score, penalties,
        blocked: penalties.some(p => p.block),
        gates: gatesFor(side, score),
        hasTrigger, freshTrigger, contributors, earliestAge, syncScore,
      };
    };

    const L = evalSide('long');
    const S = evalSide('short');
    longScores[i] = L.score;
    shortScores[i] = S.score;

    // ── 8. Adaptiv hədd ──
    let threshold = cfg.minScore;
    if (cfg.adaptive) {
      if (r.state === 'SIDEWAYS' || r.state === 'LOW_VOLATILITY') threshold += 2;
      if (r.state === 'HIGH_VOLATILITY') threshold += 5;
      if ((r.state === 'STRONG_UPTREND' || r.state === 'STRONG_DOWNTREND') && strategy === 'trend') threshold -= 3;
      if (strategy !== 'none') threshold += perfAdj[strategy];
    }
    threshold = clamp(threshold, cfg.minScoreMin, cfg.minScoreMax);

    const evals: Record<Side, SideEval> = { long: L, short: S };
    const lead: Side | null = Math.abs(L.score - S.score) < 8 ? null : L.score > S.score ? 'long' : 'short';

    const conflictFor = (side: Side) => {
      const opp: Side = side === 'long' ? 'short' : 'long';
      const o = evals[opp];
      return o.score >= threshold - 5 && (o.gates.trend || o.gates.reversal || o.gates.breakout);
    };

    const confirmedCond = (side: Side): boolean => {
      const e = evals[side];
      if (lead !== side || strategy === 'none' || e.blocked) return false;
      if (e.score < threshold || !e.hasTrigger) return false;
      if (!e.gates[strategy as StrategyKind]) return false;
      if (conflictFor(side)) return false;
      if (cfg.execMode === 'conservative' && groups.mtf.active && groups.mtf[side] < 0.5) return false;
      return true;
    };
    const earlyCond = (side: Side): boolean => {
      const e = evals[side];
      if (lead !== side || e.blocked || !e.freshTrigger) return false;
      return e.score >= threshold - cfg.earlyOffset;
    };

    // ── 9. Əməliyyat idarəsi (bu şam) ──
    if (pending && pending.entryBar === i) {
      const p0: Pending = pending;
      pending = null;
      const sideDir: 1 | -1 = p0.side === 'long' ? 1 : -1;
      // Əks açıq əməliyyat varsa əvvəl onu bu şamın açılışında bağla
      if (pos && pos.reverseAt === i) {
        const px = s.open[i] * (1 - pos.dir * slip);
        closePos(pos, i, px, pos.remaining, 'REVERSE');
        finalize(pos, i, 'CLOSED_REVERSE');
        pos = null;
      }
      const plan0 = p0.signal.plan;
      if (!pos && plan0) {
        const fill: number = s.open[i] * (1 + sideDir * slip);
        const invalid = sideDir === 1
          ? fill <= plan0.stopLoss || fill >= plan0.tp[0]
          : fill >= plan0.stopLoss || fill <= plan0.tp[0];
        if (!invalid) {
          const plan: TradePlan = { ...plan0, entry: fill, risk: Math.abs(fill - plan0.stopLoss) };
          // Giriş sürüşməsi fill-də artıq var; computeMoney onu yenidən çıxır →
          // miqdar bir az kiçik olur (konservativ tərəf).
          const money = computeMoney(plan, cfg);
          if (!money.blocked && money.quantity > 0) {
            const entryFee = money.quantity * fill * fee;
            tradeId++;
            pos = {
              rec: {
                id: tradeId, side: p0.side, strategy: (p0.signal.strategy === 'none' ? 'trend' : p0.signal.strategy),
                regime: p0.signal.regime, score: p0.signal.score, early: p0.signal.early,
                signalBar: p0.signal.bar, entryBar: i, exitBar: i, entry: fill,
                stopLoss: plan.stopLoss, tp: plan.tp, qty: money.quantity, fills: [],
                tpHit: [false, false, false], pnl: 0, fees: entryFee, rMultiple: 0, holdingBars: 0,
                finalStatus: 'ENTRY_ACTIVE', open: true,
              },
              plan, money, dir: sideDir, fill, stop: plan.stopLoss, remaining: money.quantity,
              nextTp: 0, trailActive: false, trailMoved: false, beLevel: null, status: 'ENTRY_ACTIVE',
              realized: -entryFee, fees: entryFee, reverseAt: null,
            };
          }
        }
      }
    } else if (pos && pos.reverseAt === i) {
      const px = s.open[i] * (1 - pos.dir * slip);
      closePos(pos, i, px, pos.remaining, 'REVERSE');
      finalize(pos, i, 'CLOSED_REVERSE');
      pos = null;
    }

    if (pos) {
      const p = pos;
      const hi = s.high[i];
      const lo = s.low[i];
      const op = s.open[i];
      const stopHitNow = (stop: number) => (p.dir === 1 ? lo <= stop : hi >= stop);
      const stopOut = (status: TradeStatus, reason: TradeFill['reason'], type: AlertType) => {
        // Gap: açılış stopdan o tayda olarsa açılışda doldurulur (daha pis qiymət)
        const base = p.dir === 1 ? Math.min(p.stop, op) : Math.max(p.stop, op);
        const px = base * (1 - p.dir * slip);
        closePos(p, i, px, p.remaining, reason);
        pushEvent(i, type, p, px);
        finalize(p, i, status);
        pos = null;
      };
      const stopKind = (): [TradeStatus, TradeFill['reason'], AlertType] => {
        if (p.trailMoved) return ['TRAILING_STOP_HIT', 'TRAIL', 'TRAILING_STOP'];
        if (p.beLevel !== null && Math.abs(p.stop - p.beLevel) <= 1e-12 * Math.max(1, Math.abs(p.beLevel))) {
          return ['BREAK_EVEN', 'BE', 'BREAK_EVEN'];
        }
        return ['STOP_LOSS_HIT', 'SL', 'STOP_LOSS_HIT'];
      };

      // Eyni şamda SL və TP — ardıcıllıq məlum deyil → konservativ: SL əvvəl
      if (stopHitNow(p.stop)) {
        const [stt, rsn, typ] = stopKind();
        stopOut(stt, rsn, typ);
      } else {
        const split = cfg.partialTp ? cfg.tpSplit : [0, 1, 0];
        for (let k = p.nextTp; k < 3 && pos; k++) {
          const tpPx = p.plan.tp[k];
          const hit = p.dir === 1 ? hi >= tpPx : lo <= tpPx;
          if (!hit) break;
          p.rec.tpHit[k] = true;
          p.nextTp = k + 1;
          const q = k === 2 ? p.remaining : Math.min(p.remaining, p.rec.qty * split[k]);
          if (q > 0) closePos(p, i, tpPx, q, (['TP1', 'TP2', 'TP3'] as const)[k]);
          p.status = (['TP1_HIT', 'TP2_HIT', 'TP3_HIT'] as const)[k];
          pushEvent(i, (['TP1_HIT', 'TP2_HIT', 'TP3_HIT'] as const)[k], p, tpPx);
          if (k === 0) {
            if (cfg.breakEvenAfterTp1) {
              // Komissiyanı da örtən break-even səviyyəsi
              const be = p.fill * (1 + p.dir * 2 * fee);
              p.beLevel = be;
              p.stop = p.dir === 1 ? Math.max(p.stop, be) : Math.min(p.stop, be);
              pushEvent(i, 'BREAK_EVEN', p, be);
            }
            if (cfg.trailing !== 'off') p.trailActive = true;
          }
          if (p.remaining <= 1e-12) {
            finalize(p, i, p.status);
            pos = null;
          }
        }
        // TP-dən sonra stop yaxınlaşdısa və şam onu da kəsibsə → konservativ: stop
        if (pos && p.nextTp > 0 && stopHitNow(p.stop)) {
          const [stt, rsn, typ] = stopKind();
          stopOut(stt, rsn, typ);
        }
      }

      // Şam bağlandıqdan sonra trailing yenilənir (növbəti şamdan qüvvədədir)
      if (pos && p.trailActive && !forming) {
        let cand = NaN;
        if (cfg.trailing === 'atr') cand = s.close[i] - p.dir * cfg.trailAtrMult * a;
        else if (cfg.trailing === 'structure') {
          const lvl = p.dir === 1 ? st.lastSwingLow[i] : st.lastSwingHigh[i];
          if (isNum(lvl)) cand = lvl - p.dir * 0.2 * a;
        }
        if (isNum(cand) && p.dir * (cand - p.stop) > 0 && p.dir * (s.close[i] - cand) > 0) {
          p.stop = cand;
          p.trailMoved = true;
          if (p.status !== 'TRAILING_STOP_ACTIVE') pushEvent(i, 'TRAILING_STOP', p, cand);
          p.status = 'TRAILING_STOP_ACTIVE';
        }
      }
    }

    // ── 10. Siqnallar (edge-trigger + təkrar/cooldown/re-entry qorunması) ──
    for (const side of ['long', 'short'] as Side[]) {
      const e = evals[side];
      if (e.score < threshold - 5) rearmed[side] = true;

      let conf = confirmedCond(side);
      let early = earlyCond(side) && !conf;
      if (forming && conf) { conf = false; early = true; } // formalaşan şamda CONFIRMED olmur

      const confEdge = conf && !prevConfirmed[side];
      const earlyEdge = early && !prevEarly[side] && i - lastEarlyBar[side] > W;
      prevConfirmed[side] = conf;
      prevEarly[side] = early;

      const emitConfirmed = confEdge && cfg.signalMode !== 'early';
      const emitEarly = earlyEdge && cfg.signalMode !== 'confirmed';
      if (!emitConfirmed && !emitEarly) continue;

      const sameSideOpen = pos && pos.rec.side === side;
      const cooling = i - lastExitBar <= cfg.cooldownBars;
      if (sameSideOpen || cooling || !rearmed[side]) continue;
      if (pending && pending.side === side) continue;

      const isEarly = !emitConfirmed;
      const levels = st.levelsAt(i);
      const plan = buildPlan({
        side, entry: s.close[i], atr: a, atrMult,
        swingHigh: st.lastSwingHigh[i], swingLow: st.lastSwingLow[i],
        support: st.support[i], resistance: st.resistance[i],
        levelsHigh: levels.highs, levelsLow: levels.lows, settings: cfg,
      });
      const money = plan ? computeMoney(plan, cfg) : null;
      const reasons: string[] = [];
      if (plan?.rrTooLow) reasons.push(`Uyğunsuz R:R (${fmt(plan.effectiveRr)} < ${cfg.minRR})`);
      if (money?.blocked) reasons.push(...money.warnings);
      // R:R/marja bloku: CONFIRMED yaranmır, EARLY isə yalnız xəbərdarlıqla qalır
      if (!isEarly && (plan === null || plan.rrTooLow || money?.blocked)) continue;

      if (isEarly) lastEarlyBar[side] = i;
      const sig: EngineSignal = {
        bar: i,
        time: s.openTime[i],
        kind: (isEarly ? (side === 'long' ? 'EARLY_LONG' : 'EARLY_SHORT') : (side === 'long' ? 'CONFIRMED_LONG' : 'CONFIRMED_SHORT')) as SignalKind,
        side, early: isEarly, forming,
        score: Math.round(e.score),
        grade: gradeOf(e.score),
        strategy, regime: r.state,
        plan, money,
        delay: e.earliestAge,
        syncScore: Math.round(e.syncScore),
        contributors: e.contributors.map(x => ({ label: x.label, age: x.age })),
        reasons: [...reasons, ...e.penalties.map(p => `−${p.points} ${p.label}`)],
      };
      signals.push(sig);

      if (!isEarly || entryOnEarly) {
        // Latency monitor — hər indikatorun siqnaldan nə qədər əvvəl gəldiyi
        delaySum += e.earliestAge;
        delayCount++;
        syncSum += e.syncScore;
        for (const ctb of e.contributors) {
          const agg = latencyAgg.get(ctb.label) ?? { sum: 0, count: 0 };
          agg.sum += ctb.age; agg.count++;
          latencyAgg.set(ctb.label, agg);
        }
      }

      const tradable = !forming && strategy !== 'none' && plan !== null && !plan.rrTooLow && !money?.blocked && (!isEarly || entryOnEarly);
      if (tradable && i + 1 <= n) {
        if (pos && pos.rec.side !== side) pos.reverseAt = i + 1;
        pending = { side, signal: sig, entryBar: i + 1 };
      }
    }

    // ── Son şamın vəziyyəti ──
    if (i === n - 1) {
      const signalNow = signals.length && signals[signals.length - 1].bar === i ? signals[signals.length - 1] : null;
      const hypSide: Side | null = signalNow?.side ?? lead;
      let hypPlan: TradePlan | null = null;
      let hypMoney: MoneyPlan | null = null;
      if (hypSide) {
        const levels = st.levelsAt(i);
        hypPlan = buildPlan({
          side: hypSide, entry: s.close[i], atr: a, atrMult,
          swingHigh: st.lastSwingHigh[i], swingLow: st.lastSwingLow[i],
          support: st.support[i], resistance: st.resistance[i],
          levelsHigh: levels.highs, levelsLow: levels.lows, settings: cfg,
        });
        hypMoney = hypPlan ? computeMoney(hypPlan, cfg) : null;
      }
      const condStatus: EngineState['status'] = lead && confirmedCond(lead) && !forming ? 'CONFIRMED'
        : lead && (earlyCond(lead) || (forming && confirmedCond(lead))) ? 'EARLY' : 'NONE';

      lastState = {
        bar: i, time: s.openTime[i], close: s.close[i], forming,
        longScore: L.score, shortScore: S.score, long: L, short: S,
        groups, regime: r, strategy, threshold, window: W, atrMult,
        leadSide: lead, status: condStatus, signal: signalNow,
        structure: st.structure[i], trendDir: r.trendDir,
        atr: a, atrPct: (a / s.close[i]) * 100,
        indicators: indicatorStatus(s, i),
        hypotheticalPlan: hypPlan, hypotheticalMoney: hypMoney,
        recentDivergences: dv.hits.filter(h => h.bar >= i - 30),
        adaptive: {
          perfAdj,
          tightened: (Object.keys(perfAdj) as StrategyKind[]).filter(k => perfAdj[k] > 0),
          weights,
        },
      };
    }
    if (i === n - 2) prevStrategy = strategy;
    if (i === n - 1 && prevStrategy !== null && prevStrategy !== strategy) {
      lastBarAlerts.push({
        type: 'REGIME_CHANGE',
        text: `Bazar rejimi dəyişdi: ${r.state} → strategiya ${strategy}`,
        key: `regime:${s.openTime[i]}:${strategy}`,
      });
    }
  }

  // ── Açıq əməliyyatın görünüşü ──
  let openTrade: OpenTradeView | null = null;
  const lastI = n - 1;
  if (pos) {
    const p = pos as Pos;
    const unreal = p.remaining * p.dir * (s.close[lastI] - p.fill) - p.remaining * s.close[lastI] * fee;
    p.rec.pnl = p.realized + unreal;
    p.rec.holdingBars = lastI - p.rec.entryBar + 1;
    p.rec.exitBar = lastI;
    openTrade = {
      record: { ...p.rec, open: true },
      status: p.status, stop: p.stop, remainingQty: p.remaining,
      unrealized: unreal, money: p.money, plan: p.plan,
    };
    trades.push({ ...p.rec, open: true });
  } else if (pending) {
    const pd = pending as Pending;
    if (pd.signal.plan) {
      openTrade = {
        record: {
          id: tradeId + 1, side: pd.side, strategy: pd.signal.strategy === 'none' ? 'trend' : pd.signal.strategy,
          regime: pd.signal.regime, score: pd.signal.score, early: pd.signal.early,
          signalBar: pd.signal.bar, entryBar: pd.entryBar, exitBar: pd.entryBar,
          entry: pd.signal.plan.entry, stopLoss: pd.signal.plan.stopLoss, tp: pd.signal.plan.tp,
          qty: pd.signal.money?.quantity ?? 0, fills: [], tpHit: [false, false, false],
          pnl: 0, fees: 0, rMultiple: 0, holdingBars: 0, finalStatus: 'PENDING_ENTRY', open: true,
        },
        status: 'PENDING_ENTRY', stop: pd.signal.plan.stopLoss,
        remainingQty: pd.signal.money?.quantity ?? 0, unrealized: 0,
        money: pd.signal.money, plan: pd.signal.plan,
      };
    }
  }

  // ── Son şamın alert-ləri ──
  const lastTime = s.openTime[lastI];
  for (const sig of signals.filter(x => x.bar === lastI)) {
    lastBarAlerts.push({
      type: sig.kind,
      side: sig.side,
      text: '',
      key: `sig:${lastTime}:${sig.kind}${sig.forming ? ':fast' : ''}`,
    });
  }
  for (const ev of tradeEvents.filter(x => x.bar === lastI)) {
    lastBarAlerts.push({ type: ev.type, side: ev.side, text: '', key: `trade:${ev.tradeId}:${ev.type}` });
  }
  if (lastI >= 1 && s.stDir[lastI] !== s.stDir[lastI - 1] && s.stDir[lastI - 1] !== 0 && !lastForming) {
    lastBarAlerts.push({
      type: 'TREND_CHANGE',
      side: s.stDir[lastI] === 1 ? 'long' : 'short',
      text: `Trend dəyişdi (Supertrend ${s.stDir[lastI] === 1 ? '▲' : '▼'})`,
      key: `trend:${lastTime}`,
    });
  }

  // ── Latency ──
  const perIndicator = [...latencyAgg.entries()]
    .map(([label, v]) => ({ label, avgLead: v.sum / v.count, count: v.count }))
    .sort((x, y) => y.avgLead - x.avgLead);
  const lastSig = signals.length ? signals[signals.length - 1] : null;
  const latency: LatencyStats = {
    avgDelay: delayCount ? delaySum / delayCount : 0,
    currentDelay: lastSig && lastSig.bar >= lastI - 2 ? lastSig.delay : null,
    fastest: perIndicator[0]?.label ?? null,
    slowest: perIndicator.length ? perIndicator[perIndicator.length - 1].label : null,
    perIndicator,
    avgSync: delayCount ? syncSum / delayCount : 0,
  };

  const closedTrades = trades.filter(t => !t.open);
  const stats = input.light ? null : computeStats(closedTrades, cfg.balance);
  const split = input.light ? null : splitStats(closedTrades, n, cfg.balance);

  return {
    ok: lastState !== null,
    reason: lastState ? undefined : 'ATR hesablana bilmədi',
    tf, bars: n,
    firstTime: s.openTime[0], lastTime,
    barMs: TF_MS[tf],
    state: lastState, signals, trades, openTrade, tradeEvents, lastBarAlerts,
    stats, split, latency, longScores, shortScores, htfUsed: htfTfs,
  };
}

function indicatorStatus(s: Series, i: number): IndicatorStatus[] {
  const b = (x: number): 1 | -1 | 0 => (!isNum(x) || x === 0 ? 0 : x > 0 ? 1 : -1);
  const rsiBias = (v: number): 1 | -1 | 0 => (!isNum(v) ? 0 : v < 30 ? 1 : v > 70 ? -1 : v >= 50 ? 1 : -1);
  return [
    { key: 'rsi', label: 'RSI 14', value: fmt(s.rsi[i], 1), bias: rsiBias(s.rsi[i]) },
    { key: 'stoch', label: 'Stoch RSI 8/10/3/3', value: `K ${fmt(s.stochK[i], 0)} · D ${fmt(s.stochD[i], 0)}`, bias: b(s.stochK[i] - s.stochD[i]) },
    { key: 'cci', label: 'CCI 25 (±90)', value: `${fmt(s.cci[i], 0)} · MA ${fmt(s.cciMa[i], 0)}`, bias: b(s.cci[i] - s.cciMa[i]) },
    { key: 'macd', label: 'MACD 12/26/9', value: `H ${fmtSmall(s.macdHist[i])}`, bias: b(s.macdHist[i]) },
    { key: 'trix', label: 'TRIX 18', value: fmt(s.trix[i], 2), bias: b(s.trix[i] - s.trixSignal[i]) },
    { key: 'tsi', label: 'TSI 25/13', value: `${fmt(s.tsi[i], 1)} · S ${fmt(s.tsiSignal[i], 1)}`, bias: b(s.tsi[i] - s.tsiSignal[i]) },
    { key: 'adx', label: 'ADX / DMI', value: `${fmt(s.adx[i], 0)} · +${fmt(s.diPlus[i], 0)}/−${fmt(s.diMinus[i], 0)}`, bias: isNum(s.adx[i]) && s.adx[i] >= 18 ? b(s.diPlus[i] - s.diMinus[i]) : 0 },
    { key: 'obv', label: 'OBV', value: s.hasVolume ? (s.obv[i] > s.obvEma[i] ? 'EMA20 üstündə' : 'EMA20 altında') : 'həcm yoxdur', bias: s.hasVolume ? b(s.obv[i] - s.obvEma[i]) : 0 },
    { key: 'rvol', label: 'Relative Volume', value: s.hasVolume ? `${fmt(s.rvol[i], 2)}×` : '—', bias: 0 },
    { key: 'st', label: 'Supertrend 10/3', value: fmtSmall(s.stLine[i]), bias: (s.stDir[i] as 1 | -1 | 0) },
    { key: 'ema', label: 'EMA 3/5', value: `${fmtSmall(s.emaFast[i])} / ${fmtSmall(s.emaSlow[i])}`, bias: b(s.emaFast[i] - s.emaSlow[i]) },
    {
      key: 'kc', label: 'Keltner 20/2',
      value: s.close[i] > s.kcUpper[i] ? 'Üst bandın üstündə' : s.close[i] < s.kcLower[i] ? 'Alt bandın altında' : 'Kanal daxilində',
      bias: b(s.close[i] - s.kcMid[i]),
    },
  ];
}

function fmtSmall(v: number): string {
  if (!isNum(v)) return '—';
  const abs = Math.abs(v);
  if (abs >= 1000) return v.toFixed(1);
  if (abs >= 1) return v.toFixed(3);
  return v.toPrecision(4);
}

export type { RegimeFlag };
