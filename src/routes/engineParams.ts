import type { Request } from "express";
import { prisma } from "../db/prisma.js";
import { calcSettingsFromStored, engineSettingsInput, resolveEngineSettings } from "../engine/settingsInput.js";
import { getProfile } from "../engine/persistence/settingsStore.js";
import type { EngineSettings, ExecutionMode } from "../engine/core/indicators/engine/settings.js";

/** Engine route-larının ortaq parametr yoxlaması (analyze, stream, summary, backtest, alerts) */

const SYMBOL_RE = /^[A-Z0-9]{2,20}$/;
export const MAX_SETTINGS_CHARS = 4000;
export const PRESETS = new Set<ExecutionMode>(["aggressive", "balanced", "conservative"]);

export type Parsed<T> = { ok: true; value: T } | { ok: false; status?: number; body: Record<string, unknown> };

export function normalizeSymbol(raw: unknown): string | null {
  let symbol = String(raw ?? "").toUpperCase();
  if (!SYMBOL_RE.test(symbol)) return null;
  if (!symbol.endsWith("USDT")) symbol = `${symbol}USDT`;
  return symbol.length <= 20 ? symbol : null;
}

/**
 * preset / settings / profile=me — /analyze, /stream, /summary üçün eyni.
 * profile=me: daxil olmuş istifadəçinin SAXLANMIŞ profili (cihazlar arası);
 * preset/settings parametrləri onda nəzərə alınmır.
 */
export async function resolveSettingsQuery(
  req: Request,
): Promise<Parsed<{ settings: EngineSettings; profile?: { preset: string; userId: string | null } }>> {
  if (req.query.profile === "me") {
    if (!req.user) return { ok: false, status: 401, body: { error: "Authentication required for profile=me" } };
    const p = await getProfile(prisma, req.user.userId);
    return { ok: true, value: { settings: calcSettingsFromStored(p.settings), profile: { preset: p.preset, userId: req.user.userId } } };
  }

  const presetRaw = req.query.preset;
  let preset: ExecutionMode | undefined;
  if (presetRaw !== undefined) {
    if (typeof presetRaw !== "string" || !PRESETS.has(presetRaw as ExecutionMode)) {
      return { ok: false, body: { error: "preset must be aggressive, balanced or conservative" } };
    }
    preset = presetRaw as ExecutionMode;
  }

  let input = {};
  if (req.query.settings !== undefined) {
    const raw = req.query.settings;
    if (typeof raw !== "string" || raw.length > MAX_SETTINGS_CHARS) {
      return { ok: false, body: { error: "settings must be a JSON object string" } };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, body: { error: "settings is not valid JSON" } };
    }
    const check = engineSettingsInput.safeParse(parsed);
    if (!check.success) {
      return {
        ok: false,
        body: {
          error: "invalid settings",
          issues: check.error.issues.slice(0, 10).map((i) => ({ path: i.path.join("."), message: i.message })),
        },
      };
    }
    input = check.data;
  }
  return { ok: true, value: { settings: resolveEngineSettings(input, preset) } };
}

