-- Segurança: quem já saiu da imobiliária deixa de ser o responsável atual das oportunidades
-- encerradas que ficaram com ele. Antes, se o cliente voltasse a chamar, a conversa nova, a reserva
-- e a proposta iam para o ex-integrante. O vínculo continua no histórico (só fecha a atribuição).
UPDATE "LeadAssignment" a
SET "unassignedAt" = COALESCE(m."leftAt", now()), "reason" = 'Integrante saiu da organização.'
FROM "OrganizationMember" m
WHERE a."brokerId" = m."id" AND a."unassignedAt" IS NULL AND m."status" <> 'ACTIVE';
