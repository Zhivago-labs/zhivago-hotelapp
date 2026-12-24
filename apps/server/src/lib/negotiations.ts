import { Prisma } from '@prisma/client';
import { prisma } from './prisma.js';
import { canManageListingConversation, advanceLeadBySystem, transitionLead } from './leads.js';
import { sendNotification } from '../services/notification.service.js';
import { getIO } from '../socket.js';
import { adminMayAccessConversation } from './chat-reports.js';
import { enqueue, kickOutbox, notifyEvents, type OutboxEvent } from './outbox.js';
import { isRequestExpired, overlappingStay } from './bookings.js';
import { CHAT_BLOCKED_MESSAGE, isChatBlocked } from './chat-blocks.js';

/**
 * ─── NEGOCIAÇÃO DE VALOR NO CHAT ─────────────────────────────────────────────────────────────
 * Uma Negotiation por conversa aberta de cada vez (índice único parcial no banco), com rodadas
 * (Offer) que alternam entre os dois lados: o CLIENTE e o lado do ANÚNCIO (dono na pessoa física;
 * quem `canManageListingConversation` aprova na organização). Só existe uma rodada PENDING por
 * vez e só o lado que NÃO a propôs pode aceitar, recusar ou contrapropor.
 *
 * Efeito do aceite por modalidade (decisões aprovadas no doc de arquitetura):
 * - SALE: imóvel vira SOLD, as outras negociações do imóvel são encerradas, Lead → WON.
 * - DAILY_RENT: o valor vira `booking.discountedPrice` e a reserva é confirmada (checando
 *   conflito de datas), Lead → WON.
 * - MONTHLY_RENT: registra o valor acordado e o imóvel vira RENTED (some das telas públicas; o
 *   anunciante o devolve ao ar com PATCH /listings/:id/relist). Não há contrato no sistema.
 *
 * Todas as funções devolvem `{ status, body }` (mesmo padrão de approveBookingCore), pra serem
 * usadas tanto pelas rotas HTTP quanto pelos comandos de chat em socket.ts.
 */

export const ROUND_TTL_MS = 48 * 60 * 60 * 1000;
export const MAX_ROUNDS = 10;

type Side = 'CUSTOMER' | 'LISTING';
type Result = { status: number; body: unknown };

const fail = (status: number, error: string): Result => ({ status, body: { error } });

const formatBRL = (value: number) =>
  value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 2 });

const UNIT_BY_OPERATION: Record<string, 'TOTAL' | 'MONTHLY'> = {
  SALE: 'TOTAL',
  MONTHLY_RENT: 'MONTHLY',
  DAILY_RENT: 'TOTAL',
};

const senderSelect = { select: { id: true, name: true, avatar: true } } as const;

// ─── Leitura ────────────────────────────────────────────────────────────────────────────────

const negotiationInclude = {
  offers: {
    orderBy: { createdAt: 'asc' as const },
    include: { proposedBy: { select: { id: true, name: true } } },
  },
  events: { orderBy: { createdAt: 'asc' as const } },
};

/** Venda e locação mensal têm acordo e fechamento separados; diária confirma a reserva no aceite. */
export const DEAL_OPERATIONS = new Set(['SALE', 'MONTHLY_RENT']);

type NegotiationWithOffers = Prisma.NegotiationGetPayload<{ include: typeof negotiationInclude }>;

/** Forma pública (mesma pros dois lados — nunca carrega o piso do anúncio). */
function toSnapshot(negotiation: NegotiationWithOffers) {
  return {
    id: negotiation.id,
    conversationId: negotiation.conversationId,
    listingId: negotiation.listingId,
    customerId: negotiation.customerId,
    bookingId: negotiation.bookingId,
    operationType: negotiation.operationType,
    status: negotiation.status,
    referencePrice: negotiation.referencePrice,
    agreedValue: negotiation.agreedValue,
    agreedAt: negotiation.agreedAt,
    dealClosedAt: negotiation.dealClosedAt,
    // Acordo de antes da separação aceite × fechamento (sem data de acordo): legado a revisar.
    legacy: negotiation.status === 'AGREED' && !negotiation.agreedAt && DEAL_OPERATIONS.has(negotiation.operationType),
    events: negotiation.events.map((e) => ({ type: e.type, value: e.value, reason: e.reason, actorId: e.actorId, createdAt: e.createdAt })),
    createdAt: negotiation.createdAt,
    rounds: negotiation.offers.map((offer) => ({
      id: offer.id,
      value: offer.value,
      unit: offer.unit,
      paymentMethod: offer.paymentMethod,
      status: offer.status,
      expiresAt: offer.expiresAt,
      previousOfferId: offer.previousOfferId,
      proposedById: offer.proposedById,
      proposedByName: offer.proposedBy.name,
      side: (offer.proposedById === negotiation.customerId ? 'CUSTOMER' : 'LISTING') as Side,
      createdAt: offer.createdAt,
    })),
  };
}

export type NegotiationSnapshot = ReturnType<typeof toSnapshot>;

export async function loadSnapshot(negotiationId: string): Promise<NegotiationSnapshot> {
  const negotiation = await prisma.negotiation.findUniqueOrThrow({
    where: { id: negotiationId },
    include: negotiationInclude,
  });
  return toSnapshot(negotiation);
}

/**
 * Expiração preguiçosa: sem job agendado, toda leitura/escrita passa por aqui antes e fecha a
 * rodada PENDING vencida (e a negociação junto).
 */
async function expireStaleRounds(where: Prisma.NegotiationWhereInput): Promise<void> {
  const stale = await prisma.offer.findMany({
    where: { status: 'PENDING', expiresAt: { lt: new Date() }, negotiation: { ...where, status: 'OPEN' } },
    select: { id: true, negotiationId: true },
  });
  for (const offer of stale) {
    await prisma.$transaction([
      prisma.offer.updateMany({ where: { id: offer.id, status: 'PENDING' }, data: { status: 'EXPIRED' } }),
      prisma.negotiation.updateMany({ where: { id: offer.negotiationId, status: 'OPEN' }, data: { status: 'EXPIRED' } }),
    ]);
  }
}

export async function listConversationNegotiations(
  userId: string,
  userRole: string,
  conversationId: string
): Promise<Result> {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: { participants: { select: { id: true } } },
  });
  if (!conversation) return fail(404, 'Conversa não encontrada.');
  const participantIds = conversation.participants.map((p) => p.id);
  if (!participantIds.includes(userId)
    && (userRole !== 'ADMIN' || !(await adminMayAccessConversation(userId, conversationId, participantIds)))) {
    return fail(403, 'Sem permissão.');
  }

  await expireStaleRounds({ conversationId });
  const negotiations = await prisma.negotiation.findMany({
    where: { conversationId },
    orderBy: { createdAt: 'asc' },
    include: negotiationInclude,
  });
  return { status: 200, body: negotiations.map(toSnapshot) };
}

/**
 * Reserva aprovada, recusada ou cancelada por fora da negociação (botões de reserva, painel):
 * a negociação de valor dela perde o objeto e é encerrada, com a rodada pendente cancelada.
 */
/**
 * Encerra as negociações abertas de uma reserva (recusada/cancelada/confirmada por outro caminho)
 * dentro da transação da decisão; devolve os eventos de publicação para a fila.
 */
export async function closeNegotiationsForBookingTx(tx: Prisma.TransactionClient, bookingId: string): Promise<OutboxEvent[]> {
  const open = await tx.negotiation.findMany({
    where: { bookingId, status: 'OPEN' },
    include: { conversation: { include: { participants: { select: { id: true } } } } },
  });
  const events: OutboxEvent[] = [];
  for (const negotiation of open) {
    await tx.offer.updateMany({ where: { negotiationId: negotiation.id, status: 'PENDING' }, data: { status: 'CANCELLED' } });
    await tx.negotiation.update({ where: { id: negotiation.id }, data: { status: 'CLOSED' } });
    const userIds = negotiation.conversation?.participants.map((p) => p.id) ?? [];
    events.push({ type: 'EMIT_NEGOTIATION', payload: { negotiationId: negotiation.id, userIds } });
  }
  return events;
}

export async function closeNegotiationsForBooking(bookingId: string): Promise<void> {
  const events = await prisma.$transaction(async (tx) => {
    const list = await closeNegotiationsForBookingTx(tx, bookingId);
    await enqueue(tx, list);
    return list;
  });
  if (events.length) kickOutbox();
}

// ─── Partes ─────────────────────────────────────────────────────────────────────────────────

/** O cliente da conversa: o dono do Lead (organização) ou quem não é o dono (pessoa física). */
async function resolveCustomerId(conversation: {
  leadId: string | null;
  participants: { id: string }[];
  property: { ownerId: string | null };
}): Promise<string | null> {
  if (conversation.leadId) {
    const lead = await prisma.lead.findUnique({ where: { id: conversation.leadId }, select: { userId: true } });
    if (lead) return lead.userId;
  }
  if (conversation.property.ownerId) {
    return conversation.participants.find((p) => p.id !== conversation.property.ownerId)?.id ?? null;
  }
  return null;
}

/**
 * Diária só se negocia sobre uma reserva PENDING já solicitada pelo cliente (mesma regra de
 * `proposeRound`). True quando falta esse pedido — o chat orienta em vez de abrir a proposta.
 */
export async function negotiationNeedsBooking(conversation: {
  id: string;
  leadId: string | null;
  participants: { id: string }[];
  property: { id: string; ownerId: string | null; operationType: string };
}): Promise<boolean> {
  if (conversation.property.operationType !== 'DAILY_RENT') return false;
  const customerId = await resolveCustomerId(conversation);
  if (!customerId) return true;
  const [open, booking] = await Promise.all([
    prisma.negotiation.findFirst({ where: { conversationId: conversation.id, status: 'OPEN' }, select: { id: true } }),
    prisma.booking.findFirst({
      where: { listingId: conversation.property.id, userId: customerId, status: 'PENDING' },
      select: { id: true },
    }),
  ]);
  return !open && !booking;
}

export const ADMIN_CANNOT_BUY_MESSAGE = 'Administradores não podem alugar nem comprar imóveis.';

/** Admin da plataforma modera — não aluga nem compra (lado cliente da negociação). */
async function isPlatformAdmin(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  return user?.role === 'ADMIN';
}

async function resolveSide(
  actorId: string,
  customerId: string,
  listing: { id: string; ownerId: string | null; organizationId: string | null }
): Promise<Side | null> {
  if (actorId === customerId) return 'CUSTOMER';
  return (await canManageListingConversation(actorId, listing, [customerId])) ? 'LISTING' : null;
}

function emitToParticipants(participantIds: string[], event: string, payload: unknown) {
  try {
    const io = getIO();
    for (const id of participantIds) io.to(`room_${id}`).emit(event, payload);
  } catch {
    // socket não inicializado (ex.: scripts) — o estado já está no banco
  }
}

async function postSystemText(conversationId: string, senderId: string, content: string, participantIds: string[]) {
  const message = await prisma.message.create({
    data: { content, type: 'TEXT', senderId, conversationId },
    include: { sender: senderSelect },
  });
  await prisma.conversation.update({ where: { id: conversationId }, data: { updatedAt: new Date() } });
  emitToParticipants(participantIds, 'receiveMessage', message);
  return message;
}

async function notifyOthers(participantIds: string[], actorId: string, title: string, message: string) {
  for (const userId of participantIds) {
    if (userId === actorId) continue;
    await sendNotification({ userId, title, message, type: 'INFO' });
  }
}

// ─── Propor / contrapropor ──────────────────────────────────────────────────────────────────

export async function proposeRound({
  actorId,
  conversationId,
  value,
  paymentMethod,
  clientRequestId,
}: {
  actorId: string;
  conversationId: string;
  value: number;
  paymentMethod?: string | null | undefined;
  /** Chave de idempotência: o mesmo envio devolve a mesma rodada, sem criar outra. */
  clientRequestId?: string | null | undefined;
}): Promise<Result> {
  if (!Number.isFinite(value) || value <= 0) return fail(400, 'Informe um valor maior que zero.');

  if (clientRequestId) {
    const previous = await prisma.offer.findUnique({
      where: { proposedById_clientRequestId: { proposedById: actorId, clientRequestId } },
      select: { negotiationId: true },
    });
    if (previous?.negotiationId) {
      return { status: 200, body: { negotiation: await loadSnapshot(previous.negotiationId), replayed: true } };
    }
  }

  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: { participants: { select: { id: true } }, property: { select: { ownerId: true, organizationId: true } } },
  });
  if (!conversation || !conversation.participants.some((p) => p.id === actorId)) {
    return fail(404, 'Conversa não encontrada.');
  }
  if (conversation.isClosed) return fail(400, 'Esta conversa foi encerrada.');
  if (await isChatBlocked(conversation.participants.map((p) => p.id), conversation.property.organizationId)) {
    return fail(403, CHAT_BLOCKED_MESSAGE);
  }

  // Único lugar (junto da edição pelo anunciante) que lê o piso sigiloso.
  const listing = await prisma.listing.findUniqueOrThrow({
    where: { id: conversation.propertyId },
    omit: { minNegotiablePrice: false },
  });
  if (listing.status !== 'APPROVED') return fail(400, 'Este anúncio não está disponível para negociação.');

  const customerId = await resolveCustomerId(conversation);
  if (!customerId) return fail(400, 'Não foi possível identificar o cliente desta conversa.');
  const side = await resolveSide(actorId, customerId, listing);
  if (!side) return fail(403, 'Sem permissão para negociar nesta conversa.');
  if (side === 'CUSTOMER' && (await isPlatformAdmin(actorId))) return fail(403, ADMIN_CANNOT_BUY_MESSAGE);

  // Anúncio que NÃO aceita negociação: o cliente não propõe outro valor, mas na venda ainda pode
  // fechar — comprar pelo valor anunciado ("/comprar") ou aceitar uma oferta do anunciante
  // ("/venda", qualquer valor: quem define o preço é ele). Aluguel continua sem rodadas.
  if (!listing.acceptsNegotiation) {
    if (listing.operationType !== 'SALE') return fail(400, 'Este anúncio não aceita negociação de valor.');
    if (side === 'CUSTOMER' && Math.abs(value - listing.price) > 0.005) {
      return fail(
        400,
        `Este anúncio não aceita negociação de valor. Você pode comprar pelo valor anunciado (${formatBRL(listing.price)}) com /comprar.`
      );
    }
  }

  const unit = UNIT_BY_OPERATION[listing.operationType] ?? 'TOTAL';
  const participantIds = conversation.participants.map((p) => p.id);

  await expireStaleRounds({ conversationId });
  const open = await prisma.negotiation.findFirst({
    where: { conversationId, status: 'OPEN' },
    include: { offers: true, booking: true },
  });

  if (!open && DEAL_OPERATIONS.has(listing.operationType)) {
    const agreed = await prisma.negotiation.findFirst({
      where: { conversationId, status: { in: ['AGREED', 'DEAL_CLOSED'] } },
      select: { status: true },
    });
    if (agreed) {
      return fail(409, agreed.status === 'AGREED'
        ? 'Já existe um valor acordado nesta conversa. Registre o fechamento ou desfaça o acordo antes de negociar de novo.'
        : 'O fechamento deste negócio já foi registrado. Para negociar de novo, desfaça o fechamento informando o motivo.');
    }
  }

  const pending = open?.offers.find((o) => o.status === 'PENDING') ?? null;
  if (pending) {
    const pendingSide: Side = pending.proposedById === customerId ? 'CUSTOMER' : 'LISTING';
    if (pendingSide === side) return fail(409, 'Aguarde a resposta da outra parte à proposta pendente.');
  }
  if (open && open.offers.length >= MAX_ROUNDS) {
    return fail(400, `Limite de ${MAX_ROUNDS} rodadas atingido. Aceite ou recuse a última proposta.`);
  }

  // Diária: negocia-se o total de uma reserva PENDING já solicitada pelo cliente.
  let booking = open?.booking ?? null;
  if (!open && listing.operationType === 'DAILY_RENT') {
    booking = await prisma.booking.findFirst({
      where: { listingId: listing.id, userId: customerId, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
    });
    if (!booking) {
      return fail(400, 'Para negociar uma diária, primeiro solicite as datas da reserva no anúncio.');
    }
  }

  // Piso sigiloso: proposta do cliente abaixo dele é recusada na hora, sem revelar o valor. Na
  // diária o piso é por noite.
  if (side === 'CUSTOMER' && listing.minNegotiablePrice != null) {
    const comparable = listing.operationType === 'DAILY_RENT' && booking?.nights ? value / booking.nights : value;
    if (comparable < listing.minNegotiablePrice) {
      return fail(400, 'O anunciante não aceita propostas abaixo de um valor mínimo para este imóvel. Tente um valor maior.');
    }
  }

  const effectivePaymentMethod = listing.operationType === 'SALE' ? paymentMethod?.trim() || null : null;

  let negotiationId: string;
  let offerId: string;
  let messageId: string;
  try {
    const result = await prisma.$transaction(async (tx) => {
      let negotiation = open;
      if (!negotiation) {
        const referencePrice =
          listing.operationType === 'DAILY_RENT' && booking
            ? booking.discountedPrice ?? booking.total ?? booking.price ?? listing.price
            : listing.price;
        negotiation = await tx.negotiation.create({
          data: {
            operationType: listing.operationType,
            referencePrice,
            listingId: listing.id,
            conversationId,
            customerId,
            leadId: conversation.leadId,
            bookingId: booking?.id ?? null,
          },
          include: { offers: true, booking: true },
        });
      }

      if (pending) {
        const countered = await tx.offer.updateMany({
          where: { id: pending.id, status: 'PENDING' },
          data: { status: 'COUNTERED' },
        });
        if (countered.count === 0) throw new Error('STALE');
      }

      const offer = await tx.offer.create({
        data: {
          value,
          unit,
          paymentMethod: effectivePaymentMethod,
          expiresAt: new Date(Date.now() + ROUND_TTL_MS),
          listingId: listing.id,
          buyerId: customerId,
          proposedById: actorId,
          negotiationId: negotiation.id,
          previousOfferId: pending?.id ?? null,
          leadId: conversation.leadId,
          clientRequestId: clientRequestId ?? null,
        },
      });

      // Card da rodada e eventos de publicação na mesma transação da proposta.
      const isCounterRound = !!pending;
      const card = await tx.message.create({
        data: {
          content: `${isCounterRound ? 'Contraproposta' : 'Proposta'}: ${formatBRL(value)}${unit === 'MONTHLY' ? '/mês' : ''}${effectivePaymentMethod ? ` via ${effectivePaymentMethod}` : ''}`,
          type: 'NEGOTIATION_ROUND',
          metadata: JSON.stringify({ negotiationId: negotiation.id, offerId: offer.id }),
          senderId: actorId,
          conversationId,
        },
        select: { id: true },
      });
      await tx.conversation.update({ where: { id: conversationId }, data: { updatedAt: new Date() } });
      const actorName = (await tx.user.findUnique({ where: { id: actorId }, select: { name: true } }))?.name ?? 'Alguém';
      await enqueue(tx, [
        { type: 'EMIT_MESSAGE', payload: { messageId: card.id } },
        { type: 'EMIT_NEGOTIATION', payload: { negotiationId: negotiation.id, userIds: participantIds } },
        ...notifyEvents(participantIds.filter((id) => id !== actorId),
          isCounterRound ? 'Nova contraproposta' : 'Nova proposta de valor',
          `${actorName}: ${formatBRL(value)}${unit === 'MONTHLY' ? '/mês' : ''} para "${listing.name}".`, 'INFO'),
      ]);
      return { negotiationId: negotiation.id, offerId: offer.id, messageId: card.id };
    });
    negotiationId = result.negotiationId;
    offerId = result.offerId;
    messageId = result.messageId;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' && clientRequestId) {
      const previous = await prisma.offer.findUnique({
        where: { proposedById_clientRequestId: { proposedById: actorId, clientRequestId } },
        select: { negotiationId: true },
      });
      if (previous?.negotiationId) {
        return { status: 200, body: { negotiation: await loadSnapshot(previous.negotiationId), replayed: true } };
      }
    }
    // STALE: a rodada pendente mudou no meio (outro aceite/contraproposta). P2002: duas
    // aberturas concorrentes na mesma conversa esbarraram no índice único parcial.
    if ((error instanceof Error && error.message === 'STALE') ||
        (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) {
      return fail(409, 'A negociação foi atualizada por outra pessoa. Recarregue a conversa.');
    }
    throw error;
  }

  kickOutbox();
  const isCounter = !!pending;
  void offerId;
  const message = await prisma.message.findUniqueOrThrow({ where: { id: messageId }, include: { sender: senderSelect } });
  const snapshot = await loadSnapshot(negotiationId);

  if (conversation.leadId) {
    try {
      await advanceLeadBySystem(
        conversation.leadId,
        isCounter ? 'NEGOTIATION' : 'PROPOSAL',
        isCounter ? 'contraproposta no chat' : 'proposta de valor no chat'
      );
    } catch (err) {
      console.error('Falha ao avançar o Lead após rodada de negociação:', err);
    }
  }

  return { status: 201, body: { negotiation: snapshot, message } };
}

// ─── Responder ──────────────────────────────────────────────────────────────────────────────

export type RoundAction = 'ACCEPT' | 'REJECT' | 'WITHDRAW';

export async function respondToRound({
  actorId,
  offerId,
  action,
}: {
  actorId: string;
  offerId: string;
  action: RoundAction;
}): Promise<Result> {
  const initial = await prisma.offer.findUnique({ where: { id: offerId }, select: { negotiationId: true } });
  if (!initial) return fail(404, 'Proposta não encontrada.');
  await expireStaleRounds({ id: initial.negotiationId });

  const offer = await prisma.offer.findUniqueOrThrow({
    where: { id: offerId },
    include: { negotiation: { include: { booking: true } }, listing: true },
  });
  const { negotiation, listing } = offer;
  if (offer.status !== 'PENDING' || negotiation.status !== 'OPEN') {
    return fail(409, 'Esta proposta não está mais pendente.');
  }

  const side = await resolveSide(actorId, negotiation.customerId, listing);
  if (!side) return fail(403, 'Sem permissão.');
  // Retirar a própria proposta continua permitido (só desfaz); aceitar/contrapropor como cliente não.
  if (side === 'CUSTOMER' && action !== 'WITHDRAW' && (await isPlatformAdmin(actorId))) {
    return fail(403, ADMIN_CANNOT_BUY_MESSAGE);
  }
  const proposerSide: Side = offer.proposedById === negotiation.customerId ? 'CUSTOMER' : 'LISTING';
  if (action === 'WITHDRAW' ? side !== proposerSide : side === proposerSide) {
    return fail(403, action === 'WITHDRAW' ? 'Só quem propôs pode retirar a proposta.' : 'Aguarde a resposta da outra parte.');
  }

  const conversation = negotiation.conversationId
    ? await prisma.conversation.findUnique({
        where: { id: negotiation.conversationId },
        include: { participants: { select: { id: true } } },
      })
    : null;
  const participantIds = conversation?.participants.map((p) => p.id) ?? [negotiation.customerId, actorId];
  const actor = await prisma.user.findUniqueOrThrow({ where: { id: actorId }, select: { name: true } });
  const unitSuffix = offer.unit === 'MONTHLY' ? '/mês' : '';
  const valueText = `${formatBRL(offer.value)}${unitSuffix}`;

  let resolutionText: string;
  let notificationTitle: string;

  if (action === 'ACCEPT') {
    const effect =
      negotiation.operationType === 'DAILY_RENT'
        ? ' A reserva foi confirmada com esse valor.'
        : ' Valor acordado — o anúncio continua disponível até o fechamento ser registrado.';
    resolutionText = `✅ ${actor.name} aceitou a proposta de ${valueText}.${effect}`;
    notificationTitle = 'Proposta aceita! 🎉';
  } else {
    resolutionText =
      action === 'REJECT'
        ? `❌ ${actor.name} recusou a proposta de ${valueText}.`
        : `↩️ ${actor.name} retirou a proposta de ${valueText}.`;
    notificationTitle = action === 'REJECT' ? 'Proposta recusada' : 'Proposta retirada';
  }

  /** Mensagem do desfecho + cards antigos + publicação + avisos — na transação da decisão. */
  const sideEffects = async (tx: Prisma.TransactionClient): Promise<void> => {
    const events: OutboxEvent[] = [];
    if (conversation) {
      if (action !== 'WITHDRAW') {
        await tx.message.updateMany({
          where: { conversationId: conversation.id, type: 'OFFER_REQUEST', metadata: { contains: offer.id } },
          data: { type: action === 'ACCEPT' ? 'OFFER_APPROVED' : 'OFFER_REJECTED' },
        });
      }
      const text = await tx.message.create({
        data: { content: resolutionText, type: 'TEXT', senderId: actorId, conversationId: conversation.id },
        select: { id: true },
      });
      await tx.conversation.update({ where: { id: conversation.id }, data: { updatedAt: new Date() } });
      events.push({ type: 'EMIT_MESSAGE', payload: { messageId: text.id } });
    }
    events.push({ type: 'EMIT_NEGOTIATION', payload: { negotiationId: negotiation.id, userIds: participantIds } });
    events.push(...notifyEvents(participantIds.filter((id) => id !== actorId), notificationTitle, `${resolutionText} ("${listing.name}")`, 'INFO'));
    await enqueue(tx, events);
  };

  try {
    if (action === 'ACCEPT') {
      await acceptRound(offer, negotiation, listing, actorId, sideEffects);
    } else {
      const nextStatus = action === 'REJECT' ? 'REJECTED' : 'WITHDRAWN';
      await prisma.$transaction(async (tx) => {
        const updated = await tx.offer.updateMany({ where: { id: offer.id, status: 'PENDING' }, data: { status: nextStatus } });
        if (updated.count === 0) throw new Error('STALE');
        await tx.negotiation.update({ where: { id: negotiation.id }, data: { status: 'CLOSED' } });
        await sideEffects(tx);
      });
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'STALE') return fail(409, 'Esta proposta não está mais pendente.');
    if (error instanceof Error && error.message === 'OVERLAP') {
      return fail(400, 'As datas desta reserva já foram ocupadas por outra reserva confirmada.');
    }
    if (error instanceof Error && error.message === 'BOOKING_NOT_PENDING') {
      return fail(400, 'A reserva desta negociação não está mais pendente.');
    }
    if (error instanceof Error && error.message === 'BOOKING_EXPIRED') {
      return fail(400, 'O período desta reserva já passou — a solicitação expirou.');
    }
    if (error instanceof Error && error.message === 'ALREADY_SOLD') {
      return fail(409, 'O fechamento deste imóvel já foi registrado em outra negociação.');
    }
    if (error instanceof Error && error.message === 'NOT_AVAILABLE') {
      return fail(409, 'Este anúncio não está disponível para negociação.');
    }
    if (error instanceof Error && error.message === 'AGREEMENT_IN_FORCE') {
      return fail(409, 'Já existe um valor acordado com outro interessado neste imóvel. Registre o fechamento ou desfaça aquele acordo antes de aceitar outro.');
    }
    throw error;
  }
  kickOutbox();

  return { status: 200, body: await loadSnapshot(negotiation.id) };
}

type OfferRow = { id: string; value: number };
type NegotiationRow = {
  id: string;
  operationType: string;
  customerId: string;
  leadId: string | null;
  conversationId: string | null;
  booking: { id: string; status: string; startDate: Date; endDate: Date } | null;
};
type ListingRow = { id: string; status: string };
type SideEffects = (tx: Prisma.TransactionClient) => Promise<void>;

/**
 * Aceite de uma rodada.
 * - Venda e locação mensal: registra o VALOR ACORDADO. Não marca vendido/alugado, não cancela as
 *   outras propostas e não leva a oportunidade a Ganho — isso só acontece no fechamento
 *   registrado (registerDealClosure). Um acordo vigente por imóvel.
 * - Diária: confirma a reserva com o valor (mesma checagem de conflito da aprovação).
 */
async function acceptRound(offer: OfferRow, negotiation: NegotiationRow, listing: ListingRow, actorId: string, sideEffects: SideEffects): Promise<void> {
  const markAccepted = async (tx: Prisma.TransactionClient) => {
    const updated = await tx.offer.updateMany({ where: { id: offer.id, status: 'PENDING' }, data: { status: 'ACCEPTED' } });
    if (updated.count === 0) throw new Error('STALE');
    await tx.negotiation.update({ where: { id: negotiation.id }, data: { status: 'AGREED', agreedValue: offer.value, agreedAt: new Date() } });
    await tx.negotiationEvent.create({ data: { negotiationId: negotiation.id, type: 'AGREED', actorId, value: offer.value } });
  };

  if (DEAL_OPERATIONS.has(negotiation.operationType)) {
    await prisma.$transaction(async (tx) => {
      const current = await tx.listing.findUniqueOrThrow({ where: { id: listing.id }, select: { status: true } });
      if (current.status === 'SOLD' || current.status === 'RENTED') throw new Error('ALREADY_SOLD');
      if (current.status !== 'APPROVED') throw new Error('NOT_AVAILABLE');
      const inForce = await tx.negotiation.count({
        where: { listingId: listing.id, id: { not: negotiation.id }, status: { in: ['AGREED', 'DEAL_CLOSED'] }, agreedAt: { not: null } },
      });
      if (inForce > 0) throw new Error('AGREEMENT_IN_FORCE');
      await markAccepted(tx);
      await sideEffects(tx);
    });
    if (negotiation.leadId) {
      try {
        await advanceLeadBySystem(negotiation.leadId, 'NEGOTIATION', 'valor acordado no chat');
      } catch (err) {
        console.error('Falha ao avançar o Lead após acordo de valor:', err);
      }
    }
    return;
  }

  if (negotiation.operationType === 'DAILY_RENT') {
    const booking = negotiation.booking;
    if (!booking) throw new Error('BOOKING_NOT_PENDING');
    await prisma.$transaction(async (tx) => {
      const current = await tx.booking.findUniqueOrThrow({ where: { id: booking.id } });
      if (current.status !== 'PENDING') throw new Error('BOOKING_NOT_PENDING');
      if (isRequestExpired(current)) throw new Error('BOOKING_EXPIRED');
      const overlapping = await tx.booking.count({
        where: {
          listingId: listing.id,
          status: 'CONFIRMED',
          id: { not: booking.id },
          ...overlappingStay(current.startDate, current.endDate),
        },
      });
      if (overlapping > 0) throw new Error('OVERLAP');
      await markAccepted(tx);
      await tx.booking.update({ where: { id: booking.id }, data: { status: 'CONFIRMED', discountedPrice: offer.value, confirmedAt: new Date() } });

      if (negotiation.conversationId) {
        await tx.message.updateMany({
          where: { conversationId: negotiation.conversationId, type: 'BOOKING_REQUEST', metadata: { contains: booking.id } },
          data: { type: 'BOOKING_APPROVED' },
        });
        const cards = await tx.message.findMany({
          where: { conversationId: negotiation.conversationId, type: 'BOOKING_APPROVED', metadata: { contains: booking.id } },
          select: { id: true, type: true, conversationId: true },
        });
        const conv = await tx.conversation.findUnique({
          where: { id: negotiation.conversationId },
          include: { participants: { select: { id: true } } },
        });
        const userIds = conv?.participants.map((p) => p.id) ?? [];
        await enqueue(tx, cards.map((card) => ({ type: 'EMIT_EVENT' as const, payload: { userIds, event: 'messageUpdated', data: card } })));
      }
      await sideEffects(tx);
    }, { isolationLevel: 'Serializable' });
  } else {
    await prisma.$transaction(async (tx) => { await markAccepted(tx); await sideEffects(tx); });
  }

  // Diária: a reserva confirmada é o marco de Ganho da oportunidade.
  if (negotiation.leadId) {
    try {
      await advanceLeadBySystem(negotiation.leadId, 'WON', 'reserva confirmada com valor negociado');
    } catch (err) {
      console.error('Falha ao mover o Lead pra WON após aceite de negociação:', err);
    }
  }
}

// ─── Fechamento registrado / acordo desfeito ─────────────────────────────────────────────────

/**
 * Registra o FECHAMENTO de um acordo (venda ou locação mensal) — só o lado do anúncio. Só aqui o
 * imóvel sai da oferta (vendido/alugado), as outras negociações são encerradas e a oportunidade
 * vai a Ganho. Também vale para confirmar um acordo legado (anterior a esta versão).
 */
export async function registerDealClosure({
  actorId, negotiationId, note,
}: { actorId: string; negotiationId: string; note?: string | null | undefined }): Promise<Result> {
  const negotiation = await prisma.negotiation.findUnique({
    where: { id: negotiationId },
    include: { listing: true, conversation: { include: { participants: { select: { id: true } } } } },
  });
  if (!negotiation) return fail(404, 'Negociação não encontrada.');
  if (!DEAL_OPERATIONS.has(negotiation.operationType)) return fail(400, 'Fechamento se aplica a venda e locação mensal.');
  const side = await resolveSide(actorId, negotiation.customerId, negotiation.listing);
  if (side !== 'LISTING') return fail(403, 'Só quem anuncia o imóvel registra o fechamento.');
  if (negotiation.status !== 'AGREED') {
    return fail(409, negotiation.status === 'DEAL_CLOSED' ? 'O fechamento já foi registrado.' : 'Não há valor acordado para fechar nesta negociação.');
  }

  const closedStatus = negotiation.operationType === 'SALE' ? 'SOLD' : 'RENTED';
  const participantIds = negotiation.conversation?.participants.map((p) => p.id) ?? [negotiation.customerId, actorId];
  const actor = await prisma.user.findUniqueOrThrow({ where: { id: actorId }, select: { name: true } });
  const what = negotiation.operationType === 'SALE' ? 'da venda' : 'da locação';
  const text = `🤝 ${actor.name} registrou o fechamento ${what} por ${formatBRL(negotiation.agreedValue ?? 0)}${negotiation.operationType === 'MONTHLY_RENT' ? '/mês' : ''}.${note?.trim() ? ` Observação: ${note.trim()}` : ''}`;

  try {
    await prisma.$transaction(async (tx) => {
      const current = await tx.listing.findUniqueOrThrow({ where: { id: negotiation.listingId }, select: { status: true } });
      // Legado: o imóvel já pode estar como vendido/alugado por causa do aceite antigo.
      if (current.status !== 'APPROVED' && current.status !== closedStatus) throw new Error('NOT_AVAILABLE');
      const otherClosed = await tx.negotiation.count({ where: { listingId: negotiation.listingId, status: 'DEAL_CLOSED', id: { not: negotiationId } } });
      if (otherClosed > 0) throw new Error('ALREADY_SOLD');

      const updated = await tx.negotiation.updateMany({
        where: { id: negotiationId, status: 'AGREED' },
        data: { status: 'DEAL_CLOSED', dealClosedAt: new Date(), agreedAt: negotiation.agreedAt ?? negotiation.updatedAt },
      });
      if (updated.count === 0) throw new Error('STALE');
      await tx.negotiationEvent.create({ data: { negotiationId, type: 'DEAL_CLOSED', actorId, value: negotiation.agreedValue, reason: note?.trim() || null } });
      await tx.listing.update({ where: { id: negotiation.listingId }, data: { status: closedStatus } });

      // Agora sim: o imóvel saiu da oferta — encerra as outras negociações e rodadas pendentes.
      const others = await tx.negotiation.findMany({
        where: { listingId: negotiation.listingId, status: { in: ['OPEN', 'AGREED'] }, id: { not: negotiationId } },
        include: { conversation: { include: { participants: { select: { id: true } } } } },
      });
      await tx.offer.updateMany({ where: { listingId: negotiation.listingId, status: 'PENDING' }, data: { status: 'CANCELLED' } });
      const events: OutboxEvent[] = [];
      for (const other of others) {
        await tx.negotiation.update({ where: { id: other.id }, data: { status: 'CLOSED' } });
        events.push({ type: 'EMIT_NEGOTIATION', payload: { negotiationId: other.id, userIds: other.conversation?.participants.map((p) => p.id) ?? [] } });
      }

      if (negotiation.conversationId) {
        const message = await tx.message.create({ data: { content: text, type: 'TEXT', senderId: actorId, conversationId: negotiation.conversationId }, select: { id: true } });
        await tx.conversation.update({ where: { id: negotiation.conversationId }, data: { updatedAt: new Date() } });
        events.push({ type: 'EMIT_MESSAGE', payload: { messageId: message.id } });
      }
      events.push({ type: 'EMIT_NEGOTIATION', payload: { negotiationId, userIds: participantIds } });
      events.push(...notifyEvents(participantIds.filter((id) => id !== actorId), 'Fechamento registrado', `${text} ("${negotiation.listing.name}")`, 'INFO'));
      await enqueue(tx, events);
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'STALE') return fail(409, 'A negociação mudou. Recarregue a conversa.');
    if (error instanceof Error && error.message === 'ALREADY_SOLD') return fail(409, 'Outro fechamento já foi registrado para este imóvel.');
    if (error instanceof Error && error.message === 'NOT_AVAILABLE') return fail(409, 'Este anúncio está arquivado ou indisponível. Reative-o antes de registrar o fechamento.');
    throw error;
  }
  kickOutbox();

  if (negotiation.leadId) {
    try {
      await advanceLeadBySystem(negotiation.leadId, 'WON', 'fechamento registrado');
    } catch (err) {
      console.error('Falha ao mover o Lead pra WON após fechamento:', err);
    }
  }
  return { status: 200, body: await loadSnapshot(negotiationId) };
}

/**
 * Desfaz um acordo ou um fechamento (documentação, vistoria, financiamento…) — qualquer uma das
 * partes, com motivo obrigatório. A negociação é encerrada (histórico preservado) e a conversa
 * pode abrir uma nova; se havia fechamento vigente, o imóvel volta a ficar disponível.
 */
export async function undoAgreement({
  actorId, negotiationId, reason,
}: { actorId: string; negotiationId: string; reason: string }): Promise<Result> {
  if (!reason || reason.trim().length < 5) return fail(400, 'Informe o motivo (pelo menos 5 caracteres).');
  const negotiation = await prisma.negotiation.findUnique({
    where: { id: negotiationId },
    include: { listing: true, conversation: { include: { participants: { select: { id: true } } } } },
  });
  if (!negotiation) return fail(404, 'Negociação não encontrada.');
  if (!DEAL_OPERATIONS.has(negotiation.operationType)) return fail(400, 'Só acordos de venda e locação mensal podem ser desfeitos aqui.');
  const side = await resolveSide(actorId, negotiation.customerId, negotiation.listing);
  if (!side) return fail(403, 'Sem permissão.');
  if (negotiation.status !== 'AGREED' && negotiation.status !== 'DEAL_CLOSED') return fail(409, 'Não há acordo vigente nesta negociação.');

  const wasClosed = negotiation.status === 'DEAL_CLOSED';
  const legacySold = negotiation.status === 'AGREED' && !negotiation.agreedAt;
  const closedStatus = negotiation.operationType === 'SALE' ? 'SOLD' : 'RENTED';
  const participantIds = negotiation.conversation?.participants.map((p) => p.id) ?? [negotiation.customerId, actorId];
  const actor = await prisma.user.findUniqueOrThrow({ where: { id: actorId }, select: { name: true } });
  const text = `↩️ ${actor.name} desfez ${wasClosed ? 'o fechamento' : 'o acordo'} de ${formatBRL(negotiation.agreedValue ?? 0)}${negotiation.operationType === 'MONTHLY_RENT' ? '/mês' : ''}. Motivo: ${reason.trim()}`;

  await prisma.$transaction(async (tx) => {
    const updated = await tx.negotiation.updateMany({
      where: { id: negotiationId, status: negotiation.status },
      data: { status: 'CLOSED' },
    });
    if (updated.count === 0) return;
    await tx.negotiationEvent.create({ data: { negotiationId, type: 'UNDONE', actorId, value: negotiation.agreedValue, reason: reason.trim() } });
    // Só um fechamento vigente tira o imóvel da oferta: desfeito, volta a ficar disponível.
    if ((wasClosed || legacySold) && negotiation.listing.status === closedStatus) {
      await tx.listing.update({ where: { id: negotiation.listingId }, data: { status: 'APPROVED' } });
    }
    const events: OutboxEvent[] = [];
    if (negotiation.conversationId) {
      const message = await tx.message.create({ data: { content: text, type: 'TEXT', senderId: actorId, conversationId: negotiation.conversationId }, select: { id: true } });
      await tx.conversation.update({ where: { id: negotiation.conversationId }, data: { updatedAt: new Date() } });
      events.push({ type: 'EMIT_MESSAGE', payload: { messageId: message.id } });
    }
    events.push({ type: 'EMIT_NEGOTIATION', payload: { negotiationId, userIds: participantIds } });
    events.push(...notifyEvents(participantIds.filter((id) => id !== actorId), wasClosed ? 'Fechamento desfeito' : 'Acordo desfeito', `${text} ("${negotiation.listing.name}")`, 'INFO'));
    await enqueue(tx, events);
  });
  kickOutbox();

  if (negotiation.leadId) {
    try {
      await transitionLead({
        leadId: negotiation.leadId, to: 'NEGOTIATION', actorMemberId: null, expectedStatus: 'WON', reopen: true,
        note: `automático: ${wasClosed ? 'fechamento' : 'acordo'} desfeito — ${reason.trim()}`,
      });
    } catch (err) {
      console.error('Falha ao reabrir o Lead após desfazer acordo:', err);
    }
  }
  return { status: 200, body: await loadSnapshot(negotiationId) };
}
