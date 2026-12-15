/**
 * Stop Loss / Take Profit Engine + Money Management.
 *
 * SL: struktur (son swing və ən yaxın dəstək/müqavimət) ATR tamponu ilə;
 *     struktur səviyyəsi çox yaxın (<0.5 ATR) və ya çox uzaqdırsa (>3.5 ATR)
 *     ATR stopuna keçilir.
 * TP: R vuruqları (1R/2R/3R baza), əks tərəfdəki yaxın S/R səviyyəsi hədəfi
 *     kəsirsə hədəf səviyyənin bir az qabağına çəkilir və R:R yenidən
 *     hesablanır (zəif R:R keyfiyyət filtrində siqnalı bloklayır).
 *
 * Money management-də risk BALANSIN faizi kimi hesablanır və leverage riski
 * DƏYİŞMİR — leverage yalnız tələb olunan marjanı azaldır. Ona görə də
 * leverage artırmaq "risk azaldı" kimi görünə bilməz; əksinə likvidasiya
 * qiyməti SL-dən əvvəl gəlirsə plan bloklanır.
 */

import type { Side } from './types';
import type { EngineSettings } from './settings';

export interface TradePlan {
  side: Side;
  entry: number;
  stopLoss: number;
  tp: [number, number, number];
  /** Hər TP üçün brüt R:R */
  rr: [number, number, number];
  risk: number;
  slSource: 'structure' | 'atr';
  /** TP-ni kəsən S/R səviyyəsi varsa izah */
  notes: string[];
  /** Çəkili R:R minimumdan aşağıdır (yaxın S/R hədəfi kəsir) */
  rrTooLow: boolean;
  /** Partial TP paylarına görə çəkili R:R */
  plannedRr: number;
  /** Qarşıdakı S/R nəzərə alınmaqla çəkili R:R */
  effectiveRr: number;
}

export function buildPlan(input: {
  side: Side;
  entry: number;
  atr: number;
  atrMult: number;
  swingHigh: number;
  swingLow: number;
  support: number;
  resistance: number;
  /** Əks tərəfdəki bütün məlum səviyyələr (TP uyğunlaşdırması üçün) */
  levelsHigh: number[];
  levelsLow: number[];
  settings: EngineSettings;
}): TradePlan | null {
  const { side, entry, atr, atrMult, settings } = input;
  if (!(entry > 0) || !(atr > 0)) return null;
  const dir = side === 'long' ? 1 : -1;
  const notes: string[] = [];

  const atrStop = entry - dir * atrMult * atr;
  const structCandidates = side === 'long'
    ? [input.swingLow, input.support].filter(v => Number.isFinite(v) && v < entry)
    : [input.swingHigh, input.resistance].filter(v => Number.isFinite(v) && v > entry);

  let stopLoss = atrStop;
  let slSource: TradePlan['slSource'] = 'atr';
  if (structCandidates.length) {
    // Girişə ən yaxın struktur səviyyəsi + 0.2 ATR tampon
    const lvl = side === 'long' ? Math.max(...structCandidates) : Math.min(...structCandidates);
    const structStop = lvl - dir * 0.2 * atr;
    const dist = Math.abs(entry - structStop);
    if (dist >= 0.5 * atr && dist <= 3.5 * atr) {
      stopLoss = structStop;
      slSource = 'structure';
    } else if (dist < 0.5 * atr) {
      notes.push('Struktur səviyyəsi çox yaxındır — ATR stop istifadə olundu');
    } else {
      notes.push('Struktur səviyyəsi çox uzaqdır — ATR stop istifadə olundu');
    }
  }

  const risk = Math.abs(entry - stopLoss);
  if (!(risk > 0)) return null;

  const ratios = settings.tpRatios;
  const raw = ratios.map(r => entry + dir * r * risk) as [number, number, number];

  // Əks tərəfdəki səviyyələr (long üçün girişdən yuxarı müqavimətlər)
  const opp = side === 'long'
    ? input.levelsHigh.filter(v => v > entry + 0.05 * atr).sort((a, b) => a - b)
    : input.levelsLow.filter(v => v < entry - 0.05 * atr).sort((a, b) => b - a);

  const tp = [...raw] as [number, number, number];
  for (let k = 0; k < 3; k++) {
    const blocker = opp.find(l => (side === 'long' ? l < raw[k] : l > raw[k]));
    if (blocker === undefined) continue;
    const adjusted = blocker - dir * 0.1 * atr;
    const adjR = Math.abs(adjusted - entry) / risk;
    // Hədəfi yalnız mənalı qalırsa yaxınlaşdır; əks halda R hədəfi saxlanır,
    // amma qarşıdakı səviyyə qeyd olunur.
    if (adjR >= ratios[k] * 0.7 && (k === 0 || Math.abs(adjusted - entry) > Math.abs(tp[k - 1] - entry))) {
      tp[k] = adjusted;
      notes.push(`TP${k + 1} ${side === 'long' ? 'müqavimət' : 'dəstək'} səviyyəsinin qabağına çəkildi`);
    } else if (k === 0) {
      notes.push(`Qarşıda yaxın ${side === 'long' ? 'müqavimət' : 'dəstək'}: ${blocker.toPrecision(6)} (${(Math.abs(blocker - entry) / risk).toFixed(2)}R)`);
    }
  }

  const rr = tp.map(t => Math.abs(t - entry) / risk) as [number, number, number];
  const split = settings.partialTp ? settings.tpSplit : [0, 1, 0];
  // Çəkili plan R:R — partial TP paylarına görə; TP-dən əvvəl qırılmamış
  // səviyyə varsa həmin hədəfin mükafatı o səviyyə ilə məhdudlaşdırılır.
  const firstBlock = opp[0];
  const blockR = firstBlock !== undefined ? Math.abs(firstBlock - entry) / risk : Infinity;
  const plannedRr = split[0] * rr[0] + split[1] * rr[1] + split[2] * rr[2];
  const effectiveRr = split[0] * Math.min(rr[0], blockR)
    + split[1] * Math.min(rr[1], blockR)
    + split[2] * Math.min(rr[2], blockR);
  const rrTooLow = effectiveRr < settings.minRR;

  return { side, entry, stopLoss, tp, rr, risk, slSource, notes, rrTooLow, plannedRr, effectiveRr };
}

export interface MoneyPlan {
  riskAmount: number;
  quantity: number;
  notional: number;
  requiredMargin: number;
  /** Notional / balans — real ekspozisiya (leverage-dən asılı olmayaraq) */
  exposure: number;
  entryFee: number;
  tpNet: [number, number, number];
  /** Partial TP ilə bütün hədəflər vurulsa ümumi xalis gəlir */
  fullTargetNet: number;
  slNetLoss: number;
  totalFeesAtSl: number;
  /** Faktiki risk (SL-də xalis itki / balans) */
  actualRiskPct: number;
  netRr: [number, number, number];
  liquidationPrice: number | null;
  warnings: string[];
  blocked: boolean;
}

const MAINT_MARGIN = 0.005;

export function computeMoney(plan: TradePlan, s: EngineSettings): MoneyPlan {
  const fee = s.feePct / 100;
  const slip = s.slippagePct / 100;
  const { entry, stopLoss, side } = plan;
  const dir = side === 'long' ? 1 : -1;
  const warnings: string[] = [];
  let blocked = false;

  // Giriş və SL bazar əmridir (sürüşmə var); TP limit əmridir (sürüşmə yox)
  const entryFill = entry * (1 + dir * slip);
  const slFill = stopLoss * (1 - dir * slip);
  const perUnitLoss = Math.abs(entryFill - slFill) + entryFill * fee + slFill * fee;

  const riskAmount = s.balance * (s.riskPct / 100);
  let quantity = s.sizeMode === 'fixed'
    ? s.fixedNotional / entryFill
    : perUnitLoss > 0 ? riskAmount / perUnitLoss : 0;

  const lev = s.marketType === 'futures' ? s.leverage : 1;
  const maxNotional = s.balance * lev;
  if (quantity * entryFill > maxNotional) {
    quantity = maxNotional / entryFill;
    warnings.push(s.marketType === 'spot'
      ? 'Balans kifayət etmir — mövqe balansla məhdudlaşdırıldı (faktiki risk azaldı)'
      : 'Marja kifayət etmir — mövqe leverage limitinə endirildi');
  }

  const notional = quantity * entryFill;
  const requiredMargin = notional / lev;
  const exposure = notional / s.balance;
  const entryFee = notional * fee;

  // TPk xalis: bütün mövqe TPk-da bağlansa (giriş + çıxış komissiyası çıxılmaqla)
  const tpNet = plan.tp.map(t => quantity * dir * (t - entryFill) - entryFee - quantity * t * fee) as [number, number, number];

  const split = s.partialTp ? s.tpSplit : [0, 1, 0];
  let fullTargetNet = -entryFee;
  for (let k = 0; k < 3; k++) {
    const q = quantity * split[k];
    fullTargetNet += q * dir * (plan.tp[k] - entryFill) - q * plan.tp[k] * fee;
  }

  const slExitFee = quantity * slFill * fee;
  const slNetLoss = quantity * Math.abs(entryFill - slFill) + entryFee + slExitFee;
  const totalFeesAtSl = entryFee + slExitFee;
  const actualRiskPct = (slNetLoss / s.balance) * 100;
  const netRr = tpNet.map(v => (slNetLoss > 0 ? v / slNetLoss : 0)) as [number, number, number];

  let liquidationPrice: number | null = null;
  if (s.marketType === 'futures' && lev > 1) {
    // İzolə marja üçün sadələşdirilmiş təxmin (birja düsturu fərqlənə bilər)
    liquidationPrice = side === 'long'
      ? entryFill * (1 - 1 / lev + MAINT_MARGIN)
      : entryFill * (1 + 1 / lev - MAINT_MARGIN);
    const slBeyondLiq = side === 'long' ? stopLoss <= liquidationPrice : stopLoss >= liquidationPrice;
    if (slBeyondLiq) {
      warnings.push('Likvidasiya qiyməti SL-dən əvvəl gəlir — leverage çox yüksəkdir, plan bloklandı');
      blocked = true;
    }
  }

  if (exposure > 3) warnings.push(`Ekspozisiya balansın ${exposure.toFixed(1)}×-dir — kiçik qiymət hərəkəti böyük nəticə verir`);
  if (actualRiskPct > 5) warnings.push(`Bir əməliyyatda risk ${actualRiskPct.toFixed(1)}% — yüksəkdir`);
  if (netRr[0] < 0.5) warnings.push('Komissiya/sürüşmədən sonra TP1 xalis R:R çox aşağıdır');

  return {
    riskAmount, quantity, notional, requiredMargin, exposure, entryFee,
    tpNet, fullTargetNet, slNetLoss, totalFeesAtSl, actualRiskPct, netRr,
    liquidationPrice, warnings, blocked,
  };
}
