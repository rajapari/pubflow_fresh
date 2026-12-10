-- CreateEnum
CREATE TYPE "CoAuthorAccessLevel" AS ENUM ('VIEW', 'EDIT');

-- CreateTable
CREATE TABLE "coauthor_access" (
    "id" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "level" "CoAuthorAccessLevel" NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "coauthor_access_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "coauthor_access_submissionId_email_key" ON "coauthor_access"("submissionId", "email");

-- AddForeignKey
ALTER TABLE "coauthor_access" ADD CONSTRAINT "coauthor_access_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
