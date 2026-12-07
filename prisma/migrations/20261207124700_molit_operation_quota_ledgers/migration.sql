-- G8.4-FIX — MOLIT API 오퍼레이션별 잔여 쿼터 분리 원장 (운영 DB 미적용, G8.5 승인 후 적용)

CREATE TABLE "daily_molit_operation_quota_ledgers" (
    "id" SERIAL NOT NULL,
    "kst_date" TEXT NOT NULL,
    "operation_key" TEXT NOT NULL,
    "daily_limit" INTEGER NOT NULL DEFAULT 10000,
    "cron_reserve" INTEGER NOT NULL DEFAULT 2000,
    "reserved_calls" INTEGER NOT NULL DEFAULT 0,
    "consumed_calls" INTEGER NOT NULL DEFAULT 0,
    "uncertain_calls" INTEGER NOT NULL DEFAULT 0,
    "provider_reported_remaining" INTEGER,
    "provider_reported_at" TIMESTAMP(3),
    "provider_reset_confirmed" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "daily_molit_operation_quota_ledgers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "daily_molit_operation_quota_ledgers_kst_date_operation_key_key" ON "daily_molit_operation_quota_ledgers"("kst_date", "operation_key");
CREATE INDEX "daily_molit_operation_quota_ledgers_kst_date_idx" ON "daily_molit_operation_quota_ledgers"("kst_date");
