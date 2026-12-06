-- G8.1 NATIONAL_SYNC_ENGINE_V1 — 전국 공통 수집 엔진 영속화 테이블 (운영 DB 미적용, G8.2 승인 후 적용)

-- 1. DB 기반 분산 락 & Fencing Token
CREATE TABLE "sync_distributed_locks" (
    "id" SERIAL NOT NULL,
    "lock_key" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "fencing_token" INTEGER NOT NULL DEFAULT 1,
    "acquired_at" TIMESTAMP(3) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sync_distributed_locks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "sync_distributed_locks_lock_key_key" ON "sync_distributed_locks"("lock_key");
CREATE INDEX "sync_distributed_locks_expires_at_idx" ON "sync_distributed_locks"("expires_at");

-- 2. 원자적 작업 큐 & 체크포인트
CREATE TABLE "sync_task_queue" (
    "id" SERIAL NOT NULL,
    "task_key" TEXT NOT NULL,
    "dataset" TEXT NOT NULL,
    "lawd_cd" TEXT NOT NULL,
    "deal_ymd" TEXT NOT NULL,
    "priority" TEXT NOT NULL DEFAULT 'CRON',
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "max_retries" INTEGER NOT NULL DEFAULT 3,
    "next_retry_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" TEXT,
    "last_page" INTEGER NOT NULL DEFAULT 0,
    "fetched_count" INTEGER NOT NULL DEFAULT 0,
    "inserted_count" INTEGER NOT NULL DEFAULT 0,
    "updated_count" INTEGER NOT NULL DEFAULT 0,
    "last_fencing_token" INTEGER,
    "claimed_by" TEXT,
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sync_task_queue_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "sync_task_queue_task_key_key" ON "sync_task_queue"("task_key");
CREATE INDEX "sync_task_queue_status_priority_next_retry_at_idx" ON "sync_task_queue"("status", "priority", "next_retry_at");
CREATE INDEX "sync_task_queue_lawd_cd_deal_ymd_idx" ON "sync_task_queue"("lawd_cd", "deal_ymd");

-- 3. MOLIT 일일 무료 쿼터 중앙 원장 (KST 기준)
CREATE TABLE "daily_molit_quota_ledgers" (
    "id" SERIAL NOT NULL,
    "kst_date" TEXT NOT NULL,
    "daily_limit" INTEGER NOT NULL DEFAULT 10000,
    "cron_reserve" INTEGER NOT NULL DEFAULT 2000,
    "reserved_calls" INTEGER NOT NULL DEFAULT 0,
    "consumed_calls" INTEGER NOT NULL DEFAULT 0,
    "uncertain_calls" INTEGER NOT NULL DEFAULT 0,
    "cron_calls_used" INTEGER NOT NULL DEFAULT 0,
    "backfill_calls_used" INTEGER NOT NULL DEFAULT 0,
    "provider_reported_remaining" INTEGER,
    "provider_reported_at" TIMESTAMP(3),
    "provider_reset_confirmed" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "daily_molit_quota_ledgers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "daily_molit_quota_ledgers_kst_date_key" ON "daily_molit_quota_ledgers"("kst_date");

-- 4. 전국 공통 수집 지역 상태
CREATE TABLE "national_sync_region_states" (
    "id" SERIAL NOT NULL,
    "sido_code" TEXT NOT NULL,
    "lawd_cd" TEXT NOT NULL,
    "collect_sale" BOOLEAN NOT NULL DEFAULT true,
    "collect_rent" BOOLEAN NOT NULL DEFAULT true,
    "auto_sync_enabled" BOOLEAN NOT NULL DEFAULT false,
    "cron_registered" BOOLEAN NOT NULL DEFAULT false,
    "last_success_at" TIMESTAMP(3),
    "last_collected_ym" TEXT,
    "error_status" TEXT NOT NULL DEFAULT 'OK',
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "next_retry_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "national_sync_region_states_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "national_sync_region_states_lawd_cd_key" ON "national_sync_region_states"("lawd_cd");
CREATE INDEX "national_sync_region_states_sido_code_auto_sync_enabled_idx" ON "national_sync_region_states"("sido_code", "auto_sync_enabled");
