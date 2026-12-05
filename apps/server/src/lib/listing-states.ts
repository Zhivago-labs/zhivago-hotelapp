/**
 * Três perguntas diferentes sobre um anúncio, com respostas próprias (P1 · Aprovação e
 * disponibilidade com significados próprios). Antes um único "aprovado" respondia a todas:
 *
 * 1. Publicação — o anúncio está no ar? (rascunho, aguardando aprovação da imobiliária,
 *    publicado, devolvido para ajustes, arquivado). Quem aprova depende de quem anuncia: pessoa
 *    física publica direto; anúncio de imobiliária passa pela própria equipe (`review`).
 * 2. Disponibilidade comercial — publicado, ele ainda pode ser negociado? (disponível, vendido,
 *    alugado). Vendido/alugado continuam abrindo pelo link, mas saem da busca.
 * 3. Verificação documental — os documentos do ANUNCIANTE (imobiliária) foram conferidos pela
 *    Zhivago? Não diz nada sobre o imóvel em si e não depende da aprovação do anúncio.
 *
 * Gravação: `Listing.status` continua sendo a coluna de publicação + fechamento (o app nativo lê
 * esse campo); estas funções são a leitura oficial, usada pela API e pelo site.
 */

export type Publication = 'DRAFT' | 'IN_REVIEW' | 'PUBLISHED' | 'REJECTED' | 'ARCHIVED';
export type Availability = 'AVAILABLE' | 'SOLD' | 'RENTED';
export type ReviewPolicy = 'DIRECT' | 'TEAM';

export function publicationOf(status: string): Publication {
  switch (status) {
    case 'DRAFT': return 'DRAFT';
    case 'PENDING': return 'IN_REVIEW';
    case 'REJECTED': return 'REJECTED';
    case 'REMOVED': return 'ARCHIVED';
    default: return 'PUBLISHED'; // APPROVED, SOLD, RENTED
  }
}

/** Só faz sentido para anúncio publicado; nos demais estados é `null`. */
export function availabilityOf(status: string): Availability | null {
  if (status === 'SOLD') return 'SOLD';
  if (status === 'RENTED') return 'RENTED';
  return status === 'APPROVED' ? 'AVAILABLE' : null;
}

/** Quem aprova a publicação: ninguém (pessoa física publica direto) ou a equipe da imobiliária. */
export function reviewPolicyOf(listing: { organizationId?: string | null }): ReviewPolicy {
  return listing.organizationId ? 'TEAM' : 'DIRECT';
}

/** Verificação documental do anunciante (imobiliária conferida pela Zhivago). */
export function advertiserVerifiedOf(listing: {
  organization?: { verified?: boolean | null } | null;
  owner?: { accountType?: string | null; verified?: boolean | null } | null;
}): boolean {
  return Boolean(listing.organization?.verified || (listing.owner?.accountType === 'AGENCY' && listing.owner?.verified));
}

export function listingStates(listing: {
  status: string;
  organizationId?: string | null;
  organization?: { verified?: boolean | null } | null;
  owner?: { accountType?: string | null; verified?: boolean | null } | null;
}) {
  return {
    publication: publicationOf(listing.status),
    availability: availabilityOf(listing.status),
    review: reviewPolicyOf(listing),
    advertiserVerified: advertiserVerifiedOf(listing),
  };
}
