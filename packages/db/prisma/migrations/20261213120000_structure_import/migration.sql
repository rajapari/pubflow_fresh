-- X4: importing a publisher's structure from their metadata files.
ALTER TABLE "submissions" ADD COLUMN "importRef" TEXT;
ALTER TABLE "submissions" ADD COLUMN "importedMetadata" JSONB;
CREATE UNIQUE INDEX "submissions_tenantId_importRef_key" ON "submissions"("tenantId", "importRef");

CREATE TABLE "import_mappings" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mapping" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "import_mappings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "import_mappings_tenantId_name_key" ON "import_mappings"("tenantId", "name");
ALTER TABLE "import_mappings" ADD CONSTRAINT "import_mappings_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
