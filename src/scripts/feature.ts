/**
 * Grants / revokes gated features (e.g. "composite" = Siqnal Cəmi indikatoru).
 *
 *   pnpm feature list                         — everyone with any feature
 *   pnpm feature list composite               — everyone with "composite"
 *   pnpm feature grant  <email|username> composite ["note"]
 *   pnpm feature revoke <email|username> composite
 *
 * Reads DATABASE_URL from the repo root .env, the same file the server uses —
 * that is the production database, so every write prints what it touched.
 */
import "../env";

import { prisma } from "../db/prisma";

/** Known feature names. Typos would silently grant nothing visible. */
export const KNOWN_FEATURES = ["composite"] as const;

const args = process.argv.slice(2).filter((a) => a !== "--");
const [cmd, who, featureArg, ...noteParts] = args;

function usage(): never {
  console.error("Usage:");
  console.error("  pnpm feature list [feature]");
  console.error("  pnpm feature grant  <email|username> <feature> [note]");
  console.error("  pnpm feature revoke <email|username> <feature>");
  console.error(`Known features: ${KNOWN_FEATURES.join(", ")}`);
  process.exit(1);
}

function checkFeature(f: string | undefined): string {
  if (!f || !(KNOWN_FEATURES as readonly string[]).includes(f)) {
    console.error(`FAIL: unknown feature "${f ?? ""}". Known: ${KNOWN_FEATURES.join(", ")}`);
    process.exit(1);
  }
  return f;
}

async function findUser(ident: string) {
  const v = ident.trim();
  const user = v.includes("@")
    ? await prisma.user.findUnique({ where: { email: v.toLowerCase() } })
    : await prisma.user.findUnique({ where: { username: v } });
  if (!user) {
    console.error(`FAIL: no user with ${v.includes("@") ? "email" : "username"} "${v}"`);
    process.exit(1);
  }
  return user;
}

async function main() {
  if (cmd === "list") {
    const rows = await prisma.userFeature.findMany({
      where: who ? { feature: checkFeature(who) } : undefined,
      include: { user: { select: { username: true, email: true } } },
      orderBy: [{ feature: "asc" }, { grantedAt: "asc" }],
    });
    if (rows.length === 0) console.log("(none)");
    for (const r of rows) {
      console.log(`${r.feature}\t${r.user.username}\t${r.user.email}\t${r.grantedAt.toISOString()}${r.note ? `\t${r.note}` : ""}`);
    }
    return;
  }

  if ((cmd !== "grant" && cmd !== "revoke") || !who) usage();
  const feature = checkFeature(featureArg);
  const user = await findUser(who);

  if (cmd === "grant") {
    const note = noteParts.join(" ").slice(0, 200) || null;
    await prisma.userFeature.upsert({
      where: { userId_feature: { userId: user.id, feature } },
      update: { note },
      create: { userId: user.id, feature, note },
    });
    console.log(`GRANTED "${feature}" to ${user.username} <${user.email}>`);
  } else {
    const { count } = await prisma.userFeature.deleteMany({ where: { userId: user.id, feature } });
    console.log(count ? `REVOKED "${feature}" from ${user.username} <${user.email}>` : `${user.username} did not have "${feature}"`);
  }
}

main()
  .catch((err) => {
    console.error("FAIL:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
