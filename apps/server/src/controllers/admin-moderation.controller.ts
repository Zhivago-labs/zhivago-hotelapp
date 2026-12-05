import type { FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { validationIssues } from '../lib/validation.js';
import { sendNotification } from '../services/notification.service.js';
import { logAdminAction } from '../lib/admin-log.js';
import { computeCommercialMetrics } from '../lib/commercial-metrics.js';
import { cancelBookingCore } from './bookings.controller.js';

function adminId(request: FastifyRequest): string {
  return (request.user as { id: string }).id;
}

// ─── FINANCEIRO (valores acordados e fechamentos registrados) ────────────────
// Cálculo canônico em lib/commercial-metrics.ts — centavos, unidade e data do evento, sem
// multiplicar de novo um total já calculado. Não é receita da plataforma (não há cobrança).

export async function getRevenueStats(
  _request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const from = new Date();
  from.setMonth(from.getMonth() - 6);
  from.setDate(1);
  from.setHours(0, 0, 0, 0);

  const [bookings, negotiations] = await Promise.all([
    prisma.booking.findMany({
      // Confirmadas: pela data de confirmação; reservas antigas sem a data caem na de criação.
      where: { status: 'CONFIRMED', OR: [{ confirmedAt: { gte: from } }, { confirmedAt: null, createdAt: { gte: from } }] },
      select: { status: true, createdAt: true, confirmedAt: true, price: true, total: true, discountedPrice: true, nights: true },
    }),
    prisma.negotiation.findMany({
      where: {
        operationType: { in: ['SALE', 'MONTHLY_RENT'] },
        status: { in: ['AGREED', 'DEAL_CLOSED'] },
        OR: [{ agreedAt: { gte: from } }, { agreedAt: null, updatedAt: { gte: from } }, { dealClosedAt: { gte: from } }],
      },
      select: { operationType: true, status: true, agreedValue: true, agreedAt: true, dealClosedAt: true, updatedAt: true },
    }),
  ]);

  return reply.send(computeCommercialMetrics(bookings, negotiations, from));
}

// ─── RESERVAS (visão do admin) ────────────────────────────────────────────────

export async function getAllBookings(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const query = request.query as { status?: string; listingId?: string; page?: string };
  const page = Math.max(1, Number(query.page ?? '1'));
  const take = 20;
  const skip = (page - 1) * take;

  const where: Record<string, string> = {};
  if (query.status) where['status'] = query.status;
  if (query.listingId) where['listingId'] = query.listingId;

  const [bookings, total] = await Promise.all([
    prisma.booking.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        listing: { select: { id: true, name: true } },
        user: { select: { id: true, name: true, email: true } },
      },
      take,
      skip,
    }),
    prisma.booking.count({ where }),
  ]);

  return reply.send({ bookings, total, page, totalPages: Math.ceil(total / take) });
}

export async function forceCancelBooking(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id } = request.params as { id: string };
  const schema = z.object({ reason: z.string().min(5) });

  const parsed = schema.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: validationIssues(parsed.error) });

  // Mesmo núcleo do cancelamento de hóspede/anfitrião (lib/booking-policy + cancelBookingCore):
  // estadia finalizada protegida, negociação vinculada encerrada, registro no chat e na reserva.
  const { status, body } = await cancelBookingCore({ bookingId: id, actorId: adminId(request), actor: 'ADMIN', reason: parsed.data.reason });
  if (status !== 200) return reply.status(status).send(body);
  const updated = body;

  await logAdminAction({
    adminId: adminId(request),
    action: 'BOOKING_FORCE_CANCEL',
    targetType: 'BOOKING',
    targetId: id,
    reason: parsed.data.reason,
  });

  return reply.send(updated);
}

// ─── PROPOSTAS (visão do admin — apenas leitura) ─────────────────────────────

export async function getAllOffers(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const query = request.query as { status?: string; listingId?: string; page?: string };
  const page = Math.max(1, Number(query.page ?? '1'));
  const take = 20;
  const skip = (page - 1) * take;

  const where: Record<string, string> = {};
  if (query.status) where['status'] = query.status;
  if (query.listingId) where['listingId'] = query.listingId;

  const [offers, total] = await Promise.all([
    prisma.offer.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        listing: { select: { id: true, name: true } },
        buyer: { select: { id: true, name: true, email: true } },
      },
      take,
      skip,
    }),
    prisma.offer.count({ where }),
  ]);

  return reply.send({ offers, total, page, totalPages: Math.ceil(total / take) });
}

// ─── AVALIAÇÕES (moderação do admin) ─────────────────────────────────────────

export async function getAllReviews(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const query = request.query as { listingId?: string; page?: string };
  const page = Math.max(1, Number(query.page ?? '1'));
  const take = 20;
  const skip = (page - 1) * take;

  const where: Record<string, string> = {};
  if (query.listingId) where['listingId'] = query.listingId;

  const [reviews, total] = await Promise.all([
    prisma.review.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        listing: { select: { id: true, name: true } },
        user: { select: { id: true, name: true, email: true } },
      },
      take,
      skip,
    }),
    prisma.review.count({ where }),
  ]);

  return reply.send({ reviews, total, page, totalPages: Math.ceil(total / take) });
}

export async function adminDeleteReview(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id } = request.params as { id: string };
  const schema = z.object({ reason: z.string().optional() });
  const parsed = schema.safeParse(request.body ?? {});
  if (!parsed.success) return reply.status(400).send({ error: validationIssues(parsed.error) });

  const review = await prisma.review.findUnique({ where: { id } });
  if (!review) return reply.status(404).send({ error: 'Avaliação não encontrada.' });

  await prisma.review.delete({ where: { id } });

  await logAdminAction({
    adminId: adminId(request),
    action: 'REVIEW_DELETE',
    targetType: 'REVIEW',
    targetId: id,
    ...(parsed.data.reason !== undefined ? { reason: parsed.data.reason } : {}),
  });

  return reply.status(204).send();
}

// ─── NOTIFICAÇÃO EM MASSA ─────────────────────────────────────────────────────

const MAX_BROADCAST_RECIPIENTS = 2000;

export async function broadcastNotification(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const schema = z.object({
    title: z.string().trim().min(1).max(80),
    message: z.string().trim().min(1).max(500),
    targetStatus: z.enum(['ACTIVE', 'ALL']).default('ACTIVE'),
  });

  const parsed = schema.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: validationIssues(parsed.error) });

  const { title, message, targetStatus } = parsed.data;

  const users = await prisma.user.findMany({
    where: targetStatus === 'ALL' ? {} : { status: 'ACTIVE' },
    select: { id: true },
  });

  if (users.length > MAX_BROADCAST_RECIPIENTS) {
    return reply.status(400).send({
      error: `Muitos destinatários (${users.length}). Reduza o público-alvo — limite de ${MAX_BROADCAST_RECIPIENTS} por envio.`,
    });
  }

  const results = await Promise.allSettled(
    users.map((user) => sendNotification({ userId: user.id, title, message, type: 'SYSTEM' }))
  );
  const failedCount = results.reduce((count, result, index) => {
    if (result.status === 'fulfilled') return count;
    console.error(`Falha ao notificar usuário ${users[index]?.id} no broadcast:`, result.reason);
    return count + 1;
  }, 0);

  await logAdminAction({
    adminId: adminId(request),
    action: 'MASS_NOTIFICATION',
    targetType: 'BROADCAST',
    metadata: { recipientCount: users.length, failedCount, targetStatus },
  });

  return reply.send({ success: true, recipientCount: users.length, failedCount });
}

// ─── LOG DE AUDITORIA ─────────────────────────────────────────────────────────

export async function getAdminActionLogs(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const query = request.query as { action?: string; targetType?: string; page?: string };
  const page = Math.max(1, Number(query.page ?? '1'));
  const take = 20;
  const skip = (page - 1) * take;

  const where: Record<string, string> = {};
  if (query.action) where['action'] = query.action;
  if (query.targetType) where['targetType'] = query.targetType;

  const [logs, total] = await Promise.all([
    prisma.adminActionLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: { admin: { select: { id: true, name: true, email: true } } },
      take,
      skip,
    }),
    prisma.adminActionLog.count({ where }),
  ]);

  return reply.send({ logs, total, page, totalPages: Math.ceil(total / take) });
}
