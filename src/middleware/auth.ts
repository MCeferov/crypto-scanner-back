import type { Request, Response, NextFunction } from "express";
import { verifyToken } from "../lib/jwt";
import { prisma } from "../db/prisma";

/**
 * İmza və müddət yoxlamasından əlavə: istifadəçi hələ mövcuddurmu və tokenin
 * versiyası cari tokenVersion ilədirmi. Əvvəl logout heç nə etmirdi — oğurlanmış
 * token 7 gün işləyirdi, silinmiş istifadəçinin tokeni də.
 *
 * DB-yə hər sorğuda getməmək üçün qısa keş (logout öz istifadəçisinin
 * keşini dərhal silir).
 */
const VERSION_TTL_MS = 30_000;
const versionCache = new Map<string, { at: number; version: number | null }>();

export function forgetTokenVersion(userId: string): void {
  versionCache.delete(userId);
}

async function currentVersion(userId: string): Promise<number | null> {
  const hit = versionCache.get(userId);
  if (hit && Date.now() - hit.at < VERSION_TTL_MS) return hit.version;
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { tokenVersion: true } });
  const version = row ? row.tokenVersion : null;
  versionCache.set(userId, { at: Date.now(), version });
  if (versionCache.size > 10_000) {
    const oldest = versionCache.keys().next().value;
    if (oldest !== undefined) versionCache.delete(oldest);
  }
  return version;
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    res.status(401).json({ message: "Authentication required" });
    return;
  }

  const token = header.slice(7).trim();
  if (!token) {
    res.status(401).json({ message: "Authentication required" });
    return;
  }

  let payload;
  try {
    payload = verifyToken(token);
  } catch {
    res.status(401).json({ message: "Invalid or expired token" });
    return;
  }

  try {
    const version = await currentVersion(payload.userId);
    if (version === null || (payload.tv ?? 0) !== version) {
      res.status(401).json({ message: "Invalid or expired token" });
      return;
    }
  } catch {
    res.status(503).json({ message: "Authentication temporarily unavailable" });
    return;
  }

  req.user = payload;
  next();
}

/**
 * Token varsa və etibarlıdırsa req.user qoyur; yoxdursa və ya etibarsızdırsa
 * anonim davam edir (heç vaxt rədd etmir). İctimai Engine endpoint-ləri üçün:
 * `profile=me` kimi şəxsi seçimləri route özü yoxlayır.
 */
export async function optionalAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (token) {
    try {
      const payload = verifyToken(token);
      const version = await currentVersion(payload.userId);
      if (version !== null && (payload.tv ?? 0) === version) req.user = payload;
    } catch {
      /* anonim */
    }
  }
  next();
}
