-- Histórico do chat em páginas (P1 · Resposta previsível com bases maiores): as mensagens de uma
-- conversa são lidas da mais nova para a mais antiga por (conversationId, createdAt). O índice
-- composto substitui o de conversationId sozinho (que vira prefixo redundante).
CREATE INDEX "Message_conversationId_createdAt_idx" ON "Message"("conversationId", "createdAt");
DROP INDEX IF EXISTS "Message_conversationId_idx";
