import type { Prisma } from '@prisma/client';

/**
 * Identidade estável da conversa: uma por cliente e anúncio. A busca-ou-criação roda sob uma
 * trava de transação no Postgres (advisory lock) por par anúncio+cliente — dois pedidos
 * simultâneos (duplo clique, reenvio, reserva + "entrar em contato") encontram a mesma conversa
 * em vez de criar duas.
 *
 * Busca só pelo cliente, não pelo par cliente+contato: em imóvel de imobiliária o segundo
 * participante muda conforme o Lead é (re)atribuído no CRM (ver syncConversationParticipant).
 */
export async function lockCustomerListing(tx: Prisma.TransactionClient, listingId: string, customerId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`conv:${listingId}:${customerId}`}))`;
}

export async function findOrCreateCustomerConversation(
  tx: Prisma.TransactionClient,
  { listingId, customerId, contactId, leadId }: { listingId: string; customerId: string; contactId: string | null; leadId: string | null }
) {
  await lockCustomerListing(tx, listingId, customerId);
  const existing = await tx.conversation.findFirst({
    where: { propertyId: listingId, participants: { some: { id: customerId } } },
    include: { participants: { select: { id: true } } },
    orderBy: { createdAt: 'asc' },
  });
  if (existing) {
    if (leadId && !existing.leadId) {
      const linked = await tx.conversation.update({
        where: { id: existing.id },
        data: { leadId },
        include: { participants: { select: { id: true } } },
      });
      return { conversation: linked, created: false };
    }
    return { conversation: existing, created: false };
  }
  const participantIds = contactId && contactId !== customerId ? [customerId, contactId] : [customerId];
  const conversation = await tx.conversation.create({
    data: { propertyId: listingId, leadId, participants: { connect: participantIds.map((id) => ({ id })) } },
    include: { participants: { select: { id: true } } },
  });
  return { conversation, created: true };
}
