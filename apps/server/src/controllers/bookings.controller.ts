import type { FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { validationIssues } from '../lib/validation.js';
import { isWriteConflict } from '../lib/db-errors.js';
import { ensureLeadTx, getCurrentAssignment, canManageListingConversation, closeLeadForDealOutcome } from '../lib/leads.js';
import { canManageOrgListing } from './listings.controller.js';
import { closeNegotiationsForBookingTx } from '../lib/negotiations.js';
import { formatBookingDate, isRequestExpired, isStayFinished, overlappingStay } from '../lib/bookings.js';
import { isChatBlocked } from '../lib/chat-blocks.js';
import { BOOKING_TERMS_VERSION, checkNewBookingRequest, discountProblem, listingAcceptsBookings, priceAdjustmentAllowed } from '../lib/booking-policy.js';
import { findOrCreateCustomerConversation } from '../lib/conversations.js';
import { enqueue, kickOutbox, notifyEvents, type OutboxEvent } from '../lib/outbox.js';

/**
 * Reservas (diária). Regras de elegibilidade e de transição em lib/booking-policy.ts.
 * Cada decisão (pedido, aprovação, recusa, cancelamento, ajuste) grava, na MESMA transação, o
 * estado da reserva, o card/mensagem no chat e os eventos de publicação (lib/outbox.ts). Push ou
 * socket fora do ar não transformam uma operação gravada em erro para o usuário.
 */

type Tx = Prisma.TransactionClient;

/** Conversa do hóspede sobre o imóvel — uma por cliente e anúncio (lib/conversations.ts). */
function findGuestConversation(db: Tx | typeof prisma, listingId: string, guestId: string) {
  return db.conversation.findFirst({
    where: { propertyId: listingId, participants: { some: { id: guestId } } },
    include: { participants: { select: { id: true } } },
    orderBy: { createdAt: 'asc' },
  });
}

/**
 * Fecha o card da solicitação (BOOKING_REQUEST → `resolvedType`) e grava a mensagem do desfecho,
 * dentro da transação da decisão. Devolve os eventos de publicação.
 */
async function resolveBookingInChatTx(
  tx: Tx,
  booking: { id: string; listingId: string; userId: string },
  actorId: string,
  resolvedType: 'BOOKING_APPROVED' | 'BOOKING_REJECTED' | 'BOOKING_CANCELLED',
  text: string
): Promise<OutboxEvent[]> {
  const conversation = await findGuestConversation(tx, booking.listingId, booking.userId);
  if (!conversation) return [];

  await tx.message.updateMany({
    where: { conversationId: conversation.id, type: 'BOOKING_REQUEST', metadata: { contains: booking.id } },
    data: { type: resolvedType },
  });
  const cards = await tx.message.findMany({
    where: { conversationId: conversation.id, type: resolvedType, metadata: { contains: booking.id } },
    select: { id: true, type: true, conversationId: true },
  });
  const message = await tx.message.create({
    data: { content: text, type: 'TEXT', senderId: actorId, conversationId: conversation.id },
    select: { id: true },
  });
  await tx.conversation.update({ where: { id: conversation.id }, data: { updatedAt: new Date() } });

  const userIds = conversation.participants.map((p) => p.id);
  return [
    ...cards.map((card) => ({ type: 'EMIT_EVENT' as const, payload: { userIds, event: 'messageUpdated', data: card } })),
    { type: 'EMIT_MESSAGE' as const, payload: { messageId: message.id } },
  ];
}

/** Quem atende a reserva pelo lado do anúncio: dono (PF) ou responsável atual do Lead (imobiliária). */
async function resolveListingContact(db: Tx, listing: { ownerId: string | null }, leadId: string | null): Promise<string | null> {
  if (!leadId) return listing.ownerId;
  const assignment = await getCurrentAssignment(leadId, db);
  if (!assignment) return null;
  const broker = await db.organizationMember.findUnique({ where: { id: assignment.brokerId } });
  return broker?.userId ?? null;
}

const SERIALIZATION_RETRIES = 3;
function isSerializationFailure(error: unknown): boolean {
  return isWriteConflict(error);
}
/** P2002 vindo de outra requisição criando o mesmo lead (repetir reaproveita o lead); não a chave do pedido. */
async function isLeadCreationRace(error: unknown, userId: string, clientRequestId: string | undefined): Promise<boolean> {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  if (!clientRequestId) return true;
  const previous = await prisma.booking.findUnique({ where: { userId_clientRequestId: { userId, clientRequestId } } });
  return !previous;
}

// ─── CRIAR RESERVA ───────────────────────────────────────────────────────────────────────────

// Contrato (lib/api-contract.ts): só o dia conta. Aceita "AAAA-MM-DD" (site, busca) e a data com
// hora em ISO que o app sempre mandou — a hora é descartada.
const stayDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })], { error: 'Data inválida. Use AAAA-MM-DD.' });
const createSchema = z.object({
  startDate: stayDate,
  endDate: stayDate,
  estimatedTotal: z.number().finite().nonnegative().optional(),
  guests: z.number().int().min(1).max(100).optional(),
  // Chave de idempotência do cliente (também aceita no header Idempotency-Key).
  clientRequestId: z.string().trim().min(8).max(100).optional(),
});

/** Reenvio do mesmo pedido: devolve a reserva já gravada (200), com a conversa dela. */
async function replay(reply: FastifyReply, booking: { id: string; listingId: string; userId: string }) {
  const conversation = await findGuestConversation(prisma, booking.listingId, booking.userId);
  const full = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } });
  return reply.status(200).send({ booking: full, conversationId: conversation?.id ?? null, replayed: true });
}

export async function createBooking(request: FastifyRequest, reply: FastifyReply) {
  const { id: userId, role } = request.user as { id: string; role: string };
  if (role === 'ADMIN') {
    return reply.status(403).send({ error: 'Administradores não podem fazer reservas.' });
  }
  const { id: listingId } = request.params as { id: string };

  const parsed = createSchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.status(400).send({ error: validationIssues(parsed.error) });
  }
  const header = request.headers['idempotency-key'];
  const clientRequestId = parsed.data.clientRequestId ?? (typeof header === 'string' && header.trim() ? header.trim().slice(0, 100) : undefined);

  if (clientRequestId) {
    const previous = await prisma.booking.findUnique({ where: { userId_clientRequestId: { userId, clientRequestId } } });
    if (previous) return replay(reply, previous);
  }

  const startDate = new Date(parsed.data.startDate.slice(0, 10));
  const endDate = new Date(parsed.data.endDate.slice(0, 10));

  const listing = await prisma.listing.findUnique({ where: { id: listingId } });
  if (!listing) return reply.status(404).send({ error: 'Imóvel não encontrado.' });

  const check = checkNewBookingRequest(listing, { startDate, endDate, guests: parsed.data.guests });
  if (check.status !== undefined) return reply.status(check.status).send({ error: check.error });
  const { nights } = check;

  // Bloqueio de chat (lib/chat-blocks.ts): a reserva abre/usa a conversa com o anunciante.
  const contactIds = [userId, listing.ownerId, listing.agentId].filter((id): id is string => !!id);
  if (await isChatBlocked(contactIds, listing.organizationId)) {
    return reply.status(403).send({ error: 'Não é possível fazer reservas com este anunciante.' });
  }

  const nightlyRateSnapshot = listing.price;
  const cleaningFeeSnapshot = listing.cleaningFee ?? 0;
  const subtotal = nightlyRateSnapshot * nights;
  const total = Math.round((subtotal + cleaningFeeSnapshot) * 100) / 100;
  if (parsed.data.estimatedTotal !== undefined && parsed.data.estimatedTotal !== total) {
    return reply.status(409).send({ error: 'O valor mudou. Atualize o anúncio para conferir o novo total antes de solicitar.' });
  }

  // Mesmo pedido já em aberto (mesmas datas) sem chave: trata como reenvio, não como pedido novo.
  const samePending = await prisma.booking.findFirst({
    where: { listingId, userId, status: 'PENDING', startDate, endDate },
  });
  if (samePending) return replay(reply, samePending);

  try {
    let result: { booking: Awaited<ReturnType<typeof prisma.booking.create>>; conversationId: string } | null = null;
    for (let attempt = 1; !result; attempt++) {
      try {
        // Serializable: checagem de sobreposição com confirmadas + criação atômicas. Na mesma
        // transação: lead (CRM), conversa estável, card da solicitação e eventos de publicação —
        // se a reserva não for gravada, nenhum deles fica para trás.
        result = await prisma.$transaction(async (tx) => {
          const overlapping = await tx.booking.count({
            where: { listingId, status: 'CONFIRMED', ...overlappingStay(startDate, endDate) },
          });
          if (overlapping > 0) throw new Error('OVERLAP');

          // Lead só para imóvel de imobiliária; idempotente por cliente+anúncio.
          const leadId = listing.organizationId
            ? (await ensureLeadTx(tx, { userId, listingId, organizationId: listing.organizationId, source: 'BOOKING' })).lead.id
            : null;
          const contactId = await resolveListingContact(tx, listing, leadId);

          const booking = await tx.booking.create({
            data: {
              startDate, endDate, userId, listingId, leadId,
              price: total, nightlyRateSnapshot, nights, cleaningFeeSnapshot, subtotal, total,
              guests: parsed.data.guests ?? null,
              termsVersion: BOOKING_TERMS_VERSION,
              clientRequestId: clientRequestId ?? null,
            },
          });

          const { conversation } = await findOrCreateCustomerConversation(tx, { listingId, customerId: userId, contactId, leadId });
          const card = await tx.message.create({
            data: {
              content: `Solicitação de Reserva: ${formatBookingDate(startDate)} até ${formatBookingDate(endDate)}`,
              type: 'BOOKING_REQUEST',
              metadata: JSON.stringify({ bookingId: booking.id, startDate, endDate }),
              senderId: userId,
              conversationId: conversation.id,
            },
            select: { id: true },
          });
          await tx.conversation.update({ where: { id: conversation.id }, data: { updatedAt: new Date() } });

          const guestsText = parsed.data.guests ? ` · ${parsed.data.guests} hóspede${parsed.data.guests === 1 ? '' : 's'}` : '';
          await enqueue(tx, [
            { type: 'EMIT_MESSAGE', payload: { messageId: card.id } },
            ...(contactId ? notifyEvents([contactId], 'Nova Solicitação de Reserva',
              `Uma nova solicitação para "${listing.name}" de ${formatBookingDate(startDate)} a ${formatBookingDate(endDate)}${guestsText}.`, 'BOOKING') : []),
          ]);
          return { booking, conversationId: conversation.id };
        }, { isolationLevel: 'Serializable' });
      } catch (error) {
        // Conflito transitório, ou corrida na criação do mesmo lead (P2002 que não é a chave do pedido).
        if (attempt < SERIALIZATION_RETRIES && (isSerializationFailure(error) || (await isLeadCreationRace(error, userId, clientRequestId)))) continue;
        throw error;
      }
    }
    kickOutbox();
    return reply.status(201).send(result);
  } catch (error) {
    if (error instanceof Error && error.message === 'OVERLAP') {
      return reply.status(409).send({ error: 'O imóvel já está reservado neste período. Escolha outras datas.' });
    }
    // Corrida com o mesmo pedido (mesma chave): devolve o que já foi gravado.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' && clientRequestId) {
      const previous = await prisma.booking.findUnique({ where: { userId_clientRequestId: { userId, clientRequestId } } });
      if (previous) return replay(reply, previous);
    }
    if (isSerializationFailure(error)) {
      return reply.status(409).send({ error: 'Outra pessoa estava reservando o mesmo período agora. Confira o calendário e tente de novo.' });
    }
    console.error('Booking Error:', error);
    return reply.status(500).send({ error: 'Erro ao criar reserva.' });
  }
}

export async function getBookings(request: FastifyRequest, reply: FastifyReply) {
  const { id: listingId } = request.params as { id: string };

  try {
    const bookings = await prisma.booking.findMany({
      where: { listingId, status: 'CONFIRMED' },
      select: { startDate: true, endDate: true },
    });
    return reply.send(bookings);
  } catch (error) {
    return reply.status(500).send({ error: 'Erro ao buscar reservas.' });
  }
}

// ─── APROVAR / RECUSAR ───────────────────────────────────────────────────────────────────────

/**
 * Núcleo de "aprovar reserva" — usado pelo endpoint HTTP e pelo comando de chat `/aprovar`
 * (socket.ts). Mesma checagem de permissão e de política nos dois caminhos.
 */
export async function approveBookingCore(userId: string, bookingId: string): Promise<{ status: number; body: unknown }> {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { listing: true },
  });

  if (!booking) return { status: 404, body: { error: 'Reserva não encontrada.' } };
  if (!(await canManageListingConversation(userId, booking.listing, [booking.userId]))) {
    return { status: 403, body: { error: 'Sem permissão.' } };
  }
  if (booking.status !== 'PENDING') {
    return { status: 409, body: { error: 'Esta reserva não está mais pendente.' } };
  }
  if (isRequestExpired(booking)) {
    return { status: 409, body: { error: 'O período desta solicitação já passou — ela expirou.' } };
  }
  const unavailable = listingAcceptsBookings(booking.listing);
  if (unavailable) return { status: unavailable.status, body: { error: unavailable.error } };

  let updated;
  try {
    updated = await prisma.$transaction(async (tx) => {
      const overlapping = await tx.booking.count({
        where: {
          listingId: booking.listingId,
          status: 'CONFIRMED',
          id: { not: booking.id },
          ...overlappingStay(booking.startDate, booking.endDate),
        },
      });
      if (overlapping > 0) throw new Error('OVERLAP');
      const result = await tx.booking.updateMany({
        where: { id: bookingId, status: 'PENDING' },
        data: { status: 'CONFIRMED', confirmedAt: new Date() },
      });
      if (result.count === 0) throw new Error('STALE');

      const events = [
        ...(await closeNegotiationsForBookingTx(tx, bookingId)),
        ...(await resolveBookingInChatTx(tx, booking, userId, 'BOOKING_APPROVED',
          `✅ O anfitrião aprovou sua solicitação de reserva para o período de ${formatBookingDate(booking.startDate)} a ${formatBookingDate(booking.endDate)}.`)),
        ...notifyEvents([booking.userId], 'Reserva Aprovada! 🎉', `Sua reserva para "${booking.listing.name}" foi aprovada pelo anfitrião.`, 'BOOKING'),
      ];
      await enqueue(tx, events);
      return tx.booking.findUniqueOrThrow({ where: { id: bookingId } });
    }, { isolationLevel: 'Serializable' });
  } catch (error) {
    if (error instanceof Error && error.message === 'OVERLAP') {
      return { status: 409, body: { error: 'As datas desta reserva já foram ocupadas por outra reserva confirmada.' } };
    }
    if ((error instanceof Error && error.message === 'STALE') || isSerializationFailure(error)) {
      return { status: 409, body: { error: 'Esta reserva não está mais pendente.' } };
    }
    throw error;
  }
  kickOutbox();

  try {
    await closeLeadForDealOutcome(userId, booking.listing, booking.userId, 'WON');
  } catch (err) {
    console.error('Falha ao mover o Lead automaticamente pra WON após aprovar reserva:', err);
  }

  return { status: 200, body: updated };
}

/** Espelho de `approveBookingCore` pra recusar. */
export async function rejectBookingCore(userId: string, bookingId: string): Promise<{ status: number; body: unknown }> {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { listing: true },
  });

  if (!booking) return { status: 404, body: { error: 'Reserva não encontrada.' } };
  if (!(await canManageListingConversation(userId, booking.listing, [booking.userId]))) {
    return { status: 403, body: { error: 'Sem permissão.' } };
  }

  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.booking.updateMany({ where: { id: bookingId, status: 'PENDING' }, data: { status: 'REJECTED' } });
    if (result.count === 0) return null;
    await enqueue(tx, [
      ...(await closeNegotiationsForBookingTx(tx, bookingId)),
      ...(await resolveBookingInChatTx(tx, booking, userId, 'BOOKING_REJECTED', '❌ O anfitrião recusou a solicitação de reserva.')),
      ...notifyEvents([booking.userId], 'Reserva Recusada', `Sua reserva para "${booking.listing.name}" foi recusada pelo anfitrião.`, 'SYSTEM'),
    ]);
    return tx.booking.findUniqueOrThrow({ where: { id: bookingId } });
  });
  if (!updated) return { status: 409, body: { error: 'Esta reserva não está mais pendente.' } };
  kickOutbox();

  return { status: 200, body: updated };
}

export async function approveBooking(request: FastifyRequest, reply: FastifyReply) {
  const { id } = request.params as { id: string };
  const user = request.user as { id: string };
  try {
    const { status, body } = await approveBookingCore(user.id, id);
    return reply.status(status).send(body);
  } catch (error) {
    console.error('Approve Booking Error:', error);
    return reply.status(500).send({ error: 'Erro ao aprovar reserva.' });
  }
}

export async function rejectBooking(request: FastifyRequest, reply: FastifyReply) {
  const { id } = request.params as { id: string };
  const user = request.user as { id: string };
  try {
    const { status, body } = await rejectBookingCore(user.id, id);
    return reply.status(status).send(body);
  } catch (error) {
    console.error('Reject Booking Error:', error);
    return reply.status(500).send({ error: 'Erro ao recusar reserva.' });
  }
}

// ─── CANCELAR ────────────────────────────────────────────────────────────────────────────────

export type CancelActor = 'GUEST' | 'LISTING' | 'ADMIN';

/**
 * Cancelamento único para hóspede, anunciante e administração: estadia finalizada é protegida,
 * negociação vinculada é encerrada, o ocorrido fica no chat e na reserva (quem, quando, motivo).
 * Não há cálculo nem execução de reembolso — pagamento e estorno são combinados entre as partes.
 * A permissão do papel é verificada aqui, exceto ADMIN (o chamador garante requireAdmin).
 */
export async function cancelBookingCore({
  bookingId, actorId, actor, reason,
}: { bookingId: string; actorId: string; actor?: CancelActor; reason?: string | undefined }): Promise<{ status: number; body: unknown }> {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId }, include: { listing: true } });
  if (!booking) return { status: 404, body: { error: 'Reserva não encontrada.' } };

  let role: CancelActor;
  if (actor === 'ADMIN') {
    role = 'ADMIN';
  } else if (booking.userId === actorId) {
    role = 'GUEST';
  } else if (await canManageListingConversation(actorId, booking.listing, [booking.userId])) {
    role = 'LISTING';
  } else {
    return { status: 403, body: { error: 'Sem permissão.' } };
  }

  if (booking.status === 'CANCELLED' || booking.status === 'REJECTED') {
    return { status: 409, body: { error: 'Esta reserva já está cancelada ou recusada.' } };
  }
  if (isStayFinished(booking)) {
    return { status: 400, body: { error: 'Esta estadia já foi finalizada e não pode mais ser cancelada.' } };
  }

  const who = role === 'GUEST' ? 'O hóspede' : role === 'LISTING' ? 'O anfitrião' : 'A administração';
  const reasonText = reason?.trim() ? ` Motivo: ${reason.trim()}` : '';

  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.booking.updateMany({
      where: { id: bookingId, status: { in: ['PENDING', 'CONFIRMED'] } },
      data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledById: actorId, cancelReason: reason?.trim() || null },
    });
    if (result.count === 0) return null;
    // Proposta de alteração em aberto deixa de fazer sentido.
    await tx.bookingChange.updateMany({ where: { bookingId, status: 'PENDING' }, data: { status: 'CANCELLED', decidedAt: new Date() } });

    const conversation = await findGuestConversation(tx, booking.listingId, booking.userId);
    const others = role === 'GUEST'
      ? (conversation?.participants.map((p) => p.id).filter((id) => id !== actorId) ?? (booking.listing.ownerId ? [booking.listing.ownerId] : []))
      : role === 'LISTING'
        ? [booking.userId]
        : [booking.userId, ...(conversation?.participants.map((p) => p.id).filter((id) => id !== booking.userId) ?? [])];

    await enqueue(tx, [
      ...(await closeNegotiationsForBookingTx(tx, bookingId)),
      ...(await resolveBookingInChatTx(tx, booking, actorId, 'BOOKING_CANCELLED', `🚫 ${who} cancelou a reserva.${reasonText}`)),
      ...notifyEvents(others, 'Reserva Cancelada', `${who} cancelou a reserva para "${booking.listing.name}".${reasonText}`, role === 'GUEST' ? 'SYSTEM' : 'BOOKING'),
    ]);
    return tx.booking.findUniqueOrThrow({ where: { id: bookingId } });
  });
  if (!updated) return { status: 409, body: { error: 'Esta reserva já está cancelada ou recusada.' } };
  kickOutbox();
  return { status: 200, body: updated };
}

export async function cancelBooking(request: FastifyRequest, reply: FastifyReply) {
  const { id } = request.params as { id: string };
  const user = request.user as { id: string };
  const body = (request.body ?? {}) as { reason?: unknown };
  const reason = typeof body.reason === 'string' ? body.reason.slice(0, 500) : undefined;
  try {
    const { status, body: result } = await cancelBookingCore({ bookingId: id, actorId: user.id, reason });
    return reply.status(status).send(result);
  } catch (error) {
    console.error('Cancel Booking Error:', error);
    return reply.status(500).send({ error: 'Erro ao cancelar reserva.' });
  }
}

// ─── AJUSTE DE PREÇO NUMA RESERVA PENDENTE ───────────────────────────────────────────────────
// Desconto pontual (só esta reserva) — dono do imóvel, ou OWNER/ADMIN/corretor responsável da
// organização. Só antes da confirmação; depois, só por negociação registrada no chat.

export async function setBookingDiscount(request: FastifyRequest, reply: FastifyReply) {
  const { id } = request.params as { id: string };
  const user = request.user as { id: string };

  const schema = z.object({ discountedPrice: z.number().positive().nullable() });
  const parsed = schema.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: validationIssues(parsed.error) });

  try {
    const booking = await prisma.booking.findUnique({ where: { id }, include: { listing: true } });
    if (!booking) return reply.status(404).send({ error: 'Reserva não encontrada.' });

    const isOwner = booking.listing.ownerId === user.id;
    if (!isOwner && !(await canManageOrgListing(user.id, booking.listing))) {
      return reply.status(403).send({ error: 'Sem permissão.' });
    }
    const blocked = priceAdjustmentAllowed(booking) ?? discountProblem(booking, parsed.data.discountedPrice);
    if (blocked) return reply.status(blocked.status).send({ error: blocked.error });

    const updated = await prisma.$transaction(async (tx) => {
      const result = await tx.booking.updateMany({
        where: { id, status: 'PENDING' },
        data: { discountedPrice: parsed.data.discountedPrice },
      });
      if (result.count === 0) return null;
      await enqueue(tx, notifyEvents([booking.userId],
        parsed.data.discountedPrice ? 'Desconto aplicado na sua reserva! 🎉' : 'Desconto removido da sua reserva',
        parsed.data.discountedPrice
          ? `O anfitrião aplicou um desconto na sua reserva para "${booking.listing.name}".`
          : `O desconto especial da sua reserva para "${booking.listing.name}" foi removido.`,
        'BOOKING'));
      return tx.booking.findUniqueOrThrow({ where: { id } });
    });
    if (!updated) {
      const stale = priceAdjustmentAllowed({ status: 'CONFIRMED' })!;
      return reply.status(stale.status).send({ error: stale.error });
    }
    kickOutbox();
    return reply.send(updated);
  } catch (error) {
    return reply.status(500).send({ error: 'Erro ao atualizar desconto da reserva.' });
  }
}
