-- Construtor da vitrine: histórico das versões publicadas, links de campanha (só totais) e a
-- autorização de contato dada no formulário “Encontre meu imóvel”.
-- Só acrescenta: duas tabelas e três colunas opcionais. Nenhum dado existente muda.
-- Reversão: DROP TABLE "ShowcaseVersion"; DROP TABLE "ShowcaseCampaign";
--   ALTER TABLE "ExternalContact" DROP COLUMN "consentAt", DROP COLUMN "consentText", DROP COLUMN "campaign";

-- AlterTable
ALTER TABLE "ExternalContact" ADD COLUMN "consentAt" TIMESTAMP(3), ADD COLUMN "consentText" TEXT, ADD COLUMN "campaign" TEXT;

-- CreateTable
CREATE TABLE "ShowcaseVersion" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "config" JSONB NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedById" TEXT,

    CONSTRAINT "ShowcaseVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShowcaseCampaign" (
    "organizationId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "views" INTEGER NOT NULL DEFAULT 0,
    "whatsappClicks" INTEGER NOT NULL DEFAULT 0,
    "forms" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShowcaseCampaign_pkey" PRIMARY KEY ("organizationId","code")
);

-- CreateIndex
CREATE INDEX "ShowcaseVersion_organizationId_publishedAt_idx" ON "ShowcaseVersion"("organizationId", "publishedAt");

-- AddForeignKey
ALTER TABLE "ShowcaseVersion" ADD CONSTRAINT "ShowcaseVersion_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShowcaseCampaign" ADD CONSTRAINT "ShowcaseCampaign_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
