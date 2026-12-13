-- X4: configurable workflows. New stages for books and edited volumes, the
-- workflow each submission follows, and a chapter's volume.
ALTER TYPE "SubmissionStatus" ADD VALUE IF NOT EXISTS 'PROPOSAL_REVIEW';
ALTER TYPE "SubmissionStatus" ADD VALUE IF NOT EXISTS 'CONTRACT';
ALTER TYPE "SubmissionStatus" ADD VALUE IF NOT EXISTS 'MANUSCRIPT_DELIVERY';
ALTER TYPE "SubmissionStatus" ADD VALUE IF NOT EXISTS 'DEVELOPMENTAL_EDIT';
ALTER TYPE "SubmissionStatus" ADD VALUE IF NOT EXISTS 'CHAPTERS_IN_PROGRESS';
ALTER TYPE "SubmissionStatus" ADD VALUE IF NOT EXISTS 'READY_FOR_ASSEMBLY';
ALTER TYPE "SubmissionStatus" ADD VALUE IF NOT EXISTS 'ASSEMBLY';
ALTER TYPE "SubmissionStatus" ADD VALUE IF NOT EXISTS 'INDEXING';
ALTER TYPE "SubmissionStatus" ADD VALUE IF NOT EXISTS 'FINAL_PROOFS';

ALTER TABLE "submissions" ADD COLUMN "workflowKey" TEXT NOT NULL DEFAULT 'journal-article';
ALTER TABLE "submissions" ADD COLUMN "parentId" TEXT;

-- Articles already aimed at a special issue follow that workflow.
UPDATE "submissions" s SET "workflowKey" = 'special-issue-article'
  FROM "issues" i WHERE i."id" = COALESCE(s."targetIssueId", s."issueId") AND i."isSpecial" = true;

CREATE INDEX "submissions_parentId_idx" ON "submissions"("parentId");
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_parentId_fkey"
  FOREIGN KEY ("parentId") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
