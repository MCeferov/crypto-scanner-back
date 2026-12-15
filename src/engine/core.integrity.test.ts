import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { ENGINE_CORE } from "./core/manifest.js";

/**
 * Ortaq mühərrik nüvəsinin bütövlüyü. `src/engine/core/` frontend-in
 * `src/indicators/engine/` qovluğunun nüsxəsidir (scripts/sync-engine.mjs).
 *
 *  1. Nüsxə manifestlə üst-üstə düşür → backend-də heç kim onu əl ilə dəyişməyib.
 *  2. Frontend repo yanındadırsa (lokal inkişaf), nüsxə frontend ilə eynidir →
 *     frontend-də dəyişiklik edilib, amma sync unudulubsa test düşür.
 *
 * Hash sətir sonluğundan asılı deyil (core.autocrlf=true: Windows CRLF, Linux LF).
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const coreRoot = path.join(here, "core");
const frontSrc = path.resolve(here, "..", "..", "..", "crypto-scanner-front", "src");

const norm = (buf: Buffer) => buf.toString("utf8").replace(/\r\n/g, "\n");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

test("mühərrik nüsxəsi manifestlə eynidir (əl ilə dəyişilməyib)", () => {
  const files = Object.keys(ENGINE_CORE.files);
  assert.ok(files.length >= 13, "manifestdə bütün nüvə faylları olmalıdır");
  const combined = createHash("sha256");
  for (const rel of files) {
    const text = norm(readFileSync(path.join(coreRoot, rel)));
    assert.equal(sha256(text), ENGINE_CORE.files[rel], `${rel} manifestdən fərqlənir — scripts/sync-engine.mjs işə salın`);
    combined.update(`${rel}\n${ENGINE_CORE.files[rel]}\n`);
  }
  assert.equal(combined.digest("hex"), ENGINE_CORE.hash);
});

test("mühərrik nüsxəsi frontend mənbəyi ilə eynidir", { skip: !existsSync(frontSrc) && "frontend repo yanında deyil" }, () => {
  for (const rel of Object.keys(ENGINE_CORE.files)) {
    const front = path.join(frontSrc, rel);
    assert.ok(existsSync(front), `frontend-də ${rel} yoxdur`);
    assert.equal(
      sha256(norm(readFileSync(front))),
      ENGINE_CORE.files[rel],
      `${rel} frontend-də dəyişib, backend nüsxəsi köhnədir — scripts/sync-engine.mjs işə salın`,
    );
  }
});
