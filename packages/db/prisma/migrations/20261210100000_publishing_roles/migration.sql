-- CreateEnum
CREATE TYPE "AuthorshipResponse" AS ENUM ('CONFIRMED', 'DECLINED');

-- CreateEnum
CREATE TYPE "ArticleNoticeType" AS ENUM ('CORRECTION', 'EXPRESSION_OF_CONCERN', 'RETRACTION');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "UserRole" ADD VALUE 'MANAGING_EDITOR';
ALTER TYPE "UserRole" ADD VALUE 'GUEST_EDITOR';
ALTER TYPE "UserRole" ADD VALUE 'VENDOR_MANAGER';
ALTER TYPE "UserRole" ADD VALUE 'RESEARCH_INTEGRITY_OFFICER';
ALTER TYPE "UserRole" ADD VALUE 'CO_AUTHOR';
ALTER TYPE "UserRole" ADD VALUE 'FINANCE_MANAGER';
ALTER TYPE "UserRole" ADD VALUE 'MARKETING_MANAGER';
ALTER TYPE "UserRole" ADD VALUE 'BOARD_MEMBER';

-- AlterTable
ALTER TABLE "issues" ADD COLUMN     "acceptingSubmissions" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "description" TEXT,
ADD COLUMN     "isSpecial" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "submissionDeadline" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "publications" ADD COLUMN     "vendorId" TEXT;

-- AlterTable
ALTER TABLE "submissions" ADD COLUMN     "apcWaivedAt" TIMESTAMP(3),
ADD COLUMN     "apcWaivedById" TEXT,
ADD COLUMN     "apcWaiverReason" TEXT,
ADD COLUMN     "targetIssueId" TEXT;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "vendorId" TEXT;

-- CreateTable
CREATE TABLE "vendors" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "contactEmail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "issue_guest_editors" (
    "issueId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "issue_guest_editors_pkey" PRIMARY KEY ("issueId","userId")
);

-- CreateTable
CREATE TABLE "authorship_confirmations" (
    "id" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "userId" TEXT,
    "response" "AuthorshipResponse" NOT NULL,
    "note" TEXT,
    "respondedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "authorship_confirmations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "article_notices" (
    "id" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "type" "ArticleNoticeType" NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "article_notices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "institutional_agreements" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "emailDomains" TEXT[],
    "discountPercent" INTEGER NOT NULL,
    "validFrom" TIMESTAMP(3),
    "validUntil" TIMESTAMP(3),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "institutional_agreements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "_AgreementJournals" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL
);

-- CreateIndex
CREATE INDEX "vendors_tenantId_idx" ON "vendors"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "vendors_tenantId_name_key" ON "vendors"("tenantId", "name");

-- CreateIndex
CREATE INDEX "issue_guest_editors_userId_idx" ON "issue_guest_editors"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "authorship_confirmations_submissionId_email_key" ON "authorship_confirmations"("submissionId", "email");

-- CreateIndex
CREATE INDEX "article_notices_submissionId_idx" ON "article_notices"("submissionId");

-- CreateIndex
CREATE INDEX "institutional_agreements_tenantId_idx" ON "institutional_agreements"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "institutional_agreements_tenantId_name_key" ON "institutional_agreements"("tenantId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "_AgreementJournals_AB_unique" ON "_AgreementJournals"("A", "B");

-- CreateIndex
CREATE INDEX "_AgreementJournals_B_index" ON "_AgreementJournals"("B");

-- CreateIndex
CREATE INDEX "publications_vendorId_idx" ON "publications"("vendorId");

-- CreateIndex
CREATE INDEX "submissions_targetIssueId_idx" ON "submissions"("targetIssueId");

-- CreateIndex
CREATE INDEX "users_vendorId_idx" ON "users"("vendorId");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "publications" ADD CONSTRAINT "publications_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_targetIssueId_fkey" FOREIGN KEY ("targetIssueId") REFERENCES "issues"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_apcWaivedById_fkey" FOREIGN KEY ("apcWaivedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendors" ADD CONSTRAINT "vendors_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_guest_editors" ADD CONSTRAINT "issue_guest_editors_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "issues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_guest_editors" ADD CONSTRAINT "issue_guest_editors_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "authorship_confirmations" ADD CONSTRAINT "authorship_confirmations_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "authorship_confirmations" ADD CONSTRAINT "authorship_confirmations_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "article_notices" ADD CONSTRAINT "article_notices_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "article_notices" ADD CONSTRAINT "article_notices_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "institutional_agreements" ADD CONSTRAINT "institutional_agreements_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_AgreementJournals" ADD CONSTRAINT "_AgreementJournals_A_fkey" FOREIGN KEY ("A") REFERENCES "institutional_agreements"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_AgreementJournals" ADD CONSTRAINT "_AgreementJournals_B_fkey" FOREIGN KEY ("B") REFERENCES "publications"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Hand-written: a discount is 1–100 % of the APC.
ALTER TABLE "institutional_agreements" ADD CONSTRAINT "institutional_agreements_discount_range" CHECK ("discountPercent" BETWEEN 1 AND 100);
