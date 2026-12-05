-- Corretor que muda de imobiliária (P1): um vínculo ATIVO por vez, vínculos anteriores preservados.
-- Antes: OrganizationMember.userId era único para sempre — quem saía não podia entrar em outra equipe.

-- Quando saiu da equipe (quem já está inativo herda a última atualização como melhor estimativa).
ALTER TABLE "OrganizationMember" ADD COLUMN "leftAt" TIMESTAMP(3);
UPDATE "OrganizationMember" SET "leftAt" = "updatedAt" WHERE "status" <> 'ACTIVE';

-- Fim do "um vínculo para sempre".
DROP INDEX "OrganizationMember_userId_key";

-- Um vínculo por imobiliária (voltar para a mesma reativa o antigo) e busca por pessoa.
CREATE UNIQUE INDEX "OrganizationMember_userId_organizationId_key" ON "OrganizationMember"("userId", "organizationId");
CREATE INDEX "OrganizationMember_userId_idx" ON "OrganizationMember"("userId");

-- No máximo um vínculo ATIVO por pessoa (o Prisma não descreve índice parcial; fica só aqui).
CREATE UNIQUE INDEX "OrganizationMember_userId_active_key" ON "OrganizationMember"("userId") WHERE "status" = 'ACTIVE';
