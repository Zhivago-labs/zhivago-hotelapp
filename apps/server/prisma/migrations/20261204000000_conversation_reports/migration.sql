-- Denúncias de conversa com autor, motivo e resolução (antes era só Conversation.isReported).
CREATE TABLE "ConversationReport" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "reporterId" TEXT NOT NULL,
    "reason" TEXT NOT NULL DEFAULT 'OTHER',
    "details" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "resolvedById" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolutionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConversationReport_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ConversationReport_conversationId_status_idx" ON "ConversationReport"("conversationId", "status");
CREATE INDEX "ConversationReport_status_createdAt_idx" ON "ConversationReport"("status", "createdAt");

ALTER TABLE "ConversationReport" ADD CONSTRAINT "ConversationReport_conversationId_fkey"
    FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ConversationReport" ADD CONSTRAINT "ConversationReport_reporterId_fkey"
    FOREIGN KEY ("reporterId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ConversationReport" ADD CONSTRAINT "ConversationReport_resolvedById_fkey"
    FOREIGN KEY ("resolvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Denúncias antigas (só a flag): viram uma denúncia ABERTA em nome do dono do imóvel, que era o
-- único que podia denunciar. Sem dono (não deveria existir), a flag continua dando acesso.
INSERT INTO "ConversationReport" ("id", "conversationId", "reporterId", "reason", "status", "createdAt")
SELECT gen_random_uuid()::text, c."id", l."ownerId", 'OTHER', 'OPEN', c."updatedAt"
FROM "Conversation" c
JOIN "Listing" l ON l."id" = c."propertyId"
WHERE c."isReported" = true AND l."ownerId" IS NOT NULL;
