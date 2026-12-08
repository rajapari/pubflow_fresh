-- proofReview.submit used to overwrite every proof review's status with
-- SUBMITTED, so the reviewer's actual decision (APPROVED / NEEDS_REVISION /
-- REJECTED) survived only in the workflow log entry it wrote alongside.
-- Restore it from there. Rows with no matching log entry stay SUBMITTED,
-- which the app treats as "decided, not approved".
UPDATE "proof_reviews" pr
SET "status" = (wl."metadata"->>'decision')::"ProofReviewStatus"
FROM (
  SELECT DISTINCT ON ("metadata"->>'reviewId')
         "metadata"->>'reviewId' AS review_id,
         "metadata"
  FROM "workflow_logs"
  WHERE "metadata"->>'reviewId' IS NOT NULL
    AND "metadata"->>'decision' IN ('APPROVED', 'REJECTED', 'NEEDS_REVISION')
  ORDER BY "metadata"->>'reviewId', "createdAt" DESC
) wl
WHERE pr."status" = 'SUBMITTED'
  AND pr."id" = wl.review_id;
