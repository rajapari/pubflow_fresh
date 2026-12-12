-- Calls to outside services and how they went (X3).

-- CreateEnum
CREATE TYPE "IntegrationCallStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'RETRYING');

-- CreateTable
CREATE TABLE "integration_calls" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT,
    "service" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "subjectType" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "submissionId" TEXT,
    "status" "IntegrationCallStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "externalRef" TEXT,
    "request" JSONB,
    "response" JSONB,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "integration_calls_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "integration_calls_subjectType_subjectId_createdAt_idx" ON "integration_calls"("subjectType", "subjectId", "createdAt");

-- CreateIndex
CREATE INDEX "integration_calls_submissionId_createdAt_idx" ON "integration_calls"("submissionId", "createdAt");

-- CreateIndex
CREATE INDEX "integration_calls_tenantId_createdAt_idx" ON "integration_calls"("tenantId", "createdAt");

-- AddForeignKey
ALTER TABLE "integration_calls" ADD CONSTRAINT "integration_calls_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
