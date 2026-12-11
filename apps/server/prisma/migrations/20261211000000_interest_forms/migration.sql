-- Ficha de interesse: link de uso único gerado pela equipe para um imóvel; o envio do cliente vira ExternalContact.
-- CreateTable
CREATE TABLE "InterestForm" (
    "id" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "createdById" TEXT,
    "responsibleId" TEXT,
    "contactName" TEXT,
    "contactPhone" TEXT,
    "channel" TEXT NOT NULL DEFAULT 'WHATSAPP',
    "askVisit" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "submittedAt" TIMESTAMP(3),
    "canceledAt" TIMESTAMP(3),
    "externalContactId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InterestForm_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "InterestForm_token_key" ON "InterestForm"("token");

-- CreateIndex
CREATE UNIQUE INDEX "InterestForm_externalContactId_key" ON "InterestForm"("externalContactId");

-- CreateIndex
CREATE INDEX "InterestForm_organizationId_status_createdAt_idx" ON "InterestForm"("organizationId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "InterestForm_createdById_idx" ON "InterestForm"("createdById");

-- CreateIndex
CREATE INDEX "InterestForm_responsibleId_idx" ON "InterestForm"("responsibleId");

-- CreateIndex
CREATE INDEX "InterestForm_listingId_idx" ON "InterestForm"("listingId");

-- AddForeignKey
ALTER TABLE "InterestForm" ADD CONSTRAINT "InterestForm_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InterestForm" ADD CONSTRAINT "InterestForm_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "Listing"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InterestForm" ADD CONSTRAINT "InterestForm_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "OrganizationMember"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InterestForm" ADD CONSTRAINT "InterestForm_responsibleId_fkey" FOREIGN KEY ("responsibleId") REFERENCES "OrganizationMember"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InterestForm" ADD CONSTRAINT "InterestForm_externalContactId_fkey" FOREIGN KEY ("externalContactId") REFERENCES "ExternalContact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

