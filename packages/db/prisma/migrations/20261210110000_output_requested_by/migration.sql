-- AlterTable
ALTER TABLE "outputs" ADD COLUMN     "requestedById" TEXT;

-- AddForeignKey
ALTER TABLE "outputs" ADD CONSTRAINT "outputs_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

