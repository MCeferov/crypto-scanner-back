import { prisma } from "../db/prisma.js";
import { getEngineRuntime, hasEngineRuntime, initEngineRuntime, type EngineRuntime } from "./runtime.js";

/**
 * Route-lar üçün: runtime index.ts-də start olunur; olmayıbsa (məs. testdə app
 * birbaşa qaldırılıb) əsas Prisma klienti ilə tənbəl yaradılır.
 */
export function engineRuntime(): EngineRuntime {
  return hasEngineRuntime() ? getEngineRuntime() : initEngineRuntime(prisma);
}
