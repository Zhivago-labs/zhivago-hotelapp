import { prisma } from './prisma.js';
import { getIO } from '../socket.js';
import { sendNotification } from '../services/notification.service.js';
import { loadSnapshot } from './negotiations.js';
import { ADMIN_ROOM, isModeratedConversation } from './chat-reports.js';

/**
 * Publicação dos eventos da fila (ver lib/outbox.ts). Cada handler é seguro para repetir: só
 * lê o que já está gravado e emite de novo — os clientes deduplicam mensagens por `id`.
 * Socket indisponível conta como falha (vai para retentativa), não como sucesso silencioso.
 */

function io() {
  return getIO(); // lança se o socket não estiver inicializado → retentativa
}

async function emitMessage({ messageId }: { messageId: string }): Promise<void> {
  const message = await prisma.message.findUnique({
    where: { id: messageId },
    include: {
      sender: { select: { id: true, name: true, avatar: true } },
      conversation: { select: { id: true, participants: { select: { id: true } } } },
    },
  });
  if (!message) return; // apagada junto com a conversa — nada a publicar
  const { conversation, ...payload } = message;
  const server = io();
  for (const p of conversation.participants) server.to(`room_${p.id}`).emit('receiveMessage', payload);
  if (await isModeratedConversation(conversation.id)) server.to(ADMIN_ROOM).emit('receiveMessage', payload);
}

async function emitNegotiation({ negotiationId, userIds }: { negotiationId: string; userIds: string[] }): Promise<void> {
  const exists = await prisma.negotiation.count({ where: { id: negotiationId } });
  if (!exists) return;
  const snapshot = await loadSnapshot(negotiationId);
  const server = io();
  for (const id of new Set(userIds)) server.to(`room_${id}`).emit('negotiationUpdated', snapshot);
}

async function emitEvent({ userIds, event, data }: { userIds: string[]; event: string; data: unknown }): Promise<void> {
  const server = io();
  for (const id of new Set(userIds)) server.to(`room_${id}`).emit(event, data);
}

async function notify({ userId, title, message, kind }: { userId: string; title: string; message: string; kind: string }): Promise<void> {
  const user = await prisma.user.count({ where: { id: userId } });
  if (!user) return;
  await sendNotification({ userId, title, message, type: kind });
}

export const outboxHandlers: Record<string, (payload: any) => Promise<void>> = {
  EMIT_MESSAGE: emitMessage,
  EMIT_NEGOTIATION: emitNegotiation,
  EMIT_EVENT: emitEvent,
  NOTIFY: notify,
};
