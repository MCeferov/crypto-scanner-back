import { SIGNAL_LOG_LIMIT } from "../analyzeService.js";
import type { Prisma, PrismaClient } from "@prisma/client";
import { logger } from "../../lib/logger.js";
import type { Mailer } from "../../mail/mailer.js";
import { TF_MS, type EngineTf } from "../core/indicators/engine/mtf.js";
import type { EngineSettings } from "../core/indicators/engine/settings.js";
import type { AnalyzeRequest } from "../analyzeService.js";
import type { LiveHub } from "../live/liveHub.js";
import type { StoredSignal } from "../persistence/signalStore.js";
import { settingsHash } from "../settingsInput.js";
import { renderSignalEmail } from "./alertEmail.js";

/**
 * Server tərəfli siqnal bildirişləri (Mərhələ 5).
 *
 *  • Hər aktiv abunəlik canlı hub-da kanalı "pin" edir — brauzer bağlı olsa da
 *    şam bağlandıqca hesablanır.
 *  • Siqnal DB-yə yazıldıqdan sonra uyğun abunəliklər tapılır (symbol, TF,
 *    parametr imzası, siqnal növü, minimum skor).
 *  • Hər (abunəlik, siqnal) üçün AlertDelivery-nin unikal açarı → məktub ən
 *    çox BİR dəfə (reconnect, catch-up, restart, paralel çağırış fərq etmir).
 *  • "late" (boşluqda bağlanmış ara şam) və köhnə siqnallar göndərilmir.
 *  • Hər istifadəçiyə saatda ən çox N məktub; email təsdiqlənməyibsə göndərilmir.
 */

export const ALERT_KINDS = ["EARLY_LONG", "CONFIRMED_LONG", "EARLY_SHORT", "CONFIRMED_SHORT"] as const;
export const MAX_SUBS_PER_USER = Math.max(1, Number(process.env.ENGINE_ALERTS_PER_USER) || 5);
const MAX_EMAILS_PER_HOUR = Math.max(1, Number(process.env.ENGINE_ALERT_EMAILS_PER_HOUR) || 20);
/** Bu qədər şamdan köhnə siqnal üçün məktub göndərilmir */
const FRESH_BARS = 3;
/** Siqnal jurnalının kanonik pəncərəsi — yalnız belə kanallar SignalLog-a yazır */
const LIMIT = SIGNAL_LOG_LIMIT;

type Db = Pick<PrismaClient, "alertSubscription" | "alertDelivery" | "signalLog">;

export class AlertLimitError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 409 | 429 | 503) {
    super(message);
    this.name = "AlertLimitError";
  }
}

export interface SubscriptionInput {
  symbol: string;
  tf: EngineTf;
  kinds: string[];
  minScore: number;
  preset: string;
  settings: EngineSettings;
}

function pinId(subId: string): string {
  return `sub:${subId}`;
}

function channelRequest(sub: { symbol: string; tf: string; settings: Prisma.JsonValue; preset: string }): AnalyzeRequest {
  return {
    symbol: sub.symbol,
    tf: sub.tf as EngineTf,
    limit: LIMIT,
    settings: sub.settings as unknown as EngineSettings,
    mtfTable: false,
    // userId: null — eyni parametrli abunəliklər bir kanal paylaşır
    profile: { preset: sub.preset, userId: null },
  };
}

export class AlertService {
  constructor(
    private readonly db: Db,
    private readonly hub: LiveHub,
    private readonly mailer: () => Mailer,
    private readonly now: () => number = Date.now,
    private readonly appUrl: string | null = process.env.FRONTEND_URL?.split(",")[0]?.trim() || null,
  ) {}

  /** Server başlayanda bütün aktiv abunəlikləri hub-a bağla */
  async start(): Promise<void> {
    const subs = await this.db.alertSubscription.findMany({ where: { enabled: true } });
    let ok = 0;
    for (const s of subs) {
      try {
        await this.hub.pin(channelRequest(s), pinId(s.id));
        ok++;
      } catch (err) {
        logger.warn({ err, event: "engine_alert_pin_failed", subscription: s.id }, "Alert subscription could not be attached");
      }
    }
    logger.info({ event: "engine_alerts_started", subscriptions: subs.length, attached: ok }, "Engine alerts started");
  }

  async list(userId: string) {
    return this.db.alertSubscription.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      select: { id: true, symbol: true, tf: true, kinds: true, minScore: true, preset: true, enabled: true, createdAt: true, updatedAt: true },
    });
  }

  async create(userId: string, emailVerified: boolean, input: SubscriptionInput) {
    if (!emailVerified) throw new AlertLimitError("Email bildirişləri üçün əvvəlcə email ünvanınızı təsdiqləyin", 403);
    const count = await this.db.alertSubscription.count({ where: { userId } });
    if (count >= MAX_SUBS_PER_USER) throw new AlertLimitError(`Ən çox ${MAX_SUBS_PER_USER} bildiriş abunəliyi`, 429);
    const hash = settingsHash(input.settings);
    let row;
    try {
      row = await this.db.alertSubscription.create({
        data: {
          userId,
          symbol: input.symbol,
          tf: input.tf,
          kinds: input.kinds.join(","),
          minScore: input.minScore,
          preset: input.preset,
          settings: input.settings as unknown as Prisma.InputJsonValue,
          settingsHash: hash,
        },
      });
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") throw new AlertLimitError("Bu simvol/TF üçün eyni parametrlərlə abunəlik artıq var", 409);
      throw err;
    }
    try {
      await this.hub.pin(channelRequest(row), pinId(row.id));
    } catch (err) {
      // Kanal açıla bilmədisə abunəlik saxlanmasın (məs. naməlum simvol)
      await this.db.alertSubscription.delete({ where: { id: row.id } }).catch(() => undefined);
      throw err;
    }
    return row;
  }

  async update(userId: string, id: string, patch: { enabled?: boolean; kinds?: string[]; minScore?: number }) {
    const sub = await this.db.alertSubscription.findFirst({ where: { id, userId } });
    if (!sub) return null;
    const row = await this.db.alertSubscription.update({
      where: { id },
      data: {
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.kinds ? { kinds: patch.kinds.join(",") } : {}),
        ...(patch.minScore !== undefined ? { minScore: patch.minScore } : {}),
      },
    });
    if (patch.enabled === false) this.hub.unpin(pinId(id));
    if (patch.enabled === true && !sub.enabled) {
      try {
        await this.hub.pin(channelRequest(row), pinId(id));
      } catch (err) {
        // Kanal açılmadısa "aktiv" görünüb heç vaxt bildiriş göndərməsin
        await this.db.alertSubscription.update({ where: { id }, data: { enabled: false } }).catch(() => undefined);
        throw err;
      }
    }
    return row;
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const res = await this.db.alertSubscription.deleteMany({ where: { id, userId } });
    if (res.count) this.hub.unpin(pinId(id));
    return res.count > 0;
  }

  /** Yeni yazılmış siqnallar üçün bildirişlər */
  async dispatch(signals: (StoredSignal & { source: string })[]): Promise<void> {
    for (const sig of signals) {
      if (sig.source === "late") continue;
      const tfMs = TF_MS[sig.tf as EngineTf] ?? 0;
      if (tfMs && this.now() - sig.barTime.getTime() > (FRESH_BARS + 1) * tfMs) continue;
      const subs = await this.db.alertSubscription.findMany({
        where: { enabled: true, symbol: sig.symbol, tf: sig.tf, settingsHash: sig.settingsHash },
        include: { user: { select: { email: true, emailVerifiedAt: true } } },
      });
      if (!subs.length) continue;
      const full = await this.db.signalLog.findUnique({ where: { id: sig.id } });
      if (!full) continue;
      for (const sub of subs) {
        if (!sub.kinds.split(",").includes(full.kind) || full.score < sub.minScore) continue;
        await this.deliver(sub, full);
      }
    }
  }

  private async deliver(
    sub: { id: string; userId: string; preset: string; user: { email: string; emailVerifiedAt: Date | null } },
    sig: NonNullable<Awaited<ReturnType<Db["signalLog"]["findUnique"]>>>,
  ): Promise<void> {
    // Əvvəl "iddia et" — unikal açar ikinci göndərişi DB-də dayandırır
    let delivery;
    try {
      delivery = await this.db.alertDelivery.create({ data: { subscriptionId: sub.id, signalId: sig.id, status: "pending" } });
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") return;
      throw err;
    }
    const finish = (status: string, error?: string) =>
      this.db.alertDelivery.update({ where: { id: delivery.id }, data: { status, error: error?.slice(0, 300) ?? null } });

    if (!sub.user.emailVerifiedAt) return void (await finish("skipped", "email_not_verified"));
    const hourAgo = new Date(this.now() - 3_600_000);
    const sent = await this.db.alertDelivery.count({
      where: { status: "sent", createdAt: { gte: hourAgo }, subscription: { userId: sub.userId } },
    });
    if (sent >= MAX_EMAILS_PER_HOUR) return void (await finish("skipped", "rate_limited"));

    const mail = renderSignalEmail({
      symbol: sig.symbol, tf: sig.tf, kind: sig.kind, side: sig.side, score: sig.score, grade: sig.grade,
      barTime: sig.barTime, entry: sig.entry, stopLoss: sig.stopLoss, tp1: sig.tp1, tp2: sig.tp2, tp3: sig.tp3,
      rr: sig.rr, strategy: sig.strategy, regime: sig.regime, preset: sub.preset, appUrl: this.appUrl,
    });
    try {
      await this.mailer().send({ to: sub.user.email, ...mail });
      await finish("sent");
    } catch (err) {
      logger.warn({ err, event: "engine_alert_email_failed", subscription: sub.id }, "Alert email failed");
      await finish("failed", err instanceof Error ? err.message : "send failed");
    }
  }
}
