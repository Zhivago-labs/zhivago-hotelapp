import { prisma } from './prisma.js';
import { getIO } from '../socket.js';
import { sendNotification } from '../services/notification.service.js';

/**
 * Denúncias de conversa. Qualquer participante (ou a equipe da imobiliária que atende o imóvel)
 * pode denunciar; a denúncia dá à administração acesso de leitura e tempo real à conversa.
 * A pessoa denunciada não é avisada.
 */
export const REPORT_REASONS = ['HARASSMENT', 'SPAM', 'FRAUD', 'OFFENSIVE', 'OTHER'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const REPORT_REASON_LABELS: Record<ReportReason, string> = {
  HARASSMENT: 'Assédio ou ameaça',
  SPAM: 'Spam ou propaganda',
  FRAUD: 'Golpe ou fraude',
  OFFENSIVE: 'Conteúdo ofensivo',
  OTHER: 'Outro motivo',
};

/** Sala Socket.IO em que todo admin conectado entra (ver socket.ts). */
export const ADMIN_ROOM = 'room_admins';

/** Conversa que a moderação acompanha: tem ou já teve denúncia. */
export const moderatedConversationWhere = {
  OR: [{ isReported: true }, { reports: { some: {} } }],
};

export function emitToAdmins(event: string, payload: unknown): void {
  try {
    getIO().to(ADMIN_ROOM).emit(event, payload);
  } catch {
    // socket não inicializado (scripts/testes) — o estado já está no banco
  }
}

/** Avisa todos os admins ativos (notificação no app + push, se houver aparelho). */
export async function notifyAdmins(title: string, message: string, exceptId?: string): Promise<void> {
  const admins = await prisma.user.findMany({
    where: { role: 'ADMIN', status: 'ACTIVE', ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  await Promise.all(
    admins.map((a) =>
      sendNotification({ userId: a.id, title, message, type: 'SYSTEM' }).catch((e) =>
        console.error(`Falha ao avisar admin ${a.id} sobre denúncia:`, e)
      )
    )
  );
}

/**
 * Mantém `Conversation.isReported` = existe denúncia aberta. SQL direto de propósito: um
 * `prisma.conversation.update` mexeria no `updatedAt` e a conversa pularia para o topo da lista
 * dos participantes — uma pista, para quem foi denunciado, de que algo aconteceu.
 */
export async function syncReportedFlag(conversationId: string): Promise<boolean> {
  const open = await prisma.conversationReport.count({ where: { conversationId, status: 'OPEN' } });
  await prisma.$executeRaw`UPDATE "Conversation" SET "isReported" = ${open > 0} WHERE "id" = ${conversationId}`;
  return open > 0;
}
