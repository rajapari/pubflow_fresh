-- Publisher setup: Production Editor role, production profiles (publisher
-- defaults + journal overrides), setup files, publisher-scoped styles/templates.

-- CreateEnum
CREATE TYPE "SetupFileKind" AS ENUM ('LOGO', 'COVER', 'AUTHOR_KIT', 'FONT', 'ICC_PROFILE');

-- AlterEnum
ALTER TYPE "UserRole" ADD VALUE 'PRODUCTION_EDITOR';

-- AlterTable
ALTER TABLE "layout_templates" ADD COLUMN     "publisherId" TEXT;

-- AlterTable
ALTER TABLE "style_profiles" ADD COLUMN     "publisherId" TEXT;

-- CreateTable
CREATE TABLE "production_profiles" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "publisherId" TEXT,
    "publicationId" TEXT,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "production_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "setup_files" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "publisherId" TEXT,
    "publicationId" TEXT,
    "issueId" TEXT,
    "kind" "SetupFileKind" NOT NULL,
    "name" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "minioKey" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "uploadedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "setup_files_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "production_profiles_publisherId_key" ON "production_profiles"("publisherId");

-- CreateIndex
CREATE UNIQUE INDEX "production_profiles_publicationId_key" ON "production_profiles"("publicationId");

-- CreateIndex
CREATE INDEX "production_profiles_tenantId_idx" ON "production_profiles"("tenantId");

-- CreateIndex
CREATE INDEX "setup_files_tenantId_idx" ON "setup_files"("tenantId");

-- CreateIndex
CREATE INDEX "setup_files_publisherId_idx" ON "setup_files"("publisherId");

-- CreateIndex
CREATE INDEX "setup_files_publicationId_idx" ON "setup_files"("publicationId");

-- CreateIndex
CREATE INDEX "setup_files_issueId_idx" ON "setup_files"("issueId");

-- CreateIndex
CREATE INDEX "layout_templates_publisherId_idx" ON "layout_templates"("publisherId");

-- CreateIndex
CREATE INDEX "style_profiles_publisherId_idx" ON "style_profiles"("publisherId");

-- AddForeignKey
ALTER TABLE "style_profiles" ADD CONSTRAINT "style_profiles_publisherId_fkey" FOREIGN KEY ("publisherId") REFERENCES "publishers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "layout_templates" ADD CONSTRAINT "layout_templates_publisherId_fkey" FOREIGN KEY ("publisherId") REFERENCES "publishers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_profiles" ADD CONSTRAINT "production_profiles_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_profiles" ADD CONSTRAINT "production_profiles_publisherId_fkey" FOREIGN KEY ("publisherId") REFERENCES "publishers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_profiles" ADD CONSTRAINT "production_profiles_publicationId_fkey" FOREIGN KEY ("publicationId") REFERENCES "publications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "setup_files" ADD CONSTRAINT "setup_files_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "setup_files" ADD CONSTRAINT "setup_files_publisherId_fkey" FOREIGN KEY ("publisherId") REFERENCES "publishers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "setup_files" ADD CONSTRAINT "setup_files_publicationId_fkey" FOREIGN KEY ("publicationId") REFERENCES "publications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "setup_files" ADD CONSTRAINT "setup_files_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "issues"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One scope per row (Prisma can't express these).
ALTER TABLE "production_profiles" ADD CONSTRAINT "production_profiles_one_scope"
  CHECK (num_nonnulls("publisherId", "publicationId") = 1);
ALTER TABLE "setup_files" ADD CONSTRAINT "setup_files_one_scope"
  CHECK (num_nonnulls("publisherId", "publicationId", "issueId") = 1);
ALTER TABLE "style_profiles" ADD CONSTRAINT "style_profiles_one_scope"
  CHECK (num_nonnulls("publisherId", "publicationId") <= 1);
ALTER TABLE "layout_templates" ADD CONSTRAINT "layout_templates_one_scope"
  CHECK (num_nonnulls("publisherId", "publicationId") <= 1);
