-- CreateEnum
CREATE TYPE "user_role_enum" AS ENUM ('STUDENT', 'LECTURER', 'ADMIN');
CREATE TYPE "user_status_enum" AS ENUM ('ACTIVE', 'PENDING_APPROVAL', 'SUSPENDED');
CREATE TYPE "automation_mode_enum" AS ENUM ('FULL_AUTO', 'SEMI_AUTO');
CREATE TYPE "study_room_status_enum" AS ENUM ('PENDING_APPROVAL', 'SCHEDULED', 'ACTIVE', 'CLOSED', 'REJECTED');
CREATE TYPE "study_room_type_enum" AS ENUM ('PUBLIC', 'PRIVATE', 'OFFICIAL');
CREATE TYPE "notification_category_enum" AS ENUM ('DEADLINE_REMINDER', 'CLASS_REMINDER', 'SESSION_REMINDER', 'AUTO_SCHEDULE', 'SYNC_UPDATE', 'STUDY_ROOM', 'SYSTEM_ANNOUNCEMENT', 'SECURITY');
CREATE TYPE "notification_channel_enum" AS ENUM ('IN_APP', 'BROWSER', 'EMAIL', 'TELEGRAM');
CREATE TYPE "delivery_status_enum" AS ENUM ('PENDING', 'SENT', 'FAILED', 'SKIPPED');
CREATE TYPE "registration_policy_enum" AS ENUM ('OPEN_DOMAIN', 'ADMIN_APPROVAL', 'WHITELIST_ONLY', 'CLOSED');

-- AlterTable: users
ALTER TABLE "users"
  ADD COLUMN "role" "user_role_enum" NOT NULL DEFAULT 'STUDENT',
  ADD COLUMN "status" "user_status_enum" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "email_notifications_enabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "telegram_notifications_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "browser_notifications_enabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "contact_email" VARCHAR(320),
  ADD COLUMN "telegram_link_code" VARCHAR(32),
  ADD COLUMN "automation_mode" "automation_mode_enum" NOT NULL DEFAULT 'FULL_AUTO',
  ADD COLUMN "auto_apply_school_changes" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "auto_reschedule_on_conflict" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "reminder_lead_minutes" INTEGER NOT NULL DEFAULT 15,
  ADD COLUMN "deadline_alert_hours" JSONB NOT NULL DEFAULT '[24,3,1]'::jsonb,
  ADD COLUMN "last_login_at" TIMESTAMPTZ(6),
  ADD COLUMN "last_login_method" VARCHAR(32),
  ADD COLUMN "suspended_reason" VARCHAR(255);

CREATE UNIQUE INDEX "users_telegram_link_code_key" ON "users"("telegram_link_code");
CREATE INDEX "ix_users_role_status" ON "users"("role", "status");
CREATE INDEX "ix_users_status_created" ON "users"("status", "created_at");
ALTER TABLE "users" ADD CONSTRAINT "users_reminder_lead_minutes_check" CHECK ("reminder_lead_minutes" BETWEEN 5 AND 120);

-- AlterTable: notifications
ALTER TABLE "notifications"
  ADD COLUMN "category" "notification_category_enum" NOT NULL DEFAULT 'SYSTEM_ANNOUNCEMENT',
  ADD COLUMN "action_url" VARCHAR(255),
  ADD COLUMN "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX "ix_notifications_user_category" ON "notifications"("user_id", "category", "created_at" DESC);

-- AlterTable: study_rooms
ALTER TABLE "study_rooms"
  ADD COLUMN "status" "study_room_status_enum" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "room_type" "study_room_type_enum" NOT NULL DEFAULT 'PUBLIC',
  ADD COLUMN "created_by_id" UUID,
  ADD COLUMN "scheduled_start_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "scheduled_end_at" TIMESTAMPTZ(6),
  ADD COLUMN "closed_at" TIMESTAMPTZ(6),
  ADD COLUMN "closed_by_id" UUID,
  ADD COLUMN "close_reason" VARCHAR(255),
  ADD COLUMN "approved_by_id" UUID,
  ADD COLUMN "approved_at" TIMESTAMPTZ(6);

-- Backfill existing rooms so historical attribution is preserved
UPDATE "study_rooms" SET "created_by_id" = "host_id" WHERE "created_by_id" IS NULL;
UPDATE "study_rooms" SET "status" = CASE WHEN "is_closed" THEN 'CLOSED'::"study_room_status_enum" ELSE 'ACTIVE'::"study_room_status_enum" END;

ALTER TABLE "study_rooms"
  ADD CONSTRAINT "study_rooms_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "study_rooms_closed_by_id_fkey" FOREIGN KEY ("closed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "study_rooms_schedule_window_check" CHECK ("scheduled_end_at" IS NULL OR "scheduled_end_at" > "scheduled_start_at");

CREATE INDEX "ix_study_rooms_status_schedule" ON "study_rooms"("status", "scheduled_start_at", "scheduled_end_at");
CREATE INDEX "ix_study_rooms_creator_status" ON "study_rooms"("created_by_id", "status");

-- CreateTable: notification_deliveries
CREATE TABLE "notification_deliveries" (
  "id" UUID NOT NULL,
  "notification_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "channel" "notification_channel_enum" NOT NULL,
  "status" "delivery_status_enum" NOT NULL DEFAULT 'PENDING',
  "recipient" VARCHAR(320),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "last_error" VARCHAR(255),
  "sent_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_deliveries_notification_id_fkey" FOREIGN KEY ("notification_id") REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "notification_deliveries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "uq_notification_deliveries_channel" ON "notification_deliveries"("notification_id", "channel");
CREATE INDEX "ix_notification_deliveries_status" ON "notification_deliveries"("status", "created_at");
CREATE INDEX "ix_notification_deliveries_user_channel" ON "notification_deliveries"("user_id", "channel", "created_at" DESC);

-- CreateTable: automation_runs
CREATE TABLE "automation_runs" (
  "id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "trigger" VARCHAR(64) NOT NULL,
  "strategy" VARCHAR(32) NOT NULL DEFAULT 'BACKTRACKING',
  "status" VARCHAR(32) NOT NULL,
  "blocks_created" INTEGER NOT NULL DEFAULT 0,
  "blocks_moved" INTEGER NOT NULL DEFAULT 0,
  "unscheduled_count" INTEGER NOT NULL DEFAULT 0,
  "backtracks" INTEGER NOT NULL DEFAULT 0,
  "duration_ms" INTEGER NOT NULL DEFAULT 0,
  "summary_vi" TEXT NOT NULL,
  "summary_en" TEXT NOT NULL,
  "snapshot" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "automation_runs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "automation_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "ix_automation_runs_user_created" ON "automation_runs"("user_id", "created_at" DESC);

-- CreateTable: audit_logs
CREATE TABLE "audit_logs" (
  "id" UUID NOT NULL,
  "actor_id" UUID,
  "actor_role" VARCHAR(32) NOT NULL DEFAULT 'SYSTEM',
  "action" VARCHAR(64) NOT NULL,
  "target_type" VARCHAR(64) NOT NULL,
  "target_id" VARCHAR(128),
  "ip_address" VARCHAR(64),
  "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "audit_logs_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX "ix_audit_logs_created" ON "audit_logs"("created_at" DESC);
CREATE INDEX "ix_audit_logs_actor" ON "audit_logs"("actor_id", "created_at" DESC);
CREATE INDEX "ix_audit_logs_action" ON "audit_logs"("action", "created_at" DESC);
CREATE INDEX "ix_audit_logs_target" ON "audit_logs"("target_type", "target_id");

-- CreateTable: system_policies
CREATE TABLE "system_policies" (
  "id" VARCHAR(32) NOT NULL DEFAULT 'default',
  "registration_mode" "registration_policy_enum" NOT NULL DEFAULT 'OPEN_DOMAIN',
  "allowed_email_domains" JSONB NOT NULL DEFAULT '["ued.udn.vn"]'::jsonb,
  "ued_portal_fallback_banner" BOOLEAN NOT NULL DEFAULT false,
  "room_allowed_start_hour" INTEGER NOT NULL DEFAULT 6,
  "room_allowed_end_hour" INTEGER NOT NULL DEFAULT 23,
  "room_max_duration_minutes" INTEGER NOT NULL DEFAULT 180,
  "room_max_active_per_student" INTEGER NOT NULL DEFAULT 1,
  "room_idle_timeout_minutes" INTEGER NOT NULL DEFAULT 30,
  "room_require_approval" BOOLEAN NOT NULL DEFAULT false,
  "default_automation_mode" "automation_mode_enum" NOT NULL DEFAULT 'FULL_AUTO',
  "updated_by_id" UUID,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "system_policies_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "system_policies_hours_check" CHECK ("room_allowed_start_hour" BETWEEN 0 AND 23 AND "room_allowed_end_hour" BETWEEN 1 AND 24 AND "room_allowed_start_hour" < "room_allowed_end_hour"),
  CONSTRAINT "system_policies_duration_check" CHECK ("room_max_duration_minutes" BETWEEN 15 AND 480)
);

INSERT INTO "system_policies" ("id") VALUES ('default') ON CONFLICT ("id") DO NOTHING;

-- CreateTable: access_whitelist
CREATE TABLE "access_whitelist" (
  "id" UUID NOT NULL,
  "student_id" VARCHAR(64),
  "email" VARCHAR(320),
  "full_name" VARCHAR(120),
  "role" "user_role_enum" NOT NULL DEFAULT 'STUDENT',
  "note" VARCHAR(255),
  "created_by_id" UUID,
  "claimed_by_user_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "access_whitelist_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "access_whitelist_student_id_key" ON "access_whitelist"("student_id");
CREATE UNIQUE INDEX "access_whitelist_email_key" ON "access_whitelist"("email");
CREATE INDEX "ix_access_whitelist_created" ON "access_whitelist"("created_at" DESC);
