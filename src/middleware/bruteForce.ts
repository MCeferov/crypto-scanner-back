import { logger } from "../lib/logger.js";
import { envInt } from "./rateLimit.js";

/**
 * Per-account login throttling.
 *
 * IP-based limits are only as trustworthy as the proxy headers they are keyed
 * on, and X-Forwarded-For is written by the client. The account identifier in
 * the request body is not: it is the very thing the attacker is trying to break
 * into, so it cannot be rotated away. This is what actually stops a targeted
 * brute-force or credential-stuffing run.
 *
 * Failures are recorded for accounts that do not exist as well. A lockout that
 * only ever triggered for real accounts would answer "does this email exist?"
 * just as loudly as a distinct error message would.
 */

interface Attempts {
  failures: number;
  lockedUntil: number;
  /** Last touch, used to expire idle records. */
  seenAt: number;
}

const FREE_ATTEMPTS = envInt("AUTH_FREE_ATTEMPTS", 5);
const BASE_LOCK_MS = envInt("AUTH_LOCK_BASE_SECONDS", 30) * 1000;
const MAX_LOCK_MS = envInt("AUTH_LOCK_MAX_SECONDS", 900) * 1000;
/** Forget an account's history once it has been quiet for this long. */
const IDLE_MS = Math.max(MAX_LOCK_MS * 2, 3_600_000);
const MAX_TRACKED = 20_000;

const attempts = new Map<string, Attempts>();

function evict(now: number): void {
  for (const [key, entry] of attempts) {
    if (now - entry.seenAt > IDLE_MS && now >= entry.lockedUntil) attempts.delete(key);
  }
  while (attempts.size > MAX_TRACKED) {
    const oldest = attempts.keys().next().value;
    if (oldest === undefined) break;
    attempts.delete(oldest);
  }
}

export interface LockState {
  locked: boolean;
  retryAfterSec: number;
}

/**
 * İki səviyyə: (hesab + IP) üçün sərt limit, yalnız hesab üçün isə xeyli
 * yüksək limit. Əvvəl kilid yalnız email-ə bağlı idi — istənilən kəs qurbanın
 * email-i ilə 6 səhv parol göndərib onu 15 dəqiqəlik bağlaya və bunu sonsuz
 * təkrarlaya bilirdi. İndi hücumçu öz IP-sini bağlayır; paylanmış (çox IP-li)
 * hücuma qarşı isə hesab üzrə yüksək hədd qalır.
 */
const ACCOUNT_FREE_ATTEMPTS = envInt("AUTH_ACCOUNT_FREE_ATTEMPTS", 30);

function pairKey(accountId: string, ip: string | undefined): string {
  return `${accountId}|ip:${ip ?? "unknown"}`;
}

function lockOf(key: string, now: number): number {
  const entry = attempts.get(key);
  return entry && now < entry.lockedUntil ? entry.lockedUntil : 0;
}

export function checkAccountLock(accountId: string, ip?: string): LockState {
  const now = Date.now();
  const until = Math.max(lockOf(pairKey(accountId, ip), now), lockOf(accountId, now));
  if (!until) return { locked: false, retryAfterSec: 0 };
  return { locked: true, retryAfterSec: Math.max(1, Math.ceil((until - now) / 1000)) };
}

function bump(key: string, freeAttempts: number, now: number): void {
  const entry = attempts.get(key) ?? { failures: 0, lockedUntil: 0, seenAt: now };
  entry.failures += 1;
  entry.seenAt = now;

  if (entry.failures > freeAttempts) {
    const overage = entry.failures - freeAttempts - 1;
    const lockMs = Math.min(MAX_LOCK_MS, BASE_LOCK_MS * 2 ** overage);
    entry.lockedUntil = now + lockMs;
    logger.warn(
      { event: "auth_account_locked", scope: key.includes("|ip:") ? "account+ip" : "account", failures: entry.failures, lockSeconds: Math.round(lockMs / 1000) },
      "Login temporarily locked after repeated failures",
    );
  }
  attempts.set(key, entry);
}

export function recordAuthFailure(accountId: string, ip?: string): void {
  const now = Date.now();
  bump(pairKey(accountId, ip), FREE_ATTEMPTS, now);
  bump(accountId, ACCOUNT_FREE_ATTEMPTS, now);
  evict(now);
}

export function recordAuthSuccess(accountId: string, ip?: string): void {
  attempts.delete(pairKey(accountId, ip));
  attempts.delete(accountId);
}

export function getBruteForceStats(): { tracked: number; locked: number } {
  const now = Date.now();
  let locked = 0;
  for (const entry of attempts.values()) if (now < entry.lockedUntil) locked++;
  return { tracked: attempts.size, locked };
}
