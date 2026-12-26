-- AlterTable: users (separate self-chosen username from verified UED student_id)
ALTER TABLE "users" ADD COLUMN "username" VARCHAR(64);
CREATE UNIQUE INDEX "users_username_key" ON "users"("username");
