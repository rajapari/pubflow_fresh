-- Tool contract and registry (X2).

-- CreateEnum
CREATE TYPE "ToolRunStatus" AS ENUM ('RUNNING', 'DONE', 'FAILED');

-- CreateTable
CREATE TABLE "tool_registrations" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "manifest" JSONB NOT NULL,
    "endpointUrl" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tool_registrations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tool_settings" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "publisherId" TEXT,
    "publicationId" TEXT,
    "toolKey" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tool_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tool_runs" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "toolKey" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "toolVersion" TEXT NOT NULL,
    "vendor" TEXT NOT NULL,
    "external" BOOLEAN NOT NULL DEFAULT false,
    "status" "ToolRunStatus" NOT NULL DEFAULT 'RUNNING',
    "suggestions" JSONB NOT NULL DEFAULT '[]',
    "report" JSONB NOT NULL DEFAULT '{}',
    "confidence" DOUBLE PRECISION,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "tool_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tool_registrations_tenantId_key_key" ON "tool_registrations"("tenantId", "key");

-- CreateIndex
CREATE INDEX "tool_settings_tenantId_toolKey_idx" ON "tool_settings"("tenantId", "toolKey");

-- One setting per tool per scope (NULLs equal through COALESCE, so the
-- organisation-wide row is unique too; Prisma can't express this).
CREATE UNIQUE INDEX "tool_settings_scope_key" ON "tool_settings"
    ("tenantId", COALESCE("publisherId", ''), COALESCE("publicationId", ''), "toolKey");

-- CreateIndex
CREATE INDEX "tool_runs_submissionId_createdAt_idx" ON "tool_runs"("submissionId", "createdAt");

-- CreateIndex
CREATE INDEX "tool_runs_tenantId_toolKey_createdAt_idx" ON "tool_runs"("tenantId", "toolKey", "createdAt");

-- AddForeignKey
ALTER TABLE "tool_registrations" ADD CONSTRAINT "tool_registrations_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tool_settings" ADD CONSTRAINT "tool_settings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tool_settings" ADD CONSTRAINT "tool_settings_publisherId_fkey" FOREIGN KEY ("publisherId") REFERENCES "publishers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tool_settings" ADD CONSTRAINT "tool_settings_publicationId_fkey" FOREIGN KEY ("publicationId") REFERENCES "publications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tool_runs" ADD CONSTRAINT "tool_runs_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
