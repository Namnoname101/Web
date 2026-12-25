-- AlterTable: users (Google OAuth2 identity)
ALTER TABLE "users" ADD COLUMN "google_id" VARCHAR(255);
CREATE UNIQUE INDEX "users_google_id_key" ON "users"("google_id");
