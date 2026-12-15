ALTER TABLE "OrganizationShowcase" ADD COLUMN "slugPublished" BOOLEAN NOT NULL DEFAULT false;

-- Preserve endereços que já eram públicos quando esta migração foi aplicada.
UPDATE "OrganizationShowcase" SET "slugPublished" = true
WHERE "slug" IS NOT NULL AND "publishedAt" IS NOT NULL;
