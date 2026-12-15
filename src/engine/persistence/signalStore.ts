import type { Prisma, PrismaClient } from "@prisma/client";
import type { EngineSignal } from "../core/indicators/engine/engine.js";

/**
 * SignalLog (Mərhələ 4). Yazı idempotentdir: (settingsHash, symbol, tf,
 * barTime, kind) unikal açarı (DB səviyyəsində). Reconnect, catch-up, server restart sonrası snapshot və ya iki
 * paralel proses eyni siqnalı yazmağa çalışsa belə DB-də bir sətir qalır.
 */

export type SignalSource = "live" | "catch-up" | "late";

export interface SignalContext {
  symbol: string;
  tf: string;
  settingsHash: string;
  engineHash: string;
  preset: string;
  userId: string | null;
  source: SignalSource;
}

export type SignalRow = Prisma.SignalLogCreateManyInput;

const round = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? null : v);

export function toSignalRow(sig: EngineSignal, ctx: SignalContext): SignalRow {
  const p = sig.plan;
  return {
    userId: ctx.userId,
    symbol: ctx.symbol,
    tf: ctx.tf,
    barTime: new Date(sig.time),
    kind: sig.kind,
    side: sig.side,
    early: sig.early,
    score: sig.score,
    grade: sig.grade,
    entry: round(p?.entry),
    stopLoss: round(p?.stopLoss),
    tp1: round(p?.tp[0]),
    tp2: round(p?.tp[1]),
    tp3: round(p?.tp[2]),
    rr: round(p?.effectiveRr),
    strategy: sig.strategy,
    regime: sig.regime,
    preset: ctx.preset,
    settingsHash: ctx.settingsHash,
    engineHash: ctx.engineHash,
    source: ctx.source,
    meta: {
      syncScore: sig.syncScore,
      delay: sig.delay,
      reasons: sig.reasons.slice(0, 20),
      contributors: sig.contributors.slice(0, 20),
      plan: p
        ? { slSource: p.slSource, rr: p.rr, plannedRr: p.plannedRr, effectiveRr: p.effectiveRr, rrTooLow: p.rrTooLow, notes: p.notes.slice(0, 10) }
        : null,
      money: sig.money
        ? {
            quantity: round(sig.money.quantity), notional: round(sig.money.notional), riskAmount: round(sig.money.riskAmount),
            requiredMargin: round(sig.money.requiredMargin), liquidationPrice: round(sig.money.liquidationPrice), blocked: sig.money.blocked,
          }
        : null,
    } as Prisma.InputJsonValue,
  };
}

type Db = Pick<PrismaClient, "signalLog">;

export interface StoredSignal {
  id: string;
  symbol: string;
  tf: string;
  barTime: Date;
  kind: string;
  settingsHash: string;
  /** Bu çağırışda yaradıldı (false = əvvəldən var idi) */
  created: boolean;
}

/**
 * Siqnalları yaz və həmin açarların DB sətirlərini qaytar (bildiriş üçün id
 * lazımdır). Hər sətir ayrıca INSERT olunur: unikal açar pozulsa (P2002 —
 * eyni siqnal artıq var: reconnect, catch-up, restart sonrası snapshot, paralel
 * yazan) mövcud sətir qaytarılır və `created=false`. Beləliklə `created`
 * yarış vəziyyətində də dəqiqdir — dəqiq BİR çağırış true alır.
 * Partiyalar kiçikdir (adətən 1, catch-up-da bir neçə siqnal).
 */
export async function recordSignals(db: Db, rows: SignalRow[]): Promise<StoredSignal[]> {
  const out: StoredSignal[] = [];
  for (const r of rows) {
    const key = { settingsHash: r.settingsHash, symbol: r.symbol, tf: r.tf, barTime: new Date(r.barTime), kind: r.kind };
    try {
      const row = await db.signalLog.create({ data: r, select: { id: true } });
      out.push({ id: row.id, ...key, created: true });
    } catch (err) {
      if ((err as { code?: string }).code !== "P2002") throw err;
      const existing = await db.signalLog.findUnique({
        where: { settingsHash_symbol_tf_barTime_kind: key },
        select: { id: true },
      });
      if (existing) out.push({ id: existing.id, ...key, created: false });
    }
  }
  return out;
}

export interface SignalQuery {
  symbol?: string;
  tf?: string;
  settingsHash?: string;
  side?: "long" | "short";
  confirmedOnly?: boolean;
  from?: Date;
  to?: Date;
  cursor?: string;
  limit: number;
}

/** Keyset səhifələmə: (barTime desc, id desc) — OFFSET-siz, böyük cədvəldə də sabit sürət */
export function encodeCursor(barTime: Date, id: string): string {
  return Buffer.from(`${barTime.getTime()}|${id}`).toString("base64url");
}

export function decodeCursor(cursor: string): { barTime: Date; id: string } | null {
  try {
    const [t, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
    const ms = Number(t);
    if (!Number.isFinite(ms) || !id || !/^[a-z0-9]{10,40}$/i.test(id)) return null;
    return { barTime: new Date(ms), id };
  } catch {
    return null;
  }
}

export async function listSignals(db: Db, q: SignalQuery) {
  const where: Prisma.SignalLogWhereInput = {};
  if (q.symbol) where.symbol = q.symbol;
  if (q.tf) where.tf = q.tf;
  if (q.settingsHash) where.settingsHash = q.settingsHash;
  if (q.side) where.side = q.side;
  if (q.confirmedOnly) where.early = false;
  if (q.from || q.to) where.barTime = { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) };
  const c = q.cursor ? decodeCursor(q.cursor) : null;
  if (c) {
    where.AND = [{ OR: [{ barTime: { lt: c.barTime } }, { barTime: c.barTime, id: { lt: c.id } }] }];
  }
  const rows = await db.signalLog.findMany({
    where,
    orderBy: [{ barTime: "desc" }, { id: "desc" }],
    take: q.limit + 1,
  });
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    items: page,
    nextCursor: rows.length > q.limit && last ? encodeCursor(last.barTime, last.id) : null,
  };
}
