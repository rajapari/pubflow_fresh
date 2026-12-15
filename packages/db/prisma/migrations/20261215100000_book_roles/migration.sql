-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "UserRole" ADD VALUE 'PUBLISHER_MANAGER';
ALTER TYPE "UserRole" ADD VALUE 'ACQUISITIONS_EDITOR';
ALTER TYPE "UserRole" ADD VALUE 'SERIES_EDITOR';
ALTER TYPE "UserRole" ADD VALUE 'VOLUME_EDITOR';
ALTER TYPE "UserRole" ADD VALUE 'CHAPTER_AUTHOR';
ALTER TYPE "UserRole" ADD VALUE 'PROJECT_EDITOR';
ALTER TYPE "UserRole" ADD VALUE 'INDEXER';
ALTER TYPE "UserRole" ADD VALUE 'COVER_DESIGNER';
ALTER TYPE "UserRole" ADD VALUE 'RIGHTS_PERMISSIONS_MANAGER';
ALTER TYPE "UserRole" ADD VALUE 'ROYALTIES_MANAGER';

-- CreateTable
CREATE TABLE "role_assignments" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "publisherId" TEXT,
    "publicationId" TEXT,
    "submissionId" TEXT,
    "assignedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "role_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "role_assignments_tenantId_idx" ON "role_assignments"("tenantId");

-- CreateIndex
CREATE INDEX "role_assignments_userId_idx" ON "role_assignments"("userId");

-- CreateIndex
CREATE INDEX "role_assignments_submissionId_idx" ON "role_assignments"("submissionId");

-- CreateIndex
CREATE UNIQUE INDEX "role_assignments_userId_publisherId_publicationId_submissio_key" ON "role_assignments"("userId", "publisherId", "publicationId", "submissionId");

-- AddForeignKey
ALTER TABLE "role_assignments" ADD CONSTRAINT "role_assignments_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "role_assignments" ADD CONSTRAINT "role_assignments_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "role_assignments" ADD CONSTRAINT "role_assignments_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "role_assignments" ADD CONSTRAINT "role_assignments_publisherId_fkey" FOREIGN KEY ("publisherId") REFERENCES "publishers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "role_assignments" ADD CONSTRAINT "role_assignments_publicationId_fkey" FOREIGN KEY ("publicationId") REFERENCES "publications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "role_assignments" ADD CONSTRAINT "role_assignments_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Exactly one of publisher, series (publication) or book/chapter (submission).
ALTER TABLE "role_assignments" ADD CONSTRAINT "role_assignments_one_scope" CHECK (num_nonnulls("publisherId", "publicationId", "submissionId") = 1);
