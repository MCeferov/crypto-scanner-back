-- CreateTable
CREATE TABLE "engine_settings" (
    "user_id" TEXT NOT NULL,
    "preset" VARCHAR(16) NOT NULL,
    "settings" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "engine_settings_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "signal_logs" (
    "id" TEXT NOT NULL,
    "user_id" TEXT,
    "symbol" VARCHAR(20) NOT NULL,
    "tf" VARCHAR(4) NOT NULL,
    "bar_time" TIMESTAMP(3) NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "side" VARCHAR(5) NOT NULL,
    "early" BOOLEAN NOT NULL,
    "score" DOUBLE PRECISION NOT NULL,
    "grade" VARCHAR(12),
    "entry" DOUBLE PRECISION,
    "stop_loss" DOUBLE PRECISION,
    "tp1" DOUBLE PRECISION,
    "tp2" DOUBLE PRECISION,
    "tp3" DOUBLE PRECISION,
    "rr" DOUBLE PRECISION,
    "strategy" VARCHAR(10) NOT NULL,
    "regime" VARCHAR(24) NOT NULL,
    "preset" VARCHAR(16) NOT NULL,
    "settings_hash" VARCHAR(64) NOT NULL,
    "engine_hash" VARCHAR(64) NOT NULL,
    "source" VARCHAR(10) NOT NULL,
    "meta" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "signal_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "backtest_runs" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "symbol" VARCHAR(20) NOT NULL,
    "tf" VARCHAR(4) NOT NULL,
    "bars" INTEGER NOT NULL,
    "preset" VARCHAR(16) NOT NULL,
    "settings" JSONB NOT NULL,
    "settings_hash" VARCHAR(64) NOT NULL,
    "engine_hash" VARCHAR(64) NOT NULL,
    "status" VARCHAR(10) NOT NULL,
    "progress" INTEGER NOT NULL DEFAULT 0,
    "error" VARCHAR(500),
    "from_time" TIMESTAMP(3),
    "to_time" TIMESTAMP(3),
    "bars_used" INTEGER,
    "input_hash" VARCHAR(64),
    "stats" JSONB,
    "split" JSONB,
    "trades" JSONB,
    "trades_total" INTEGER,
    "signals_total" INTEGER,
    "duration_ms" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMP(3),
    "finished_at" TIMESTAMP(3),

    CONSTRAINT "backtest_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alert_subscriptions" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "symbol" VARCHAR(20) NOT NULL,
    "tf" VARCHAR(4) NOT NULL,
    "kinds" VARCHAR(80) NOT NULL,
    "min_score" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "settings" JSONB NOT NULL,
    "settings_hash" VARCHAR(64) NOT NULL,
    "preset" VARCHAR(16) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "alert_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alert_deliveries" (
    "id" TEXT NOT NULL,
    "subscription_id" TEXT NOT NULL,
    "signal_id" TEXT NOT NULL,
    "status" VARCHAR(10) NOT NULL,
    "error" VARCHAR(300),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "alert_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "signal_logs_symbol_tf_bar_time_idx" ON "signal_logs"("symbol", "tf", "bar_time" DESC);

-- CreateIndex
CREATE INDEX "signal_logs_settings_hash_bar_time_idx" ON "signal_logs"("settings_hash", "bar_time" DESC);

-- CreateIndex
CREATE INDEX "signal_logs_created_at_idx" ON "signal_logs"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "signal_logs_dedupe_key" ON "signal_logs"("settings_hash", "symbol", "tf", "bar_time", "kind");

-- CreateIndex
CREATE INDEX "backtest_runs_user_id_created_at_idx" ON "backtest_runs"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "backtest_runs_status_idx" ON "backtest_runs"("status");

-- CreateIndex
CREATE INDEX "alert_subscriptions_enabled_idx" ON "alert_subscriptions"("enabled");

-- CreateIndex
CREATE UNIQUE INDEX "alert_subscriptions_user_key" ON "alert_subscriptions"("user_id", "symbol", "tf", "settings_hash");

-- CreateIndex
CREATE INDEX "alert_deliveries_subscription_id_created_at_idx" ON "alert_deliveries"("subscription_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "alert_deliveries_once" ON "alert_deliveries"("subscription_id", "signal_id");

-- AddForeignKey
ALTER TABLE "engine_settings" ADD CONSTRAINT "engine_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "backtest_runs" ADD CONSTRAINT "backtest_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_subscriptions" ADD CONSTRAINT "alert_subscriptions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_deliveries" ADD CONSTRAINT "alert_deliveries_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "alert_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_deliveries" ADD CONSTRAINT "alert_deliveries_signal_id_fkey" FOREIGN KEY ("signal_id") REFERENCES "signal_logs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

