import { logger } from "./logger.js";

/**
 * Bütün Binance REST sorğuları (kline keşi, /api/binance proxy, qiymət
 * provayderi) bu qapıdan keçir. Binance limiti IP üzrə "weight" ilə sayır
 * (default 6000/dəq) və aşanda əvvəl 429, təkrarlansa 418 (IP ban, dəqiqələrlə
 * saatlarla) qaytarır. Əvvəllər hər modul özbaşına fetch edirdi: heç biri
 * digərinin xərclədiyini bilmirdi və 429-dan sonra da sorğu göndərməyə davam
 * edirdi — bu, 418 ban-a gedən ən qısa yoldur.
 *
 * Qapı üç şey edir:
 *  1. Binance-in özünün qaytardığı X-MBX-USED-WEIGHT-1M başlığını izləyir və
 *     büdcəyə yaxınlaşanda növbəti dəqiqəyə qədər gözlədir.
 *  2. 429/418 gələn kimi Retry-After müddətinə qədər upstream-ə HEÇ bir sorğu
 *     buraxmır — çağıranlar dərhal BinanceUnavailableError alır və keşdən
 *     (köhnə də olsa) cavab verir.
 *  3. Eyni anda açıq bağlantı sayını məhdudlaşdırır.
 */

const BUDGET = Number(process.env.BINANCE_WEIGHT_BUDGET) || 4800; // 6000-in 80%-i
const MAX_CONCURRENT = Number(process.env.BINANCE_MAX_CONCURRENT) || 12;
const TIMEOUT_MS = 15_000;

export class BinanceUnavailableError extends Error {
  readonly until: number;
  constructor(until: number, reason: string) {
    super(`Binance unavailable (${reason}) until ${new Date(until).toISOString()}`);
    this.name = "BinanceUnavailableError";
    this.until = until;
  }
}

export class BinanceHttpError extends Error {
  readonly status: number;
  constructor(status: number, body: string) {
    super(`Binance HTTP ${status}: ${body.slice(0, 120)}`);
    this.name = "BinanceHttpError";
    this.status = status;
  }
}

let blockedUntil = 0;
let blockReason = "";
/** Binance-in bildirdiyi (və ya bizim təxmini) cari dəqiqə weight-i */
let usedWeight = 0;
let minuteStart = currentMinute();
let active = 0;
const waiting: Array<() => void> = [];

let stats = { requests: 0, weight: 0, throttledWaits: 0, rejected: 0, errors429: 0, errors418: 0 };

function currentMinute(): number {
  return Math.floor(Date.now() / 60_000) * 60_000;
}

function rollMinute(): void {
  const m = currentMinute();
  if (m !== minuteStart) {
    minuteStart = m;
    usedWeight = 0;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function acquire(): Promise<void> {
  while (active >= MAX_CONCURRENT) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  active++;
}

function release(): void {
  active--;
  waiting.shift()?.();
}

export function isBinanceBlocked(): boolean {
  return Date.now() < blockedUntil;
}

function block(ms: number, reason: string): void {
  const until = Date.now() + ms;
  if (until > blockedUntil) {
    blockedUntil = until;
    blockReason = reason;
    logger.warn({ event: "binance_blocked", reason, untilIso: new Date(until).toISOString() },
      "Binance upstream paused");
  }
}

function retryAfterMs(res: Response, fallbackSec: number): number {
  const raw = res.headers.get("retry-after");
  const sec = raw ? Number(raw) : NaN;
  return (Number.isFinite(sec) && sec > 0 ? sec : fallbackSec) * 1000;
}

/**
 * Binance kline weight-i limitə görə: [1,100)→1, [100,500)→2, [500,1000]→5, >1000→10.
 */
export function klineWeight(limit: number): number {
  if (limit < 100) return 1;
  if (limit < 500) return 2;
  if (limit <= 1000) return 5;
  return 10;
}

/**
 * Binance-ə JSON sorğusu. `weight` — sorğudan ƏVVƏL büdcəni yoxlamaq üçün
 * təxmin; cavabdan sonra Binance-in öz sayğacı ilə əvəz olunur.
 */
export async function binanceJson<T>(url: string, weight: number): Promise<T> {
  if (isBinanceBlocked()) {
    stats.rejected++;
    throw new BinanceUnavailableError(blockedUntil, blockReason);
  }

  await acquire();
  try {
    rollMinute();
    if (usedWeight + weight > BUDGET) {
      stats.throttledWaits++;
      const wait = minuteStart + 60_000 - Date.now() + 250;
      logger.info({ event: "binance_weight_wait", usedWeight, waitMs: wait }, "Binance weight budget reached, waiting");
      await sleep(Math.max(0, wait));
      rollMinute();
    }
    if (isBinanceBlocked()) {
      stats.rejected++;
      throw new BinanceUnavailableError(blockedUntil, blockReason);
    }

    usedWeight += weight;
    stats.requests++;
    stats.weight += weight;

    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });

    const reported = Number(res.headers.get("x-mbx-used-weight-1m"));
    if (Number.isFinite(reported) && reported > 0) {
      rollMinute();
      usedWeight = Math.max(usedWeight, reported);
    }

    if (res.status === 429) {
      stats.errors429++;
      block(retryAfterMs(res, 60), "rate_limit_429");
      throw new BinanceUnavailableError(blockedUntil, blockReason);
    }
    if (res.status === 418) {
      stats.errors418++;
      block(retryAfterMs(res, 600), "ip_ban_418");
      throw new BinanceUnavailableError(blockedUntil, blockReason);
    }
    if (res.status === 451 || res.status === 403) {
      // Region/WAF bloku — dəqiqələrlə təkrar etməyin mənası yoxdur.
      block(5 * 60_000, `forbidden_${res.status}`);
      throw new BinanceUnavailableError(blockedUntil, blockReason);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new BinanceHttpError(res.status, body);
    }
    return (await res.json()) as T;
  } finally {
    release();
  }
}

export function getBinanceGateStats() {
  rollMinute();
  return {
    ...stats,
    usedWeightThisMinute: usedWeight,
    budget: BUDGET,
    active,
    queued: waiting.length,
    blocked: isBinanceBlocked(),
    blockedUntil: isBinanceBlocked() ? new Date(blockedUntil).toISOString() : null,
    blockReason: isBinanceBlocked() ? blockReason : null,
  };
}

/** Yalnız testlər üçün */
export function __resetBinanceGate(): void {
  blockedUntil = 0;
  blockReason = "";
  usedWeight = 0;
  stats = { requests: 0, weight: 0, throttledWaits: 0, rejected: 0, errors429: 0, errors418: 0 };
}
