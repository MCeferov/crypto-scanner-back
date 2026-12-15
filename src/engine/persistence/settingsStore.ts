import type { Prisma, PrismaClient } from "@prisma/client";
import { DEFAULT_SETTINGS, type EngineSettings } from "../core/indicators/engine/settings.js";
import { sanitizeStoredSettings, storedSettingsInput, type PresetName } from "../settingsInput.js";

/**
 * İstifadəçi Engine profili (Mərhələ 4). Hər istifadəçiyə bir sətir.
 * Yazanda və OXUYANDA ortaq sanitizeSettings-dən keçir: DB-də köhnə versiyada
 * saxlanmış (və ya əl ilə dəyişdirilmiş) JSON da həmişə etibarlı obyektə çevrilir.
 */

export interface StoredProfile {
  exists: boolean;
  preset: PresetName;
  settings: EngineSettings;
  version: number;
  updatedAt: string | null;
}

export class SettingsConflictError extends Error {
  constructor(readonly current: StoredProfile) {
    super("Settings were changed elsewhere");
    this.name = "SettingsConflictError";
  }
}

type Db = Pick<PrismaClient, "engineSettings">;

function fromRow(row: { preset: string; settings: Prisma.JsonValue; version: number; updatedAt: Date }): StoredProfile {
  const parsed = storedSettingsInput.safeParse(row.settings);
  return {
    exists: true,
    preset: (["aggressive", "balanced", "conservative", "custom"].includes(row.preset) ? row.preset : "custom") as PresetName,
    // Sxemə uymayan köhnə JSON — default-a düşür, amma xəta vermir
    settings: sanitizeStoredSettings(parsed.success ? parsed.data : {}),
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function defaultProfile(): StoredProfile {
  return { exists: false, preset: "balanced", settings: DEFAULT_SETTINGS, version: 0, updatedAt: null };
}

export async function getProfile(db: Db, userId: string): Promise<StoredProfile> {
  const row = await db.engineSettings.findUnique({ where: { userId } });
  return row ? fromRow(row) : defaultProfile();
}

/**
 * Yaz (upsert). `expectedVersion` verilibsə optimistik kilid: başqa cihaz
 * arada yazıbsa SettingsConflictError (cari vəziyyət ilə) — 409.
 * 0 = "hələ profil yoxdur" gözləntisi.
 */
export async function putProfile(
  db: Db,
  userId: string,
  preset: PresetName,
  settings: EngineSettings,
  expectedVersion?: number,
): Promise<StoredProfile> {
  const json = settings as unknown as Prisma.InputJsonValue;
  if (expectedVersion === undefined) {
    const row = await db.engineSettings.upsert({
      where: { userId },
      create: { userId, preset, settings: json },
      update: { preset, settings: json, version: { increment: 1 } },
    });
    return fromRow(row);
  }
  if (expectedVersion === 0) {
    try {
      const row = await db.engineSettings.create({ data: { userId, preset, settings: json } });
      return fromRow(row);
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") throw new SettingsConflictError(await getProfile(db, userId));
      throw err;
    }
  }
  // Atomik: yalnız versiya gözlənilən olduqda yenilə
  const res = await db.engineSettings.updateMany({
    where: { userId, version: expectedVersion },
    data: { preset, settings: json, version: { increment: 1 } },
  });
  if (res.count === 0) throw new SettingsConflictError(await getProfile(db, userId));
  return getProfile(db, userId);
}

export async function deleteProfile(db: Db, userId: string): Promise<void> {
  await db.engineSettings.deleteMany({ where: { userId } });
}
