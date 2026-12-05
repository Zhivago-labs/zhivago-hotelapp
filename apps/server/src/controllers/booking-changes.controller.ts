import type { FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { validationIssues } from '../lib/validation.js';
import { isWriteConflict } from '../lib/db-errors.js';
import { canManageListingConversation } from '../lib/leads.js';
import { formatBookingDate, overlappingStay } from '../lib/bookings.js';
import { checkBookingChange, currentBookingTotal } from '../lib/booking-policy.js';
import { enqueue, kickOutbox, notifyEvents, type OutboxEvent } from '../lib/outbox.js';

/**
 * Alteração de reserva confirmada (P0.4): um lado (hóspede ou anúncio) propõe novas datas e/ou
 * novo valor; só vale depois que o outro lado aceita. Tudo fica registrado em BookingChange (antes,
 * depois, quem propôs, quem decidiu, quando) e é avisado no chat e por notificação. Regras em
 * `checkBookingChange` (lib/booking-policy.ts), reconferidas no aceite.
 */

type Tx = Prisma.TransactionClient;
type Side = 'GUEST' | 'LISTING';

const brl = (value: number) => `R$ ${value.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const RETRIES = 3;

async function loadBooking(id: string) {
  return prisma.booking.findUnique({ where: { id }, include: { listing: true } });
}
type LoadedBooking = NonNullable<Awaited<ReturnType<typeof loadBooking>>>;

/** De que lado o usuário está nesta reserva — hóspede, ou quem atende pelo anúncio (mesma regra de aprovar). */
async function sideOf(userId: string, booking: LoadedBooking): Promise<Side | null> {
  if (booking.userId === userId) return 'GUEST';
  if (await canManageListingConversation(userId, booking.listing, [booking.userId])) return 'LISTING';
  return null;
}

/** Descrição curta da mudança, para o chat e as notificações. */
function describe(change: { fromStartDate: Date; fromEndDate: Date; fromTotal: number | null; toStartDate: Date; toEndDate: Date; toTotal: number }): string {
  const parts: string[] = [];
  if (change.fromStartDate.getTime() !== change.toStartDate.getTime() || change.fromEndDate.getTime() !== change.toEndDate.getTime()) {
    parts.push(`datas ${formatBookingDate(change.fromStartDate)}–${formatBookingDate(change.fromEndDate)} → ${formatBookingDate(change.toStartDate)}–${formatBookingDate(change.toEndDate)}`);
  }
  if (change.fromTotal === null || Math.round(change.fromTotal * 100) !== Math.round(change.toTotal * 100)) {
    parts.push(`valor ${change.fromTotal === null ? '—' : brl(change.fromTotal)} → ${brl(change.toTotal)}`);
  }
  return parts.join('; ');
}

/**
 * Grava a mensagem na conversa do hóspede sobre o imóvel e devolve os eventos de publicação mais
 * os ids dos outros participantes (para notificar o "outro lado" mesmo em imobiliária).
 */
async function postToChatTx(tx: Tx, booking: LoadedBooking, actorId: string, text: string): Promise<{ events: OutboxEvent[]; others: string[] }> {
  const conversation = await tx.conversation.findFirst({
    where: { propertyId: booking.listingId, participants: { some: { id: booking.userId } } },
    include: { participants: { select: { id: true } } },
    orderBy: { createdAt: 'asc' },
  });
  if (!conversation) return { events: [], others: [] };
  const message = await tx.message.create({
    data: { content: text, type: 'TEXT', senderId: actorId, conversationId: conversation.id },
    select: { id: true },
  });
  await tx.conversation.update({ where: { id: conversation.id }, data: { updatedAt: new Date() } });
  return {
    events: [{ type: 'EMIT_MESSAGE', payload: { messageId: message.id } }],
    others: conversation.participants.map((p) => p.id).filter((id) => id !== actorId),
  };
}

/** Quem deve ser avisado do lado oposto a `side`. */
function counterpartIds(side: Side, booking: LoadedBooking, chatOthers: string[]): string[] {
  if (side === 'LISTING') return [booking.userId];
  const listingSide = chatOthers.filter((id) => id !== booking.userId);
  return listingSide.length ? listingSide : booking.listing.ownerId ? [booking.listing.ownerId] : [];
}

const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}/, { error: 'Data inválida.' });
const proposeSchema = z.object({
  startDate: dateOnly.optional(),
  endDate: dateOnly.optional(),
  total: z.number().finite().positive().optional(),
  reason: z.string().trim().max(500).optional(),
});

// ─── PROPOR ──────────────────────────────────────────────────────────────────────────────────

export async function proposeBookingChange(request: FastifyRequest, reply: FastifyReply) {
  const { id } = request.params as { id: string };
  const userId = (request.user as { id: string }).id;
  const parsed = proposeSchema.safeParse(request.body ?? {});
  if (!parsed.success) return reply.status(400).send({ error: validationIssues(parsed.error) });

  const booking = await loadBooking(id);
  if (!booking) return reply.status(404).send({ error: 'Reserva não encontrada.' });
  const side = await sideOf(userId, booking);
  if (!side) return reply.status(403).send({ error: 'Sem permissão.' });

  const toStartDate = parsed.data.startDate ? new Date(parsed.data.startDate.slice(0, 10)) : booking.startDate;
  const toEndDate = parsed.data.endDate ? new Date(parsed.data.endDate.slice(0, 10)) : booking.endDate;
  const check = checkBookingChange(booking, booking.listing, { toStartDate, toEndDate, toTotal: parsed.data.total });
  if ('error' in check) return reply.status(check.status).send({ error: check.error });
  // Aviso antecipado; o aceite reconfere dentro da transação.
  const busy = await prisma.booking.count({
    where: { listingId: booking.listingId, status: 'CONFIRMED', id: { not: booking.id }, ...overlappingStay(toStartDate, toEndDate) },
  });
  if (busy > 0) return reply.status(409).send({ error: 'O novo período já está ocupado por outra reserva confirmada.' });

  const data = {
    bookingId: booking.id, proposedById: userId, proposedBySide: side,
    fromStartDate: booking.startDate, fromEndDate: booking.endDate, fromTotal: currentBookingTotal(booking),
    toStartDate, toEndDate, toTotal: check.total, reason: parsed.data.reason || null,
  };
  try {
    const change = await prisma.$transaction(async (tx) => {
      const created = await tx.bookingChange.create({ data });
      const who = side === 'GUEST' ? 'O hóspede' : 'O anfitrião';
      const reason = data.reason ? ` Motivo: “${data.reason}”.` : '';
      const chat = await postToChatTx(tx, booking, userId,
        `✏️ ${who} propôs alterar a reserva: ${describe(data)}.${reason} A alteração só vale se a outra parte aceitar.`);
      await enqueue(tx, [
        ...chat.events,
        ...notifyEvents(counterpartIds(side, booking, chat.others), 'Proposta de alteração da reserva',
          `${who} propôs alterar a reserva de "${booking.listing.name}": ${describe(data)}.`, 'BOOKING'),
      ]);
      return created;
    });
    kickOutbox();
    return reply.status(201).send(change);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return reply.status(409).send({ error: 'Já existe uma proposta de alteração em aberto para esta reserva. Responda ou retire a atual antes de propor outra.' });
    }
    console.error('Propose booking change error:', error);
    return reply.status(500).send({ error: 'Erro ao propor alteração da reserva.' });
  }
}

// ─── HISTÓRICO ───────────────────────────────────────────────────────────────────────────────

export async function listBookingChanges(request: FastifyRequest, reply: FastifyReply) {
  const { id } = request.params as { id: string };
  const userId = (request.user as { id: string }).id;
  const booking = await loadBooking(id);
  if (!booking) return reply.status(404).send({ error: 'Reserva não encontrada.' });
  if (!(await sideOf(userId, booking))) return reply.status(403).send({ error: 'Sem permissão.' });
  const changes = await prisma.bookingChange.findMany({ where: { bookingId: id }, orderBy: { createdAt: 'desc' } });
  return reply.send(changes);
}

// ─── DECIDIR (aceitar / recusar / retirar) ───────────────────────────────────────────────────

type Decision = 'accept' | 'reject' | 'withdraw';

async function decide(request: FastifyRequest, reply: FastifyReply, decision: Decision) {
  const { id } = request.params as { id: string };
  const userId = (request.user as { id: string }).id;

  const change = await prisma.bookingChange.findUnique({ where: { id } });
  if (!change) return reply.status(404).send({ error: 'Proposta não encontrada.' });
  const booking = await loadBooking(change.bookingId);
  if (!booking) return reply.status(404).send({ error: 'Reserva não encontrada.' });
  const side = await sideOf(userId, booking);
  if (!side) return reply.status(403).send({ error: 'Sem permissão.' });
  if (change.status !== 'PENDING') return reply.status(409).send({ error: 'Esta proposta já foi respondida.' });

  // Quem propôs só retira; quem recebeu aceita ou recusa.
  const proposerSide = change.proposedBySide as Side;
  if (decision === 'withdraw' ? side !== proposerSide : side === proposerSide) {
    return reply.status(403).send({ error: decision === 'withdraw' ? 'Só quem propôs pode retirar a proposta.' : 'A proposta precisa ser respondida pela outra parte.' });
  }

  const actor = side === 'GUEST' ? 'O hóspede' : 'O anfitrião';
  const summary = describe(change);

  if (decision !== 'accept') {
    const status = decision === 'reject' ? 'REJECTED' : 'WITHDRAWN';
    const updated = await prisma.$transaction(async (tx) => {
      const result = await tx.bookingChange.updateMany({
        where: { id, status: 'PENDING' },
        data: { status, decidedById: userId, decidedAt: new Date() },
      });
      if (result.count === 0) return null;
      const text = decision === 'reject'
        ? `❌ ${actor} recusou a proposta de alteração da reserva (${summary}). A reserva continua como estava.`
        : `↩️ ${actor} retirou a proposta de alteração da reserva (${summary}).`;
      const chat = await postToChatTx(tx, booking, userId, text);
      await enqueue(tx, [
        ...chat.events,
        ...(decision === 'reject'
          ? notifyEvents([change.proposedById], 'Alteração da reserva recusada', `${actor} recusou a alteração proposta para "${booking.listing.name}".`, 'BOOKING')
          : notifyEvents(counterpartIds(side, booking, chat.others), 'Proposta de alteração retirada', `${actor} retirou a alteração proposta para "${booking.listing.name}".`, 'BOOKING')),
      ]);
      return tx.bookingChange.findUniqueOrThrow({ where: { id } });
    });
    if (!updated) return reply.status(409).send({ error: 'Esta proposta já foi respondida.' });
    kickOutbox();
    return reply.send(updated);
  }

  // Aceite: reconfere as regras e a disponibilidade, na mesma proteção contra corridas da aprovação.
  const check = checkBookingChange(booking, booking.listing, { toStartDate: change.toStartDate, toEndDate: change.toEndDate, toTotal: change.toTotal });
  if ('error' in check) return reply.status(check.status).send({ error: check.error });

  for (let attempt = 1; ; attempt++) {
    try {
      const result = await prisma.$transaction(async (tx) => {
        const fresh = await tx.booking.findUniqueOrThrow({ where: { id: booking.id } });
        const unchanged = fresh.status === 'CONFIRMED'
          && fresh.startDate.getTime() === change.fromStartDate.getTime()
          && fresh.endDate.getTime() === change.fromEndDate.getTime()
          && currentBookingTotal(fresh) === change.fromTotal;
        if (!unchanged) {
          await tx.bookingChange.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'CANCELLED', decidedAt: new Date() } });
          return 'STALE' as const;
        }
        const overlapping = await tx.booking.count({
          where: { listingId: booking.listingId, status: 'CONFIRMED', id: { not: booking.id }, ...overlappingStay(change.toStartDate, change.toEndDate) },
        });
        if (overlapping > 0) return 'OVERLAP' as const;

        const claimed = await tx.bookingChange.updateMany({
          where: { id, status: 'PENDING' },
          data: { status: 'ACCEPTED', decidedById: userId, decidedAt: new Date() },
        });
        if (claimed.count === 0) return 'DECIDED' as const;
        const rate = fresh.nightlyRateSnapshot ?? booking.listing.price;
        await tx.booking.update({
          where: { id: booking.id },
          data: {
            startDate: change.toStartDate, endDate: change.toEndDate, nights: check.nights,
            subtotal: Math.round(rate * check.nights * 100) / 100,
            total: change.toTotal, price: change.toTotal, discountedPrice: null,
          },
        });
        const chat = await postToChatTx(tx, booking, userId, `✅ ${actor} aceitou a alteração da reserva: ${summary}. A reserva já está atualizada.`);
        await enqueue(tx, [
          ...chat.events,
          ...notifyEvents([change.proposedById], 'Alteração da reserva aceita', `${actor} aceitou a alteração da reserva de "${booking.listing.name}": ${summary}.`, 'BOOKING'),
        ]);
        return tx.booking.findUniqueOrThrow({ where: { id: booking.id } });
      }, { isolationLevel: 'Serializable' });

      if (result === 'STALE') return reply.status(409).send({ error: 'A reserva mudou desde que esta proposta foi feita; ela foi encerrada. Faça uma nova proposta se ainda for preciso.' });
      if (result === 'OVERLAP') return reply.status(409).send({ error: 'O novo período já está ocupado por outra reserva confirmada.' });
      if (result === 'DECIDED') return reply.status(409).send({ error: 'Esta proposta já foi respondida.' });
      kickOutbox();
      return reply.send({ booking: result, changeId: id });
    } catch (error) {
      if (isWriteConflict(error)) {
        if (attempt < RETRIES) continue;
        return reply.status(409).send({ error: 'A reserva estava sendo alterada por outra ação agora. Confira e tente de novo.' });
      }
      console.error('Accept booking change error:', error);
      return reply.status(500).send({ error: 'Erro ao aceitar a alteração da reserva.' });
    }
  }
}

export const acceptBookingChange = (request: FastifyRequest, reply: FastifyReply) => decide(request, reply, 'accept');
export const rejectBookingChange = (request: FastifyRequest, reply: FastifyReply) => decide(request, reply, 'reject');
export const withdrawBookingChange = (request: FastifyRequest, reply: FastifyReply) => decide(request, reply, 'withdraw');
