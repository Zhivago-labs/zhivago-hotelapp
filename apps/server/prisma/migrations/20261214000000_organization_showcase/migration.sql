-- Vitrine personalizável (Minha vitrine): rascunho e versão publicada da apresentação da página
-- pública da imobiliária, endereço curto /i/{slug} e contadores agregados (sem dado pessoal).
-- Só cria tabelas novas: nenhuma coluna existente muda e nenhum dado é copiado ou apagado.
-- Reversão: DROP TABLE "ShowcaseDailyStat"; DROP TABLE "OrganizationShowcase"; (as páginas voltam à
-- apresentação padrão derivada dos dados da organização, que continuam onde sempre estiveram).

-- CreateTable
CREATE TABLE "OrganizationShowcase" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "slug" TEXT,
    "draft" JSONB NOT NULL,
    "draftVersion" INTEGER NOT NULL DEFAULT 1,
    "draftUpdatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "draftUpdatedById" TEXT,
    "published" JSONB,
    "publishedVersion" INTEGER,
    "publishedAt" TIMESTAMP(3),
    "publishedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganizationShowcase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShowcaseDailyStat" (
    "organizationId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "event" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ShowcaseDailyStat_pkey" PRIMARY KEY ("organizationId","day","event")
);

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationShowcase_organizationId_key" ON "OrganizationShowcase"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationShowcase_slug_key" ON "OrganizationShowcase"("slug");

-- AddForeignKey
ALTER TABLE "OrganizationShowcase" ADD CONSTRAINT "OrganizationShowcase_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShowcaseDailyStat" ADD CONSTRAINT "ShowcaseDailyStat_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
