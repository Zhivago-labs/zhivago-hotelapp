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

// ─── PERÍMETRO DA MODERAÇÃO ──────────────────────────────────────────────────
// Uma regra só para painel, API e tempo real: o admin abre conversas em que participa ou que têm
// (ou tiveram) denúncia — um "caso de moderação". Fora disso, nada de leitura por ID.

export async function isModeratedConversation(conversationId: string): Promise<boolean> {
  const found = await prisma.conversation.count({
    where: { id: conversationId, ...moderatedConversationWhere },
  });
  return found > 0;
}

export async function adminMayAccessConversation(
  adminId: string,
  conversationId: string,
  participantIds: string[]
): Promise<boolean> {
  return participantIds.includes(adminId) || (await isModeratedConversation(conversationId));
}

const ACCESS_LOG_WINDOW_MS = 30 * 60 * 1000;

/**
 * Trilha de abertura de conteúdo pela moderação (auditoria). Uma linha por admin e conversa a cada
 * 30 min — reconexões e trocas de tela não inundam o log.
 */
export async function logModerationAccess(adminId: string, conversationId: string): Promise<void> {
  const recent = await prisma.adminActionLog.findFirst({
    where: {
      adminId,
      action: 'CONVERSATION_VIEW',
      targetId: conversationId,
      createdAt: { gte: new Date(Date.now() - ACCESS_LOG_WINDOW_MS) },
    },
    select: { id: true },
  });
  if (recent) return;
  await prisma.adminActionLog.create({
    data: { adminId, action: 'CONVERSATION_VIEW', targetType: 'CONVERSATION', targetId: conversationId },
  });
}
