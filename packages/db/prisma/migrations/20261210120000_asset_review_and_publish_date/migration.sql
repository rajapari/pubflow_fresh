-- A person's approve/revise decision on a file. The image-check bot never
-- changes the status of a file once this is set.
ALTER TABLE "assets" ADD COLUMN "reviewedAt" TIMESTAMP(3),
ADD COLUMN "reviewedById" TEXT;

-- When this article itself went public: an issue can now be published in
-- several rounds, so the issue's own date is only its first one.
ALTER TABLE "submissions" ADD COLUMN "publishedAt" TIMESTAMP(3);

UPDATE "submissions" s SET "publishedAt" = i."publishedAt"
FROM "issues" i
WHERE s."issueId" = i."id" AND s."status" = 'PUBLISHED';

-- Decisions people had already made: an approval the bot would not have
-- given (it found problems, or never checked the file), or a requested
-- revision that is still open.
UPDATE "assets" SET "reviewedAt" = CURRENT_TIMESTAMP
WHERE ("status" = 'APPROVED' AND "metadata"->'validation'->'issues' IS DISTINCT FROM '[]'::jsonb)
   OR ("status" = 'NEEDS_REVISION' AND "metadata" ? 'rejectionReason');
