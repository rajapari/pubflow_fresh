-- X1: content masters (JATS for articles, BITS for books and their parts).
CREATE TYPE "ContentMasterKind" AS ENUM ('JATS', 'BITS');

CREATE TABLE "content_masters" (
    "id" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "kind" "ContentMasterKind" NOT NULL,
    "version" INTEGER,
    "status" "JobStatus" NOT NULL DEFAULT 'QUEUED',
    "source" TEXT NOT NULL,
    "sourceManuscriptId" TEXT,
    "minioKey" TEXT,
    "editKey" TEXT,
    "media" JSONB NOT NULL DEFAULT '{}',
    "notes" JSONB NOT NULL DEFAULT '[]',
    "validation" JSONB,
    "errorMessage" TEXT,
    "isLatest" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "content_masters_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "content_masters_submissionId_version_key" ON "content_masters"("submissionId", "version");
CREATE INDEX "content_masters_submissionId_idx" ON "content_masters"("submissionId");

ALTER TABLE "content_masters" ADD CONSTRAINT "content_masters_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "content_masters" ADD CONSTRAINT "content_masters_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "outputs" ADD COLUMN "masterId" TEXT;
ALTER TABLE "outputs" ADD CONSTRAINT "outputs_masterId_fkey" FOREIGN KEY ("masterId") REFERENCES "content_masters"("id") ON DELETE SET NULL ON UPDATE CASCADE;
