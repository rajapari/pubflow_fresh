-- AlterTable
ALTER TABLE "manuscripts" ADD COLUMN     "baseVersionId" TEXT,
ADD COLUMN     "conflict" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "diffStats" JSONB,
ADD COLUMN     "restoredFromId" TEXT,
ADD COLUMN     "savedByRole" TEXT,
ADD COLUMN     "source" TEXT,
ADD COLUMN     "stage" TEXT;

-- CreateTable
CREATE TABLE "file_locks" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "fileKind" TEXT NOT NULL DEFAULT 'manuscript',
    "userId" TEXT NOT NULL,
    "lockToken" TEXT,
    "acquiredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "file_locks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "file_locks_tenantId_idx" ON "file_locks"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "file_locks_submissionId_fileKind_key" ON "file_locks"("submissionId", "fileKind");

-- AddForeignKey
ALTER TABLE "file_locks" ADD CONSTRAINT "file_locks_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_locks" ADD CONSTRAINT "file_locks_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_locks" ADD CONSTRAINT "file_locks_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

