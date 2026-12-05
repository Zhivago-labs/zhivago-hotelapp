import type { FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { validationIssues } from '../lib/validation.js';
import { logAdminAction } from '../lib/admin-log.js';
import { sendNotification } from '../services/notification.service.js';
import { emitToAdmins, syncReportedFlag } from '../lib/chat-reports.js';

function adminId(request: FastifyRequest): string {
  return (request.user as { id: string }).id;
}

// ─── DENÚNCIAS DE UMA CONVERSA ───────────────────────────────────────────────

/**
 * Painel lateral da Central de Conversas do admin: as denúncias (abertas e já analisadas) e os
 * participantes com e-mail/situação, para a moderação agir na conta se precisar.
 */
export async function getConversationReports(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id } = request.params as { id: string };

  const conversation = await prisma.conversation.findUnique({
    where: { id },
    select: {
      id: true,
      isReported: true,
      isClosed: true,
      closedBy: true,
      property: { select: { id: true, name: true, organization: { select: { id: true, name: true } } } },
      participants: { select: { id: true, name: true, email: true, avatar: true, role: true, status: true } },
      reports: {
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          reason: true,
          details: true,
          status: true,
          createdAt: true,
          resolvedAt: true,
          resolutionNote: true,
          reporter: { select: { id: true, name: true, email: true } },
          resolvedBy: { select: { id: true, name: true } },
        },
      },
    },
  });
  if (!conversation) return reply.status(404).send({ error: 'Conversa não encontrada.' });

  return reply.send(conversation);
}

// ─── RESOLVER / DESCARTAR DENÚNCIA ───────────────────────────────────────────

const resolveSchema = z.object({
  status: z.enum(['RESOLVED', 'DISMISSED']),
  note: z.string().trim().max(1000).optional(),
});

export async function resolveConversationReport(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id } = request.params as { id: string };
  const parsed = resolveSchema.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: validationIssues(parsed.error) });

  const report = await prisma.conversationReport.findUnique({
    where: { id },
    select: { id: true, status: true, conversationId: true, reporterId: true },
  });
  if (!report) return reply.status(404).send({ error: 'Denúncia não encontrada.' });
  if (report.status !== 'OPEN') return reply.status(409).send({ error: 'Esta denúncia já foi analisada.' });

  const updated = await prisma.conversationReport.update({
    where: { id },
    data: {
      status: parsed.data.status,
      resolutionNote: parsed.data.note || null,
      resolvedById: adminId(request),
      resolvedAt: new Date(),
    },
    select: { id: true, status: true, resolvedAt: true, resolutionNote: true },
  });
  const stillOpen = await syncReportedFlag(report.conversationId);

  // Quem denunciou fica sabendo que foi analisado (sem detalhar a decisão sobre a outra parte).
  await sendNotification({
    userId: report.reporterId,
    title: 'Sua denúncia foi analisada',
    message: 'A administração analisou a conversa que você denunciou. Obrigado por ajudar a manter a plataforma segura.',
    type: 'SYSTEM',
  }).catch((e) => console.error('Falha ao avisar autor da denúncia:', e));

  await logAdminAction({
    adminId: adminId(request),
    action: parsed.data.status === 'RESOLVED' ? 'REPORT_RESOLVE' : 'REPORT_DISMISS',
    targetType: 'CONVERSATION',
    targetId: report.conversationId,
    ...(parsed.data.note ? { reason: parsed.data.note } : {}),
    metadata: { reportId: id },
  });

  emitToAdmins('conversationUpdated', { conversationId: report.conversationId });

  return reply.send({ ...updated, conversationStillReported: stillOpen });
}
