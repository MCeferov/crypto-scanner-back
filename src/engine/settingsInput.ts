import { createHash } from "node:crypto";
import { z } from "zod";
import {
  applyExecPreset,
  DEFAULT_SETTINGS,
  sanitizeSettings,
  type EngineSettings,
  type ExecutionMode,
} from "./core/indicators/engine/settings.js";

/**
 * API-dən gələn parametrlər üçün qapı. Ortaq `sanitizeSettings` dəyərləri
 * sıxışdırır (clamp), amma TİPLƏRİ yoxlamır — brauzerin öz localStorage-ı üçün
 * yazılıb. İnternetdən gələn `{"tpRatios":"x"}` onu partladardı (500), naməlum
 * enum isə səssizcə qəribə davranış yaradardı. Ona görə əvvəl burada tip və
 * enum yoxlanır, sonra eyni `sanitizeSettings` tətbiq olunur — frontend ilə
 * eyni son dəyərlər.
 *
 * Yalnız hesablamaya təsir edən sahələr qəbul olunur; UI sahələri (panelSide,
 * alertlər, bildirişlər...) atılır və nəticəyə təsir etmir.
 */
const num = z.number().finite();
const triple = z.tuple([num, num, num]);

export const engineSettingsInput = z
  .object({
    execMode: z.enum(["aggressive", "balanced", "conservative"]),
    signalMode: z.enum(["both", "confirmed", "early"]),
    strategy: z.enum(["auto", "trend", "reversal", "breakout"]),
    minScore: num,
    minScoreMin: num,
    minScoreMax: num,
    earlyOffset: num,
    syncWindow: num,
    syncWindowMin: num,
    syncWindowMax: num,
    atrMult: num,
    atrMultMin: num,
    atrMultMax: num,
    tpRatios: triple,
    tpSplit: triple,
    partialTp: z.boolean(),
    minRR: num,
    breakEvenAfterTp1: z.boolean(),
    trailing: z.enum(["off", "atr", "structure"]),
    trailAtrMult: num,
    cooldownBars: num,
    adaptive: z.boolean(),
    useMtf: z.boolean(),
    weights: z
      .object({
        trend: num,
        momentum: num,
        volume: num,
        priceAction: num,
        structure: num,
        volatility: num,
        mtf: num,
        sr: num,
      })
      .partial()
      .strict(),
    balance: num,
    riskPct: num,
    leverage: num,
    feePct: num,
    slippagePct: num,
    marketType: z.enum(["spot", "futures"]),
    sizeMode: z.enum(["risk", "fixed"]),
    fixedNotional: num,
    newsBlock: z.boolean(),
  })
  .partial();

export type EngineSettingsInput = z.infer<typeof engineSettingsInput>;

/** Hesablamaya təsir etməyən sahələr — keş açarı sabit qalsın deyə default-a qaytarılır */
const UI_ONLY: (keyof EngineSettings)[] = [
  "alertsEnabled",
  "browserNotifications",
  "alertTypes",
  "panelSide",
  "compact",
  "chartMarkers",
];

/**
 * Sıra frontend-dəki kimidir: default → (istəyə görə) icra rejimi preset-i →
 * istifadəçi dəyərləri → sanitizeSettings. repaintMode həmişə "safe": bu
 * endpoint yalnız təsdiqlənmiş şamlarla işləyir.
 */
export function resolveEngineSettings(input: EngineSettingsInput, preset?: ExecutionMode): EngineSettings {
  const base: EngineSettings = preset ? applyExecPreset(DEFAULT_SETTINGS, preset) : DEFAULT_SETTINGS;
  const merged = sanitizeSettings({ ...base, ...input, weights: { ...base.weights, ...(input.weights ?? {}) } });
  const out: EngineSettings = { ...merged, repaintMode: "safe" };
  for (const k of UI_ONLY) (out as unknown as Record<string, unknown>)[k] = DEFAULT_SETTINGS[k];
  return out;
}

/** Keş açarı üçün yalnız hesablama sahələri, sabit açar sırası ilə */
export function settingsKey(s: EngineSettings): string {
  const pick: Record<string, unknown> = {};
  for (const k of Object.keys(s).sort()) {
    if ((UI_ONLY as string[]).includes(k)) continue;
    const v = (s as unknown as Record<string, unknown>)[k];
    pick[k] = k === "weights" ? Object.fromEntries(Object.entries(v as object).sort()) : v;
  }
  return JSON.stringify(pick);
}

// ── Saxlama (Mərhələ 4) ──

const ALERT_TYPE_KEYS = [
  "EARLY_LONG", "CONFIRMED_LONG", "EARLY_SHORT", "CONFIRMED_SHORT",
  "TP1_HIT", "TP2_HIT", "TP3_HIT", "STOP_LOSS_HIT", "BREAK_EVEN",
  "TRAILING_STOP", "TREND_CHANGE", "REGIME_CHANGE",
] as const;

/**
 * İstifadəçi profilini saxlamaq üçün: hesablama sahələri + UI sahələri
 * (panel tərəfi, alert seçimləri, SAFE/FAST) — cihazlar arası eyni görünüş.
 * Naməlum açarlar atılır; tiplər yoxlanır; dəyərləri yenə ortaq
 * sanitizeSettings sıxışdırır.
 */
export const storedSettingsInput = engineSettingsInput.extend({
  repaintMode: z.enum(["safe", "fast"]).optional(),
  alertsEnabled: z.boolean().optional(),
  browserNotifications: z.boolean().optional(),
  alertTypes: z.object(Object.fromEntries(ALERT_TYPE_KEYS.map((k) => [k, z.boolean()]))).partial().strict().optional(),
  panelSide: z.enum(["right", "left"]).optional(),
  compact: z.boolean().optional(),
  chartMarkers: z.boolean().optional(),
});
export type StoredSettingsInput = z.infer<typeof storedSettingsInput>;

export const PRESET_NAMES = ["aggressive", "balanced", "conservative", "custom"] as const;
export type PresetName = (typeof PRESET_NAMES)[number];

/** Saxlanacaq TAM obyekt (UI sahələri də daxil) — frontend store-unun formatı */
export function sanitizeStoredSettings(input: StoredSettingsInput): EngineSettings {
  return sanitizeSettings({
    ...DEFAULT_SETTINGS,
    ...input,
    weights: { ...DEFAULT_SETTINGS.weights, ...(input.weights ?? {}) },
    alertTypes: { ...DEFAULT_SETTINGS.alertTypes, ...(input.alertTypes ?? {}) },
  } as Partial<EngineSettings>);
}

/** Saxlanmış (tam) profildən server hesablaması üçün parametrlər */
export function calcSettingsFromStored(stored: EngineSettings): EngineSettings {
  return resolveEngineSettings(stored as unknown as EngineSettingsInput);
}

/**
 * Hesablama parametrlərinin tam SHA-256 imzası. Eyni imza = eyni nəticə
 * (eyni data üçün). SignalLog-un təkrar açarı və "mənim siqnallarım" filtri.
 */
export function settingsHash(calc: EngineSettings): string {
  return createHash("sha256").update(settingsKey(calc)).digest("hex");
}
