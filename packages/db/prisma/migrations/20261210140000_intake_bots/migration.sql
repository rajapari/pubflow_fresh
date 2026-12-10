-- Intake bots: details read from the manuscript, and the reference check.
ALTER TABLE "submissions" ADD COLUMN "extractedMetadata" JSONB;
ALTER TABLE "submissions" ADD COLUMN "referenceReport" JSONB;
