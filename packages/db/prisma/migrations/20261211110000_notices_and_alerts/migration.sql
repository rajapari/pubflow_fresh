ALTER TABLE "article_notices" ADD COLUMN "doi" TEXT, ADD COLUMN "crossref" TEXT;

CREATE TYPE "AlertFrequency" AS ENUM ('DAILY', 'WEEKLY');

CREATE TABLE "alert_subscriptions" (
    "id" TEXT NOT NULL,
    "publicationId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "frequency" "AlertFrequency" NOT NULL DEFAULT 'WEEKLY',
    "token" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmedAt" TIMESTAMP(3),
    "lastSentAt" TIMESTAMP(3),
    CONSTRAINT "alert_subscriptions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "alert_subscriptions_token_key" ON "alert_subscriptions"("token");
CREATE UNIQUE INDEX "alert_subscriptions_publicationId_email_key" ON "alert_subscriptions"("publicationId", "email");
ALTER TABLE "alert_subscriptions" ADD CONSTRAINT "alert_subscriptions_publicationId_fkey"
  FOREIGN KEY ("publicationId") REFERENCES "publications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
