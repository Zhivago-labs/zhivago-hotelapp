import { prisma } from './prisma.js';

/**
 * "Remover anúncio" — mesma operação para anunciante, imobiliária e administração.
 *
 * Arquivar (status REMOVED) tira o anúncio da busca e bloqueia negócios novos (reserva, proposta,
 * aceite, conversa nova exigem anúncio APPROVED), mas preserva tudo o que já aconteceu: reservas,
 * conversas, mensagens, propostas, avaliações e denúncias continuam visíveis para as partes.
 *
 * Exclusão definitiva só para RASCUNHO sem nenhum vínculo — antes, a exclusão física apagava em
 * cascata reservas/conversas/avaliações ou falhava por causa dos leads do CRM.
 */
export type ArchiveResult =
  | { ok: true; deleted: boolean; archived: boolean; alreadyArchived?: boolean }
  | { ok: false; status: number; error: string };

export async function archiveOrDeleteListing({
  listingId, actorId, reason, requireReason = false,
}: { listingId: string; actorId: string; reason?: string | null | undefined; requireReason?: boolean }): Promise<ArchiveResult> {
  const cleanReason = reason?.trim() || null;
  if (requireReason && (!cleanReason || cleanReason.length < 5)) {
    return { ok: false, status: 400, error: 'Informe o motivo da remoção (pelo menos 5 caracteres).' };
  }

  const listing = await prisma.listing.findUnique({
    where: { id: listingId },
    select: {
      id: true, status: true,
      _count: { select: { leads: true, bookings: true, offers: true, conversations: true, reviews: true, negotiations: true } },
    },
  });
  if (!listing) return { ok: false, status: 404, error: 'Imóvel não encontrado.' };

  const c = listing._count;
  const hasLinks = c.leads + c.bookings + c.offers + c.conversations + c.reviews + c.negotiations > 0;

  if (listing.status === 'DRAFT' && !hasLinks) {
    await prisma.listing.delete({ where: { id: listingId } });
    return { ok: true, deleted: true, archived: false };
  }
  if (listing.status === 'REMOVED') return { ok: true, deleted: false, archived: true, alreadyArchived: true };

  await prisma.listing.update({
    where: { id: listingId },
    data: { status: 'REMOVED', archivedAt: new Date(), archivedById: actorId, archiveReason: cleanReason },
  });
  return { ok: true, deleted: false, archived: true };
}
