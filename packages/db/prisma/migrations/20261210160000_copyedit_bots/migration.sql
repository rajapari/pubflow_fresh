ALTER TABLE "copy_edits" ADD COLUMN "referenceStyle" JSONB;

CREATE TYPE "AuthorQueryStatus" AS ENUM ('SUGGESTED', 'OPEN', 'ANSWERED', 'RESOLVED', 'DISMISSED');

CREATE TABLE "author_queries" (
    "id" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "copyEditId" TEXT,
    "number" INTEGER,
    "question" TEXT NOT NULL,
    "context" TEXT,
    "status" "AuthorQueryStatus" NOT NULL DEFAULT 'SUGGESTED',
    "askedById" TEXT,
    "sentById" TEXT,
    "sentAt" TIMESTAMP(3),
    "lastReminderSentAt" TIMESTAMP(3),
    "answer" TEXT,
    "answeredById" TEXT,
    "answeredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "author_queries_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "author_queries_submissionId_idx" ON "author_queries"("submissionId");
CREATE INDEX "author_queries_status_sentAt_idx" ON "author_queries"("status", "sentAt");
ALTER TABLE "author_queries" ADD CONSTRAINT "author_queries_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "author_queries" ADD CONSTRAINT "author_queries_sentById_fkey" FOREIGN KEY ("sentById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
