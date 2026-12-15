#!/usr/bin/env node
/**
 * Ortaq Trading Engine nüvəsinin backend nüsxəsini idarə edir.
 *
 * Niyə nüsxə: frontend (Netlify) və backend (Railway) ayrı repo-lardır və ayrı
 * deploy olunur — hər iki layihənin xaricindəki ortaq qovluq build zamanı
 * görünməzdi. Ona görə mühərrikin YEGANƏ MƏNBƏYİ frontend-dəki
 * `src/indicators/engine/` (+ `src/indicators/library/math.ts`) qalır, backend
 * isə həmin faylların BAYT-BAYT eyni nüsxəsini `src/engine/core/` altında
 * saxlayır. Nisbi yollar eyni qalsın deyə qovluq quruluşu təkrarlanır.
 *
 *   node scripts/sync-engine.mjs           frontend-dən kopyala + manifest yaz
 *   node scripts/sync-engine.mjs --check   heç nə yazma; fərq varsa exit 1
 *
 * Mənbə yolu: ENGINE_SRC env (default ../crypto-scanner-front/src).
 *
 * `src/engine/core/` içindəki faylları ƏLLƏ DƏYİŞMƏYİN — dəyişikliyi
 * frontend-də edin və bu skripti işə salın. `core.integrity.test.ts` əl ilə
 * edilmiş dəyişikliyi (manifest uyğunsuzluğu) və frontend-dən sürüşməni tutur.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const backRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = path.resolve(process.env.ENGINE_SRC ?? path.join(backRoot, "..", "crypto-scanner-front", "src"));
const coreRoot = path.join(backRoot, "src", "engine", "core");

/**
 * Yalnız saf hesablama faylları. store.ts və overlay.ts React-a bağlıdır
 * (useSyncExternalStore) — onlar frontend-də qalır.
 */
export const CORE_FILES = [
  "indicators/library/math.ts",
  "indicators/engine/types.ts",
  "indicators/engine/settings.ts",
  "indicators/engine/series.ts",
  "indicators/engine/structure.ts",
  "indicators/engine/divergence.ts",
  "indicators/engine/regime.ts",
  "indicators/engine/mtf.ts",
  "indicators/engine/risk.ts",
  "indicators/engine/events.ts",
  "indicators/engine/stats.ts",
  "indicators/engine/engine.ts",
  "indicators/engine/summary.ts",
];

/**
 * Mühərrik `../../services/binanceApi`-dən yalnız `Kline` TİPİNİ götürür.
 * Frontend-in həmin faylı fetch/WebSocket kodudur, backend-ə lazım deyil —
 * eyni yolda yalnız tip olan kiçik fayl yaradılır (hash-ə daxil deyil, çünki
 * məntiq yoxdur; forma uyğunsuzluğunu TypeScript özü tutur).
 */
const KLINE_STUB = `/**
 * AVTOMATİK YARADILIB (scripts/sync-engine.mjs) — əl ilə dəyişməyin.
 * Frontend-in src/services/binanceApi.ts faylındakı Kline tipinin eynisi;
 * ortaq mühərrik nüvəsi yalnız bu tipi idxal edir.
 */
export interface Kline {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Binance taker buy base volume — real alıcı həcmi */
  takerBuyVolume?: number;
  closeTime: number;
}
`;

/**
 * Hash sətir sonluğundan asılı deyil: repo-larda core.autocrlf=true-dur, Windows
 * nüsxəsi CRLF, Railway/Linux checkout-u LF olur — kod eyni, baytlar fərqli.
 * core.integrity.test.ts eyni normallaşdırmanı edir.
 */
const sha256 = (buf) => createHash("sha256").update(buf.toString("utf8").replace(/\r\n/g, "\n")).digest("hex");

function combinedHash(files) {
  const h = createHash("sha256");
  for (const f of CORE_FILES) h.update(`${f}\n${files[f]}\n`);
  return h.digest("hex");
}

function manifestSource(files, hash) {
  const lines = CORE_FILES.map((f) => `    ${JSON.stringify(f)}: ${JSON.stringify(files[f])},`).join("\n");
  return `/**
 * AVTOMATİK YARADILIB (scripts/sync-engine.mjs) — əl ilə dəyişməyin.
 * Ortaq mühərrik nüvəsinin hər faylının SHA-256 imzası. API cavabındakı
 * engine.hash bu dəyərdir: eyni hash = frontend ilə eyni hesablama kodu.
 */
export const ENGINE_CORE = {
  hash: ${JSON.stringify(hash)},
  files: {
${lines}
  } as Record<string, string>,
} as const;
`;
}

const check = process.argv.includes("--check");

if (!existsSync(srcRoot)) {
  console.error(`[engine] mənbə tapılmadı: ${srcRoot} (ENGINE_SRC ilə göstərin)`);
  process.exit(2);
}

const files = {};
const drift = [];
for (const rel of CORE_FILES) {
  const from = path.join(srcRoot, rel);
  const to = path.join(coreRoot, rel);
  const buf = readFileSync(from);
  files[rel] = sha256(buf);
  const current = existsSync(to) ? readFileSync(to) : null;
  if (!current || sha256(current) !== files[rel]) {
    drift.push(rel);
    if (!check) {
      mkdirSync(path.dirname(to), { recursive: true });
      writeFileSync(to, buf);
    }
  }
}

const hash = combinedHash(files);
const stubPath = path.join(coreRoot, "services", "binanceApi.ts");
const manifestPath = path.join(coreRoot, "manifest.ts");
const manifest = manifestSource(files, hash);

const stubCurrent = existsSync(stubPath) ? readFileSync(stubPath, "utf8") : null;
const manifestCurrent = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null;
if (stubCurrent !== KLINE_STUB) drift.push("services/binanceApi.ts (stub)");
if (manifestCurrent !== manifest) drift.push("manifest.ts");

if (check) {
  if (drift.length) {
    console.error(`[engine] backend nüsxəsi frontend-dən fərqlənir:\n  ${drift.join("\n  ")}\n→ node scripts/sync-engine.mjs`);
    process.exit(1);
  }
  console.log(`[engine] sinxrondur — ${CORE_FILES.length} fayl, hash ${hash.slice(0, 12)}`);
  process.exit(0);
}

mkdirSync(path.dirname(stubPath), { recursive: true });
writeFileSync(stubPath, KLINE_STUB);
writeFileSync(manifestPath, manifest);
console.log(
  drift.length
    ? `[engine] yeniləndi: ${drift.join(", ")}\n[engine] hash ${hash}`
    : `[engine] dəyişiklik yoxdur — hash ${hash}`,
);
