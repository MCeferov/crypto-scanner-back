import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { rm } from "node:fs/promises";

globalThis.require = createRequire(import.meta.url);

const artifactDir = path.dirname(fileURLToPath(import.meta.url));

/** Runtime deps resolved from node_modules — keeps bundle small on Railway/Vercel */
const RUNTIME_EXTERNALS = [
  "express",
  "cors",
  "pino",
  "pino-http",
  "cookie-parser",
  "bcrypt",
  "jsonwebtoken",
  "nodemailer",
  "zod",
  "@prisma/client",
  "ioredis",
];

async function buildAll() {
  const distDir = path.resolve(artifactDir, "dist");
  await rm(distDir, { recursive: true, force: true });

  await esbuild({
    // engineWorker: backtest/xülasə worker thread-i ayrıca fayl kimi (dist/engineWorker.mjs)
    entryPoints: {
      index: path.resolve(artifactDir, "src/index.ts"),
      engineWorker: path.resolve(artifactDir, "src/engine/worker/engineWorker.ts"),
    },
    platform: "node",
    bundle: true,
    format: "esm",
    outdir: distDir,
    outExtension: { ".js": ".mjs" },
    logLevel: "info",
    packages: "external",
    external: RUNTIME_EXTERNALS,
    sourcemap: "linked",
    banner: {
      js: `import { createRequire as __bannerCrReq } from 'node:module';
import __bannerPath from 'node:path';
import __bannerUrl from 'node:url';

globalThis.require = __bannerCrReq(import.meta.url);
globalThis.__filename = __bannerUrl.fileURLToPath(import.meta.url);
globalThis.__dirname = __bannerPath.dirname(globalThis.__filename);
    `,
    },
  });
}

buildAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
