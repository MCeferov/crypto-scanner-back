/**
 * Mühərrik parametrləri (User Settings Panel) — ilkin dəyərlər Balanced
 * rejim üçündür. Adaptiv dəyişən hər parametrin istifadəçinin təyin etdiyi
 * [min, max] sərhədi var; mühərrik heç vaxt bu sərhədlərdən çıxmır.
 */

import type { GroupKey, StrategyKind } from './types';

export type ExecutionMode = 'aggressive' | 'balanced' | 'conservative';
/** SAFE = yalnız bağlanmış şam; FAST = formalaşan şam da (geri çəkilə bilər) */
export type RepaintMode = 'safe' | 'fast';
export type SignalMode = 'both' | 'confirmed' | 'early';
export type StrategyChoice = 'auto' | StrategyKind;
export type MarketType = 'spot' | 'futures';
export type SizeMode = 'risk' | 'fixed';
export type TrailingMode = 'off' | 'atr' | 'structure';

export type AlertType =
  | 'EARLY_LONG' | 'CONFIRMED_LONG' | 'EARLY_SHORT' | 'CONFIRMED_SHORT'
  | 'TP1_HIT' | 'TP2_HIT' | 'TP3_HIT' | 'STOP_LOSS_HIT' | 'BREAK_EVEN'
  | 'TRAILING_STOP' | 'TREND_CHANGE' | 'REGIME_CHANGE';

export const ALERT_TYPES: AlertType[] = [
  'EARLY_LONG', 'CONFIRMED_LONG', 'EARLY_SHORT', 'CONFIRMED_SHORT',
  'TP1_HIT', 'TP2_HIT', 'TP3_HIT', 'STOP_LOSS_HIT', 'BREAK_EVEN',
  'TRAILING_STOP', 'TREND_CHANGE', 'REGIME_CHANGE',
];

export interface EngineSettings {
  execMode: ExecutionMode;
  repaintMode: RepaintMode;
  signalMode: SignalMode;
  strategy: StrategyChoice;

  /** Minimum CONFIRMED balı (baza) və adaptiv sərhədləri */
  minScore: number;
  minScoreMin: number;
  minScoreMax: number;
  /** EARLY siqnal üçün baza həddən nə qədər aşağı icazə verilir */
  earlyOffset: number;

  /** Sinxronizasiya pəncərəsi (şam) — baza və adaptiv sərhədlər */
  syncWindow: number;
  syncWindowMin: number;
  syncWindowMax: number;

  /** SL üçün ATR vuruğu — baza və adaptiv sərhədlər */
  atrMult: number;
  atrMultMin: number;
  atrMultMax: number;

  tpRatios: [number, number, number];
  /** Partial TP: hər hədəfdə bağlanan pay (cəmi 1) */
  tpSplit: [number, number, number];
  partialTp: boolean;
  minRR: number;
  breakEvenAfterTp1: boolean;
  trailing: TrailingMode;
  trailAtrMult: number;
  cooldownBars: number;

  adaptive: boolean;
  useMtf: boolean;
  /** İstifadəçi qrup çəkiləri (rejim/strategiya vuruqları bunun üzərinə gəlir) */
  weights: Record<GroupKey, number>;

  /** Money management */
  balance: number;
  riskPct: number;
  leverage: number;
  /** Bir tərəf üçün komissiya, % */
  feePct: number;
  /** Bazar əmrləri üçün sürüşmə, % */
  slippagePct: number;
  marketType: MarketType;
  sizeMode: SizeMode;
  fixedNotional: number;

  /** Manual xəbər filtri — avtomatik xəbər aşkarlanması YOXDUR */
  newsBlock: boolean;

  alertsEnabled: boolean;
  browserNotifications: boolean;
  alertTypes: Record<AlertType, boolean>;

  panelSide: 'right' | 'left';
  compact: boolean;
  /** Siqnalları və açıq əməliyyatın Entry/SL/TP xətlərini qrafikdə göstər */
  chartMarkers: boolean;
}

const DEFAULT_WEIGHTS: Record<GroupKey, number> = {
  trend: 1.2,
  momentum: 1.1,
  volume: 0.8,
  priceAction: 0.9,
  structure: 1.0,
  volatility: 0.6,
  mtf: 1.0,
  sr: 0.9,
};

export const DEFAULT_SETTINGS: EngineSettings = {
  execMode: 'balanced',
  repaintMode: 'safe',
  signalMode: 'both',
  strategy: 'auto',

  minScore: 65,
  minScoreMin: 55,
  minScoreMax: 85,
  earlyOffset: 10,

  syncWindow: 3,
  syncWindowMin: 2,
  syncWindowMax: 6,

  atrMult: 1.5,
  atrMultMin: 1.0,
  atrMultMax: 3.0,

  tpRatios: [1, 2, 3],
  tpSplit: [0.4, 0.3, 0.3],
  partialTp: true,
  minRR: 1.2,
  breakEvenAfterTp1: true,
  trailing: 'atr',
  trailAtrMult: 2,
  cooldownBars: 3,

  adaptive: true,
  useMtf: true,
  weights: DEFAULT_WEIGHTS,

  balance: 1000,
  riskPct: 1,
  leverage: 1,
  feePct: 0.1,
  slippagePct: 0.05,
  marketType: 'spot',
  sizeMode: 'risk',
  fixedNotional: 100,

  newsBlock: false,

  alertsEnabled: true,
  browserNotifications: false,
  alertTypes: Object.fromEntries(
    ['EARLY_LONG', 'CONFIRMED_LONG', 'EARLY_SHORT', 'CONFIRMED_SHORT',
      'TP1_HIT', 'TP2_HIT', 'TP3_HIT', 'STOP_LOSS_HIT', 'BREAK_EVEN',
      'TRAILING_STOP', 'TREND_CHANGE', 'REGIME_CHANGE'].map(k => [k, true]),
  ) as Record<AlertType, boolean>,

  panelSide: 'right',
  compact: false,
  chartMarkers: true,
};

/** Execution rejim presetləri — yalnız siqnal sərtliyini dəyişir */
export const EXEC_PRESETS: Record<ExecutionMode, Partial<EngineSettings>> = {
  aggressive: { minScore: 58, minScoreMin: 50, earlyOffset: 14, syncWindow: 4, cooldownBars: 1 },
  balanced: { minScore: 65, minScoreMin: 55, earlyOffset: 10, syncWindow: 3, cooldownBars: 3 },
  conservative: { minScore: 72, minScoreMin: 62, earlyOffset: 6, syncWindow: 2, cooldownBars: 5 },
};

export function applyExecPreset(s: EngineSettings, mode: ExecutionMode): EngineSettings {
  return { ...s, ...EXEC_PRESETS[mode], execMode: mode };
}

const clampN = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * İstifadəçi girişini təhlükəsiz dəyərlərə salır — mənfi risk, sıfır balans,
 * min>max sərhəd kimi səhvlər mühərriki səssizcə pozmasın.
 */
export function sanitizeSettings(raw: Partial<EngineSettings>): EngineSettings {
  const s: EngineSettings = {
    ...DEFAULT_SETTINGS,
    ...raw,
    weights: { ...DEFAULT_WEIGHTS, ...(raw.weights ?? {}) },
    alertTypes: { ...DEFAULT_SETTINGS.alertTypes, ...(raw.alertTypes ?? {}) },
  };
  s.chartMarkers = s.chartMarkers !== false;
  s.minScoreMin = clampN(s.minScoreMin, 40, 95);
  s.minScoreMax = clampN(Math.max(s.minScoreMax, s.minScoreMin), s.minScoreMin, 100);
  s.minScore = clampN(s.minScore, s.minScoreMin, s.minScoreMax);
  s.earlyOffset = clampN(s.earlyOffset, 0, 25);
  s.syncWindowMin = clampN(Math.round(s.syncWindowMin), 1, 10);
  s.syncWindowMax = clampN(Math.round(Math.max(s.syncWindowMax, s.syncWindowMin)), s.syncWindowMin, 12);
  s.syncWindow = clampN(Math.round(s.syncWindow), s.syncWindowMin, s.syncWindowMax);
  s.atrMultMin = clampN(s.atrMultMin, 0.3, 5);
  s.atrMultMax = clampN(Math.max(s.atrMultMax, s.atrMultMin), s.atrMultMin, 8);
  s.atrMult = clampN(s.atrMult, s.atrMultMin, s.atrMultMax);
  const r = s.tpRatios.map(v => clampN(Number(v) || 1, 0.2, 20)).sort((a, b) => a - b);
  s.tpRatios = [r[0], r[1], r[2]];
  const sp = s.tpSplit.map(v => Math.max(0, Number(v) || 0));
  const tot = sp[0] + sp[1] + sp[2];
  s.tpSplit = tot > 0 ? [sp[0] / tot, sp[1] / tot, sp[2] / tot] : [0.4, 0.3, 0.3];
  s.minRR = clampN(s.minRR, 0, 10);
  s.trailAtrMult = clampN(s.trailAtrMult, 0.5, 10);
  s.cooldownBars = clampN(Math.round(s.cooldownBars), 0, 50);
  s.balance = Math.max(1, Number(s.balance) || 1);
  s.riskPct = clampN(s.riskPct, 0.01, 100);
  s.leverage = clampN(Math.round(s.leverage), 1, 125);
  s.feePct = clampN(s.feePct, 0, 5);
  s.slippagePct = clampN(s.slippagePct, 0, 5);
  s.fixedNotional = Math.max(1, Number(s.fixedNotional) || 1);
  for (const k of Object.keys(s.weights) as GroupKey[]) {
    s.weights[k] = clampN(Number(s.weights[k]) || 0, 0, 3);
  }
  // Spot ticarətdə leverage yoxdur — istifadəçi səhvən 10x yazsa belə 1x
  if (s.marketType === 'spot') s.leverage = 1;
  return s;
}

const STORAGE_KEY = 'engine:settings:v1';

export function loadSettings(): EngineSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    return sanitizeSettings(JSON.parse(raw) as Partial<EngineSettings>);
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(s: EngineSettings): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); } catch { /* ignore */ }
}
