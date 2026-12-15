import type { FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { parse as parseCsv } from 'csv-parse/sync';

import path from 'node:path';
import { publicationIssues, omitOtherModalities, roomCountIssue } from '../lib/listing-publication.js';
import { prisma } from '../lib/prisma.js';
import { validationIssues } from '../lib/validation.js';
import { catalogListing } from '../lib/catalog-listing.js';
import { saveListingPhoto, InvalidImageError } from '../lib/images.js';
import { sendNotification } from '../services/notification.service.js';
import { LEAD_DISTRIBUTION_ROLES } from '../lib/leads.js';
import { logOrgAudit } from '../lib/organizations.js';
import { archiveOrDeleteListing } from '../lib/listing-archive.js';
import { legacyModalityFields, resolveModality } from '../lib/listing-modality.js';
import { listingStates } from '../lib/listing-states.js';
import { priceUnitOf } from '../lib/api-contract.js';
import { parseSearchParams, searchCatalog, catalogByIds, catalogRegions, catalogHome } from '../lib/catalog-search.js';
import { getMembership } from '../lib/organizations.js';

const MAX_LISTING_IMAGES = 10;

/**
 * Vínculo com imobiliária que vale para agir AGORA. Quem saiu da equipe mantém a associação
 * inativa (histórico preservado), mas publica e importa em nome próprio.
 */
async function activeMembershipOf(userId: string) {
  const membership = await getMembership(userId);
  return membership?.status === 'ACTIVE' ? membership : null;
}
const MAX_FEATURES = 15;
const MAX_NEIGHBORHOOD = 1500;

/**
 * "Outros diferenciais": JSON com textos curtos digitados pelo anunciante. Normaliza (sem vazios,
 * sem repetição, até 40 caracteres cada, no máximo 15) e devolve `null` quando não sobra nada.
 */
export function normalizeFeatures(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let list: unknown;
  try { list = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(list)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const text = item.trim().replace(/\s+/g, ' ').slice(0, 40);
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push(text);
    if (out.length >= MAX_FEATURES) break;
  }
  return out.length ? JSON.stringify(out) : null;
}
const MAX_IMPORT_ROWS = 500;


// Multipart manda tudo como string ("true"/"false") — `z.coerce.boolean()` seria um bug clássico
// aqui (`Boolean("false") === true`). Usado só pelo schema de criação (multipart); a edição chega
// via JSON com booleans nativos, então usa `z.boolean().optional()` direto.
const multipartBoolean = z
  .union([z.literal('true'), z.literal('false')])
  .optional()
  .transform((v) => (v === undefined ? undefined : v === 'true'));

/**
 * Etapa 5 do cadastro — "Assumir todos os Leads deste empreendimento" (seções 10/74/75 da spec).
 * Valida que quem está assumindo é elegível (ACTIVE, role em LEAD_DISTRIBUTION_ROLES,
 * receiveLeads=true) e que o empreendimento não tem outro Lead Owner já — não sobrescreve
 * silenciosamente. Retorna uma mensagem de erro, ou `null` se aplicado (ou já era o mesmo dono).
 */
async function assumeBuildingLeadOwnership(
  buildingId: string,
  organizationId: string,
  memberId: string
): Promise<string | null> {
  const [building, member] = await Promise.all([
    prisma.organizationBuilding.findUnique({ where: { id: buildingId } }),
    prisma.organizationMember.findUnique({ where: { id: memberId } }),
  ]);
  if (!building || building.organizationId !== organizationId) return 'Empreendimento não encontrado.';
  if (
    !member ||
    member.organizationId !== organizationId ||
    member.status !== 'ACTIVE' ||
    !member.receiveLeads ||
    !(LEAD_DISTRIBUTION_ROLES as readonly string[]).includes(member.role)
  ) {
    return 'Você precisa estar ativo e elegível para receber leads para assumir este empreendimento.';
  }
  if (building.leadOwnerMemberId === memberId) return null;
  if (building.leadOwnerMemberId) {
    const currentOwner = await prisma.organizationMember.findUnique({
      where: { id: building.leadOwnerMemberId },
      include: { user: { select: { name: true } } },
    });
    return `Este empreendimento já possui ${currentOwner?.user.name ?? 'outra pessoa'} como responsável pelos leads.`;
  }
  await prisma.organizationBuilding.update({ where: { id: buildingId }, data: { leadOwnerMemberId: memberId } });
  return null;
}

// ─── LISTAR IMÓVEIS (público) ─────────────────────────────────────────────────

export async function getListings(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  try {
    const listings = await prisma.listing.findMany({
      // Só o que está disponível: vendido (SOLD) e alugado (RENTED) somem das telas públicas — o
      // link direto continua abrindo (getListingById) e o dono os vê no painel.
      where: {
        status: 'APPROVED', isDemo: false
      },
      orderBy: { createdAt: 'desc' },
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            avatar: true,
            accountType: true,
            companyName: true, logoUrl: true,
            creci: true,
            verified: true,
          },
        },
        // Sem isto, imóveis de organização (owner null) não carregavam o selo de
        // verificação na listagem pública — só na página de detalhe (que já inclui).
        organization: { select: { id: true, name: true, logo: true, verified: true } },
        images: { orderBy: { order: 'asc' } },
      },
    });
    // Mesmos campos derivados do catálogo novo (unidade do preço e estados) — o app recebe a
    // mesma leitura que o site (contrato em lib/api-contract.ts).
    return reply.send(listings.map((listing) => ({ ...catalogListing(listing), priceUnit: priceUnitOf(listing.operationType), states: listingStates(listing) })));
  } catch {
    return reply.status(500).send({ error: 'Erro ao buscar imóveis.' });
  }
}

// ─── BUSCA DO CATÁLOGO (público) ──────────────────────────────────────────────
// Filtros, projeção e paginação no banco (lib/catalog-search.ts). `GET /listings` continua igual
// para o app nativo, que ainda baixa a lista inteira.

export async function searchListings(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const params = parseSearchParams(request.query);
  if (params.ids) return reply.send({ listings: await catalogByIds(params.ids) });
  return reply.send(await searchCatalog(params));
}

export async function getCatalogRegions(_request: FastifyRequest, reply: FastifyReply): Promise<void> {
  return reply.send(await catalogRegions());
}

export async function getCatalogHome(_request: FastifyRequest, reply: FastifyReply): Promise<void> {
  return reply.send(await catalogHome());
}

// ─── OBTER UM IMÓVEL (público) ────────────────────────────────────────────────

export async function getListingById(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id } = request.params as { id: string };

  try {
    const listing = await prisma.listing.findUnique({
      where: { id },
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            avatar: true,
            email: true,
            phone: true,
            accountType: true,
            companyName: true, logoUrl: true,
            creci: true,
            verified: true,
            createdAt: true,
            _count: { select: { listings: { where: { status: 'APPROVED', isDemo: false } } } },
          },
        },
        organization: {
          select: {
            id: true, name: true, logo: true, verified: true, createdAt: true,
            // WhatsApp comercial da vitrine (Configurações › Imobiliária): é o destino do botão
            // "WhatsApp" nos anúncios da imobiliária, que não têm `owner` com telefone.
            whatsapp: true,
            _count: { select: { listings: { where: { status: 'APPROVED', isDemo: false } } } },
          },
        },
        agent: { select: { id: true, name: true, avatar: true } },
        images: { orderBy: { order: 'asc' } },
      },
    });

    if (!listing) {
      return reply.status(404).send({ error: 'Imóvel não encontrado.' });
    }

    // JWT opcional: tenta identificar o requisitante tanto pra checar acesso a status não-públicos
    // quanto pra não contar a própria visita do dono como "visualização" da métrica.
    let requesterId: string | null = null;
    let requesterRole: string | null = null;
    try {
      await request.jwtVerify();
      const user = request.user as { id: string; role: string };
      requesterId = user.id;
      requesterRole = user.role;
    } catch {
      // sem token válido — segue como visitante anônimo
    }

    const isPublicStatus = !listing.isDemo && ['APPROVED', 'SOLD', 'RENTED'].includes(listing.status);
    const isAdmin = requesterRole === 'ADMIN';

    // Anúncio de organização (B2B): "dono" é o corretor responsável ou quem gerencia a
    // organização dona do anúncio (OWNER/ADMIN) — ownerId fica null nesse caso, então a checagem
    // por ownerId sozinha não basta.
    let isOwner = requesterId !== null && listing.ownerId === requesterId;
    if (!isOwner && requesterId !== null && listing.organizationId) {
      if (listing.agentId === requesterId) {
        isOwner = true;
      } else {
        const membership = await getMembership(requesterId);
        isOwner =
          membership?.status === 'ACTIVE' && membership.organizationId === listing.organizationId &&
          (membership.role === 'OWNER' || membership.role === 'ADMIN');
      }
    }

    if (!isPublicStatus) {
      // Rascunhos e imóveis em moderação não devem vazar por link direto — só o
      // dono ou um admin pode visualizá-los fora dos status públicos.
      if (!isOwner && !isAdmin) {
        return reply.status(404).send({ error: 'Imóvel não encontrado.' });
      }
    } else if (!isOwner && !isAdmin) {
      // Visitas do anunciante e da moderação ficam fora da audiência.
      // Fire-and-forget: não atrasa a resposta nem falha a request se der erro.
      prisma.listing.update({ where: { id }, data: { viewCount: { increment: 1 } } }).catch(() => {});
    }

    // API pública sanitizada (seção 92/126 da spec): e-mail do anunciante não tem uso público
    // legítimo nesta plataforma — nunca deve vazar pra quem não é o próprio dono/responsável nem
    // admin (antes ia pra qualquer visitante). `phone` continua exposto de propósito: é o dado
    // que alimenta o botão "Falar no WhatsApp" (canal secundário, seção 90) — remover também
    // quebraria essa funcionalidade existente sem necessidade real de privacidade adicional (o
    // link do WhatsApp já expõe o número por natureza, é um contato ativo que o dono aceitou).
    const visible =
      isOwner || isAdmin || !listing.owner
        ? listing
        : { ...listing, owner: { ...listing.owner, email: null } };
    // Publicação, disponibilidade e verificação do anunciante, cada uma com seu próprio campo.
    const sanitized = { ...visible, priceUnit: priceUnitOf(listing.operationType), states: listingStates(listing) };

    // Piso sigiloso de negociação: omitido por padrão (lib/prisma.ts); só o próprio anunciante o
    // recebe, pra preencher a edição do anúncio.
    if (isOwner) {
      const floor = await prisma.listing.findUnique({
        where: { id },
        select: { minNegotiablePrice: true },
      });
      return reply.send({ ...sanitized, minNegotiablePrice: floor?.minNegotiablePrice ?? null });
    }

    return reply.send(sanitized);
  } catch {
    return reply.status(500).send({ error: 'Erro ao buscar imóvel.' });
  }
}

// ─── IMÓVEIS SEMELHANTES (público) — seção 94/95 da spec ─────────────────────

const SIMILAR_LISTINGS_LIMIT = 4;
const SIMILAR_LISTINGS_CANDIDATE_POOL = 300;

const PUBLIC_LISTING_INCLUDE = {
  owner: {
    select: { id: true, name: true, avatar: true, accountType: true, companyName: true, logoUrl: true, creci: true, verified: true },
  },
  organization: { select: { id: true, name: true, logo: true, verified: true } },
  images: { orderBy: { order: 'asc' as const } },
};

export async function getSimilarListings(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { id } = request.params as { id: string };

  const listing = await prisma.listing.findUnique({ where: { id } });
  if (!listing || listing.isDemo || !['APPROVED', 'SOLD', 'RENTED'].includes(listing.status)) return reply.status(404).send({ error: 'Imóvel não encontrado.' });

  // Vindo da vitrine (?escopo=imobiliaria), só imóveis do mesmo anunciante — derivado do próprio
  // anúncio, nunca de um id enviado pelo navegador.
  const { escopo } = (request.query ?? {}) as { escopo?: string };
  const sameAdvertiser = escopo === 'imobiliaria'
    ? (listing.organizationId ? { organizationId: listing.organizationId } : { ownerId: listing.ownerId ?? '__none__' })
    : {};
  // Nunca sugerir modalidade comercial incompatível (seção 94) — filtro rígido, não só pontuação.
  const candidates = await prisma.listing.findMany({
    where: { id: { not: id }, status: 'APPROVED', isDemo: false, operationType: listing.operationType, ...sameAdvertiser },
    include: PUBLIC_LISTING_INCLUDE,
    take: SIMILAR_LISTINGS_CANDIDATE_POOL,
    orderBy: { createdAt: 'desc' },
  });

  // Prioridade (seção 94): mesmo empreendimento > mesmo bairro > mesma cidade > faixa de preço >
  // quartos > tipo. A modalidade já é garantida acima pelo filtro do WHERE.
  const scored = candidates.map((item) => {
    let score = 0;
    if (listing.buildingId && item.buildingId === listing.buildingId) score += 100;
    if (listing.bairro && item.bairro === listing.bairro) score += 40;
    if (listing.cidade && item.cidade === listing.cidade) score += 20;
    const priceDiff = Math.abs(item.price - listing.price) / (listing.price || 1);
    score += Math.max(0, 10 - priceDiff * 10);
    if (item.bedrooms === listing.bedrooms) score += 5;
    if (item.type === listing.type) score += 3;
    return { item, score };
  });

  const top = scored
    .sort((a, b) => b.score - a.score)
    .slice(0, SIMILAR_LISTINGS_LIMIT)
    .map(({ item }) => catalogListing(item));

  return reply.send(top);
}

// ─── CRIAR IMÓVEL (requer auth) ───────────────────────────────────────────────

export async function createListing(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: userId, role } = request.user as { id: string; role: string };
  if (role === 'ADMIN') {
    return reply.status(403).send({ error: 'Administradores não podem criar anúncios.' });
  }
  const activeMembership = await activeMembershipOf(userId);
  if (activeMembership && !['OWNER', 'ADMIN', 'BROKER'].includes(activeMembership.role)) {
    return reply.status(403).send({ error: 'Sem permissão para criar anúncios nesta imobiliária.' });
  }
  const parts = request.parts();
  const imageUrls: string[] = [];
  const formData: Record<string, string> = {};

  try {
    for await (const part of parts) {
      if (part.type === 'file' && part.fieldname === 'images') {
        // Sempre drena o stream do arquivo, mesmo além do limite, para não travar
        // as próximas parts do multipart (busboy exige que cada file part seja consumida).
        const buffer = await part.toBuffer();
        if (imageUrls.length >= MAX_LISTING_IMAGES) return reply.status(400).send({ error: 'Envie no máximo 10 fotos.' });

        // Nome original só como sufixo legível — sem espaços/acentos, que viram %20 na URL.
        const safeName = path.parse(part.filename).name.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 60);
        const filename = `${Date.now()}-${imageUrls.length}-${safeName || 'foto'}.webp`;
        imageUrls.push(await saveListingPhoto(buffer, filename));
      } else if (part.type === 'field') {
        formData[part.fieldname] = part.value as string;
      }
    }

    if (formData.status !== 'DRAFT' && imageUrls.length === 0) {
      return reply.status(400).send({ error: 'Envie ao menos uma imagem para o anúncio.' });
    }

    const schema = z.object({
      name: z.string().default(''),
      description: z.string().optional(),
      price: z.coerce.number().default(0),
      type: z.string(),
      // Campos antigos da modalidade: só lidos quando o cliente não manda `operationType`.
      category: z.string().optional(),
      billingCycle: z.string().optional(),
      operationType: z.enum(['SALE', 'MONTHLY_RENT', 'DAILY_RENT']).optional(),
      location: z.string().default(''),
      cep: z.string().optional(),
      logradouro: z.string().optional(),
      numero: z.string().optional(),
      complemento: z.string().optional(),
      bairro: z.string().optional(),
      cidade: z.string().optional(),
      uf: z.string().optional(),
      bedrooms: z.coerce.number(),
      suites: z.coerce.number().optional(),
      bathrooms: z.coerce.number(),
      parking: z.coerce.number(),
      privateArea: z.coerce.number().optional(),
      totalArea: z.coerce.number().optional(),
      amenities: z.string().optional(),
      checkInTime: z.string().optional(),
      checkOutTime: z.string().optional(),
      customMaxGuests: z.coerce.number().optional(),
      minimumNights: z.coerce.number().optional(),
      cleaningFee: z.coerce.number().optional(),
      houseRules: z.string().optional(),
      safetyItems: z.string().optional(),
      cancellationPolicy: z.string().optional(),
      condoFee: z.coerce.number().optional(),
      iptuAnnual: z.coerce.number().optional(),
      acceptsFinancing: multipartBoolean,
      acceptsExchange: multipartBoolean,
      iptuMonthly: z.coerce.number().optional(),
      availableFrom: z.string().optional(),
      minimumLeaseMonths: z.coerce.number().optional(),
      guaranteeTypes: z.string().optional(),
      isFurnished: multipartBoolean,
      allowPets: multipartBoolean,
      acceptsNegotiation: multipartBoolean,
      minNegotiablePrice: z.coerce.number().positive().optional(),
      features: z.string().optional(),
      neighborhood: z.string().max(MAX_NEIGHBORHOOD, 'O texto sobre a região pode ter até 1500 caracteres.').optional(),
      // Etapa 5 — Atendimento/CRM (seção 72 da spec), só usada se o criador pertencer a uma organização.
      buildingId: z.string().optional(),
      assignedAgentId: z.string().optional(), // "responsável por este imóvel" (seção 73)
      assumeBuildingLeads: multipartBoolean,
      status: z.enum(['DRAFT', 'PENDING']).default('PENDING'),
    });

    const { status, buildingId, assignedAgentId, assumeBuildingLeads, ...data } = schema.parse(formData);
    // Modalidade: `operationType` é a fonte; categoria/ciclo antigos saem derivados dele.
    const modality = resolveModality(data);
    const operation = modality.operationType;
    omitOtherModalities(data, operation);
    if (status !== 'DRAFT') {
      const issues = publicationIssues({ ...data, ...modality }, imageUrls.length);
      if (issues.length) return reply.status(400).send({ error: issues.join(' ') });
    }


    // B2B (Organization/OrganizationMember): quem pertence a uma organização cria o anúncio em
    // nome dela — organizationId no lugar de ownerId, agentId é quem criou, nunca os dois campos
    // preenchidos.
    const membership = await activeMembershipOf(userId);

    // Conta normal (sem organização): moderação automática — não passa por análise, publica direto.
    // Conta de imobiliária (organização): continua indo pra "PENDING", aprovado depois por
    // OWNER/ADMIN da própria organização (ver approveOrgListing/rejectOrgListing).
    const finalStatus = !membership && status === 'PENDING' ? 'APPROVED' : status;

    // "Responsável por este imóvel" (seção 73) só se aplica a organização, e só se o usuário
    // escolhido de fato pertencer a ela — senão cai no padrão (quem criou é o agent).
    let resolvedAgentId = membership ? userId : null;
    if (membership && assignedAgentId && assignedAgentId !== userId && !['OWNER', 'ADMIN'].includes(membership.role)) {
      return reply.status(403).send({ error: 'Somente proprietário ou administrador pode redistribuir o responsável pelo imóvel.' });
    }
    if (membership && assignedAgentId) {
      const chosen = await getMembership(assignedAgentId);
      if (chosen && chosen.status === 'ACTIVE' && chosen.organizationId === membership.organizationId) {
        resolvedAgentId = assignedAgentId;
      }
    }

    // Empreendimento (seção 8/63): só válido se pertencer à mesma organização do criador.
    let resolvedBuildingId: string | null = null;
    if (membership && buildingId) {
      const building = await prisma.organizationBuilding.findUnique({ where: { id: buildingId } });
      if (building && building.organizationId === membership.organizationId) {
        resolvedBuildingId = buildingId;
      }
    }

    // "Assumir todos os leads deste empreendimento" (seção 10/74/75) — não sobrescreve
    // silenciosamente um Lead Owner já existente; erro aqui não impede a criação do anúncio em
    // si, só a marcação de posse do empreendimento (mesmo espírito de "aditivo, nunca derruba").
    let buildingLeadOwnershipError: string | null = null;
    if (membership && resolvedBuildingId && assumeBuildingLeads) {
      buildingLeadOwnershipError = await assumeBuildingLeadOwnership(resolvedBuildingId, membership.organizationId, membership.id);
    }

    const newListing = await prisma.listing.create({
      data: {
        name: data.name,
        price: data.price,
        type: data.type,
        category: modality.category,
        location: data.location,
        bedrooms: data.bedrooms,
        bathrooms: data.bathrooms,
        parking: data.parking,
        description: data.description ?? null,
        billingCycle: modality.billingCycle,
        cep: data.cep ?? null,
        logradouro: data.logradouro ?? null,
        numero: data.numero ?? null,
        complemento: data.complemento ?? null,
        bairro: data.bairro ?? null,
        cidade: data.cidade ?? null,
        uf: data.uf ?? null,
        suites: data.suites ?? 0,
        privateArea: data.privateArea ?? null,
        totalArea: data.totalArea ?? null,
        amenities: data.amenities ?? null,
        checkInTime: data.checkInTime ?? null,
        checkOutTime: data.checkOutTime ?? null,
        customMaxGuests: data.customMaxGuests ?? null,
        minimumNights: data.minimumNights ?? null,
        cleaningFee: data.cleaningFee ?? null,
        houseRules: data.houseRules ?? null,
        safetyItems: data.safetyItems ?? null,
        cancellationPolicy: data.cancellationPolicy ?? null,
        condoFee: data.condoFee ?? null,
        iptuAnnual: data.iptuAnnual ?? null,
        acceptsFinancing: data.acceptsFinancing ?? false,
        acceptsExchange: data.acceptsExchange ?? false,
        iptuMonthly: data.iptuMonthly ?? null,
        availableFrom: data.availableFrom ? new Date(data.availableFrom) : null,
        minimumLeaseMonths: data.minimumLeaseMonths ?? null,
        guaranteeTypes: data.guaranteeTypes ?? null,
        isFurnished: data.isFurnished ?? false,
        allowPets: data.allowPets ?? null,
        acceptsNegotiation: data.acceptsNegotiation ?? false,
        minNegotiablePrice: data.minNegotiablePrice ?? null,
        features: normalizeFeatures(data.features),
        neighborhood: data.neighborhood?.trim() || null,
        operationType: modality.operationType,
        createdById: userId,
        ownerId: membership ? null : userId,
        organizationId: membership ? membership.organizationId : null,
        agentId: resolvedAgentId,
        buildingId: resolvedBuildingId,
        status: finalStatus,
        images: {
          create: imageUrls.map((url, order) => ({ url, order })),
        },
      },
      include: { images: { orderBy: { order: 'asc' } } },
    });

    return reply.status(201).send({ ...newListing, buildingLeadOwnershipError });
  } catch (error) {
    if (error instanceof InvalidImageError) {
      return reply.status(400).send({ error: error.message });
    }
    if (error instanceof Error && error.name === 'RequestFileTooLargeError') {
      return reply.status(413).send({ error: 'Cada foto pode ter no máximo 20 MB.' });
    }
    console.error(error);
    return reply.status(400).send({
      error: 'Dados inválidos ou erro no banco.',
      details: error instanceof z.ZodError ? validationIssues(error) : String(error),
    });
  }
}

// ─── MEUS IMÓVEIS (requer auth) ───────────────────────────────────────────────

/**
 * Quais anúncios são "meus" — usado por "Meus Imóveis" e pelas estatísticas do painel
 * (`getMyStats`), pra os dois nunca divergirem. Imóvel de organização (B2B) não tem ownerId
 * preenchido (fica null, ver createListing) — quem gerencia a organização (OWNER/ADMIN) precisa
 * ver todo o portfólio dela; MANAGER/BROKER só o que foi atribuído a si (MANAGER não cria/edita
 * imóvel, então essa lista tende a vir vazia pra ele — a visão dele é `getOrganizationListings`).
 * Pessoa física (sem membership) continua vendo pelo ownerId, como antes.
 */
export async function myListingsWhere(userId: string) {
  const membership = await getMembership(userId);
  if (!membership || membership.status !== 'ACTIVE') return { ownerId: userId };
  return membership.role === 'OWNER' || membership.role === 'ADMIN'
    ? { organizationId: membership.organizationId }
    : { organizationId: membership.organizationId, agentId: userId };
}

export async function getMyListings(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: userId } = request.user as { id: string };

  const listings = await prisma.listing.findMany({
    where: await myListingsWhere(userId),
    orderBy: { createdAt: 'desc' },
    include: {
      images: { orderBy: { order: 'asc' } },
      // "Contatos recebidos" (Fase 4, item 2) é o nº de conversas abertas pro anúncio — não precisa
      // de contador próprio, já é dado que existe.
      _count: { select: { conversations: true } },
    },
  });

  return reply.send(listings.map((listing) => ({ ...listing, states: listingStates(listing) })));
}

// ─── PERMISSÃO SOBRE UM IMÓVEL DE ORGANIZAÇÃO (B2B) ──────────────────────────

/**
 * `OWNER`/`ADMIN` gerenciam qualquer imóvel da própria organização; `BROKER` só o que está
 * atribuído a ele (`agentId`) — mesma regra pra editar e duplicar. `MANAGER` não cria/edita
 * imóvel (só visualiza, ver matriz de permissões em docs/crm-b2b-organizacoes-leads.md). Não
 * usada para deletar: deletar fica restrito a `OWNER`/`ADMIN` (ver `deleteListing`).
 */
export async function canManageOrgListing(
  userId: string,
  listing: { organizationId: string | null; agentId: string | null }
): Promise<boolean> {
  if (!listing.organizationId) return false;
  const membership = await getMembership(userId);
  if (!membership || membership.status !== 'ACTIVE' || membership.organizationId !== listing.organizationId) return false;
  if (membership.role === 'OWNER' || membership.role === 'ADMIN') return true;
  return membership.role === 'BROKER' && listing.agentId === userId;
}

// ─── EDITAR IMÓVEL (requer auth + ser dono, ou OWNER/ADMIN/BROKER responsável da organização) ─

export async function updateListing(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: userId } = request.user as { id: string };
  const { id } = request.params as { id: string };

  const listing = await prisma.listing.findUnique({ where: { id } });
  if (!listing) return reply.status(404).send({ error: 'Imóvel não encontrado.' });

  const isOwner = listing.ownerId === userId;
  if (!isOwner && !(await canManageOrgListing(userId, listing))) {
    return reply.status(403).send({ error: 'Sem permissão para editar este imóvel.' });
  }

  const schema = z.object({
    name: z.string().optional(),
    description: z.string().optional(),
    price: z.coerce.number().optional(),
    originalPrice: z.coerce.number().nullable().optional(),
    type: z.string().optional(),
    category: z.string().optional(),
    billingCycle: z.string().optional(),
    operationType: z.enum(['SALE', 'MONTHLY_RENT', 'DAILY_RENT']).optional(),
    location: z.string().optional(),
    cep: z.string().optional(),
    logradouro: z.string().optional(),
    numero: z.string().optional(),
    complemento: z.string().optional(),
    bairro: z.string().optional(),
    cidade: z.string().optional(),
    uf: z.string().optional(),
    bedrooms: z.coerce.number().optional(),
    suites: z.coerce.number().optional(),
    bathrooms: z.coerce.number().optional(),
    parking: z.coerce.number().optional(),
    privateArea: z.coerce.number().nullable().optional(),
    totalArea: z.coerce.number().nullable().optional(),
    amenities: z.string().optional(),
    checkInTime: z.string().optional(),
    checkOutTime: z.string().optional(),
    customMaxGuests: z.coerce.number().nullable().optional(),
    minimumNights: z.coerce.number().nullable().optional(),
    cleaningFee: z.coerce.number().nullable().optional(),
    houseRules: z.string().optional(),
    safetyItems: z.string().optional(),
    cancellationPolicy: z.string().optional(),
    condoFee: z.coerce.number().nullable().optional(),
    iptuAnnual: z.coerce.number().nullable().optional(),
    acceptsFinancing: z.boolean().optional(),
    acceptsExchange: z.boolean().optional(),
    iptuMonthly: z.coerce.number().nullable().optional(),
    availableFrom: z.string().nullable().optional(),
    minimumLeaseMonths: z.coerce.number().nullable().optional(),
    guaranteeTypes: z.string().optional(),
    isFurnished: z.boolean().optional(),
    allowPets: z.boolean().optional(),
    acceptsNegotiation: z.boolean().optional(),
    minNegotiablePrice: z.coerce.number().positive().nullable().optional(),
    features: z.string().nullable().optional(),
    neighborhood: z.string().max(MAX_NEIGHBORHOOD, 'O texto sobre a região pode ter até 1500 caracteres.').nullable().optional(),
    buildingId: z.string().nullable().optional(),
    assignedAgentId: z.string().optional(),
    assumeBuildingLeads: z.boolean().optional(),
    status: z.enum(['DRAFT', 'PENDING']).optional(),
  });

  const parsed = schema.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: validationIssues(parsed.error) });

  const { buildingId, assignedAgentId, assumeBuildingLeads, availableFrom, ...rest } = parsed.data;

  // Permissão antes de qualquer validação de conteúdo: quem não pode redistribuir o responsável
  // recebe 403, nunca um 400 de "anúncio incompleto" que esconde a recusa.
  if (listing.organizationId && assignedAgentId && assignedAgentId !== listing.agentId) {
    const actor = await getMembership(userId);
    if (!actor || actor.status !== 'ACTIVE' || !['OWNER', 'ADMIN'].includes(actor.role)) {
      return reply.status(403).send({ error: 'Somente proprietário ou administrador pode redistribuir o responsável pelo imóvel.' });
    }
  }

  const updateData: Record<string, any> = {};
  for (const [key, val] of Object.entries(rest)) {
    if (val !== undefined) updateData[key] = val;
  }
  if (availableFrom !== undefined) updateData.availableFrom = availableFrom ? new Date(availableFrom) : null;
  if ('features' in updateData) updateData.features = normalizeFeatures(updateData.features);
  if ('neighborhood' in updateData) updateData.neighborhood = updateData.neighborhood?.trim() || null;

  // Modalidade: `operationType` explícito prevalece; campos antigos sozinhos são traduzidos pela
  // mesma regra. Os três campos são gravados juntos e coerentes — categoria e ciclo nunca mudam
  // à parte da modalidade (validações de proposta e reserva dependem dela).
  if (updateData.operationType !== undefined || updateData.category !== undefined || updateData.billingCycle !== undefined) {
    Object.assign(updateData, resolveModality(updateData, listing));
  }

  const operation = updateData.operationType ?? listing.operationType;
  omitOtherModalities(updateData, operation);
  const effectiveStatus = updateData.status ?? listing.status;
  if (effectiveStatus === 'PENDING' || effectiveStatus === 'APPROVED') {
    const imageCount = await prisma.listingImage.count({ where: { listingId: id } });
    const issues = publicationIssues({ ...listing, ...updateData }, imageCount);
    if (issues.length) return reply.status(400).send({ error: issues.join(' ') });
  }

  // Mesma regra de moderação automática da criação: imóvel de pessoa física (sem organização)
  // que está sendo enviado pra análise (ex.: publicar um rascunho) já nasce aprovado.
  if (updateData.status === 'PENDING' && !listing.organizationId) {
    updateData.status = 'APPROVED';
    updateData.rejectReason = null;
  }

  // "Responsável por este imóvel" e empreendimento (seção 72/73) só valem pra organização, e só
  // se de fato pertencerem a ela — nunca aceitos silenciosamente de um imóvel de pessoa física.
  let buildingLeadOwnershipError: string | null = null;
  if (listing.organizationId) {
    if (assignedAgentId !== undefined) {
      const chosen = await getMembership(assignedAgentId);
      if (assignedAgentId && (!chosen || chosen.status !== 'ACTIVE' || chosen.organizationId !== listing.organizationId)) {
        return reply.status(400).send({ error: 'Escolha um membro ativo desta imobiliária.' });
      }
      updateData.agentId = chosen && chosen.status === 'ACTIVE' && chosen.organizationId === listing.organizationId ? assignedAgentId : listing.agentId;
    }
    if (buildingId !== undefined) {
      if (buildingId === null) {
        updateData.buildingId = null;
      } else {
        const building = await prisma.organizationBuilding.findUnique({ where: { id: buildingId } });
        updateData.buildingId = building && building.organizationId === listing.organizationId ? buildingId : listing.buildingId;
      }
    }
    if (assumeBuildingLeads) {
      const targetBuildingId = updateData.buildingId ?? listing.buildingId;
      const callerMembership = await activeMembershipOf(userId);
      if (targetBuildingId && callerMembership && callerMembership.organizationId === listing.organizationId) {
        buildingLeadOwnershipError = await assumeBuildingLeadOwnership(targetBuildingId, listing.organizationId, callerMembership.id);
      }
    }
  }

  const updated = await prisma.listing.update({ where: { id }, data: updateData });
  return reply.send({ ...updated, buildingLeadOwnershipError });
}

// ─── EDITAR FOTOS DE UM IMÓVEL (mesma permissão da edição) ───────────────────────────────────
//
// Multipart: campo `order` = JSON com a ordem final das fotos, onde cada item é
// `"existing:<idDaFoto>"` (foto que já está no anúncio) ou `"new:<n>"` (n-ésimo arquivo `images`
// deste envio, contando a partir de 0). Fotos que não aparecem em `order` saem do anúncio.
// Os arquivos removidos NÃO são apagados do disco: anúncios duplicados reaproveitam as mesmas URLs.

export async function updateListingImages(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: userId } = request.user as { id: string };
  const { id } = request.params as { id: string };

  const listing = await prisma.listing.findUnique({ where: { id }, include: { images: true } });
  if (!listing) return reply.status(404).send({ error: 'Imóvel não encontrado.' });
  const isOwner = listing.ownerId === userId;
  if (!isOwner && !(await canManageOrgListing(userId, listing))) {
    return reply.status(403).send({ error: 'Sem permissão para editar este imóvel.' });
  }

  const newUrls: string[] = [];
  let rawOrder: string | undefined;
  try {
    for await (const part of request.parts()) {
      if (part.type === 'file' && part.fieldname === 'images') {
        // Sempre drena o arquivo, mesmo acima do limite (o busboy exige consumir cada parte).
        const buffer = await part.toBuffer();
        if (newUrls.length >= MAX_LISTING_IMAGES) return reply.status(400).send({ error: 'Envie no máximo 10 fotos.' });
        const safeName = path.parse(part.filename).name.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 60);
        newUrls.push(await saveListingPhoto(buffer, `${Date.now()}-${newUrls.length}-${safeName || 'foto'}.webp`));
      } else if (part.type === 'field' && part.fieldname === 'order') {
        rawOrder = String(part.value);
      }
    }
  } catch (error) {
    if (error instanceof InvalidImageError) return reply.status(400).send({ error: error.message });
    if (error instanceof Error && error.name === 'RequestFileTooLargeError') {
      return reply.status(413).send({ error: 'Cada foto pode ter no máximo 20 MB.' });
    }
    throw error;
  }

  let order: unknown;
  try { order = JSON.parse(rawOrder ?? ''); } catch { order = null; }
  if (!Array.isArray(order) || order.some((item) => typeof item !== 'string')) {
    return reply.status(400).send({ error: 'Ordem das fotos inválida.' });
  }
  const tokens = order as string[];
  if (new Set(tokens).size !== tokens.length) return reply.status(400).send({ error: 'Ordem das fotos inválida.' });
  if (tokens.length > MAX_LISTING_IMAGES) return reply.status(400).send({ error: 'O anúncio pode ter no máximo 10 fotos.' });
  if (tokens.length === 0 && listing.status !== 'DRAFT') {
    return reply.status(400).send({ error: 'Mantenha ao menos uma foto no anúncio.' });
  }

  const existingIds = new Set(listing.images.map((image) => image.id));
  const plan: ({ kind: 'existing'; imageId: string } | { kind: 'new'; url: string })[] = [];
  for (const token of tokens) {
    const [kind, ref] = token.split(':');
    const newUrl = kind === 'new' && /^\d+$/.test(ref ?? '') ? newUrls[Number(ref)] : undefined;
    if (kind === 'existing' && ref && existingIds.has(ref)) plan.push({ kind, imageId: ref });
    else if (newUrl) plan.push({ kind: 'new', url: newUrl });
    else return reply.status(400).send({ error: 'Uma das fotos indicadas não pertence a este anúncio.' });
  }

  const kept = plan.flatMap((item) => (item.kind === 'existing' ? [item.imageId] : []));
  await prisma.$transaction([
    prisma.listingImage.deleteMany({ where: { listingId: id, id: { notIn: kept } } }),
    ...plan.map((item, index) =>
      item.kind === 'existing'
        ? prisma.listingImage.update({ where: { id: item.imageId }, data: { order: index } })
        : prisma.listingImage.create({ data: { listingId: id, url: item.url, order: index } })
    ),
  ]);

  const images = await prisma.listingImage.findMany({ where: { listingId: id }, orderBy: { order: 'asc' } });
  return reply.send({ images });
}

// ─── REATRIBUIR CORRETOR RESPONSÁVEL (requer auth + ser OWNER/ADMIN da organização dona do imóvel) ─

export async function reassignListingAgent(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: userId } = request.user as { id: string };
  const { id } = request.params as { id: string };

  const listing = await prisma.listing.findUnique({ where: { id } });
  if (!listing) return reply.status(404).send({ error: 'Imóvel não encontrado.' });
  if (!listing.organizationId) {
    return reply.status(400).send({ error: 'Este imóvel não pertence a uma organização.' });
  }

  const membership = await getMembership(userId);
  if (
    !membership || membership.status !== 'ACTIVE' ||
    membership.organizationId !== listing.organizationId ||
    (membership.role !== 'OWNER' && membership.role !== 'ADMIN')
  ) {
    return reply.status(403).send({ error: 'Apenas quem gerencia a organização pode reatribuir o corretor responsável.' });
  }

  const schema = z.object({ agentId: z.string() });
  const parsed = schema.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: validationIssues(parsed.error) });

  const newAgentMembership = await prisma.organizationMember.findFirst({
    where: { userId: parsed.data.agentId, organizationId: listing.organizationId, status: 'ACTIVE' },
  });
  if (!newAgentMembership) {
    return reply.status(400).send({ error: 'O corretor precisa ser membro da mesma organização.' });
  }

  const updated = await prisma.listing.update({
    where: { id },
    data: { agentId: parsed.data.agentId },
  });

  return reply.send(updated);
}

// ─── APROVAR/REJEITAR IMÓVEL DE ORGANIZAÇÃO (requer OWNER/ADMIN da própria organização) ──────

/**
 * Moderação de imóvel de organização não passa pelo admin da plataforma — quem aprova é o
 * próprio cargo mais alto da imobiliária (OWNER/ADMIN), igual à regra de "gerenciar organização"
 * já usada em `reassignListingAgent`. Imóvel de pessoa física nunca chega aqui: nasce aprovado
 * automaticamente (ver `createListing`/`updateListing`).
 */
async function requireOrgListingManager(
  userId: string,
  listing: { organizationId: string | null; status: string }
): Promise<{ error: string; code: number } | null> {
  if (!listing.organizationId) {
    return { error: 'Este imóvel não pertence a uma organização.', code: 400 };
  }
  const membership = await getMembership(userId);
  if (!membership || membership.status !== 'ACTIVE' || membership.organizationId !== listing.organizationId) {
    return { error: 'Sem permissão sobre este imóvel.', code: 403 };
  }
  if (membership.role !== 'OWNER' && membership.role !== 'ADMIN') {
    return { error: 'Apenas quem gerencia a organização pode moderar este imóvel.', code: 403 };
  }
  if (listing.status !== 'PENDING') {
    return { error: 'Este imóvel não está aguardando aprovação.', code: 400 };
  }
  return null;
}

export async function approveOrgListing(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: userId } = request.user as { id: string };
  const { id } = request.params as { id: string };

  const listing = await prisma.listing.findUnique({ where: { id } });
  if (!listing) return reply.status(404).send({ error: 'Imóvel não encontrado.' });

  const denied = await requireOrgListingManager(userId, listing);
  if (denied) return reply.status(denied.code).send({ error: denied.error });

  const issues = publicationIssues(listing, await prisma.listingImage.count({ where: { listingId: id } }));
  if (issues.length) return reply.status(400).send({ error: issues.join(' ') });

  const updated = await prisma.listing.update({
    where: { id },
    data: { status: 'APPROVED', rejectReason: null },
  });

  const actingMembership = await getMembership(userId);
  if (actingMembership) {
    await logOrgAudit({
      organizationId: actingMembership.organizationId,
      actorMemberId: actingMembership.id,
      action: 'LISTING_ORG_APPROVED',
      entityType: 'LISTING',
      entityId: id,
    });
  }

  if (updated.agentId) {
    await sendNotification({
      userId: updated.agentId,
      title: 'Anúncio Aprovado! 🎉',
      message: `Seu imóvel "${updated.name}" foi aprovado pela sua imobiliária e já está público no aplicativo.`,
      type: 'SYSTEM',
    });
  }

  return reply.send(updated);
}

// ─── DISPONIBILIZAR DE NOVO (imóvel alugado por mês voltou a ficar vago) ─────────────────────
// Só RENTED: o aluguel mensal acaba e o imóvel volta pro mercado. Venda (SOLD) é definitiva.

export async function relistListing(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: userId } = request.user as { id: string };
  const { id } = request.params as { id: string };

  const listing = await prisma.listing.findUnique({ where: { id } });
  if (!listing) return reply.status(404).send({ error: 'Imóvel não encontrado.' });

  const isOwner = listing.ownerId === userId;
  if (!isOwner && !(await canManageOrgListing(userId, listing))) {
    return reply.status(403).send({ error: 'Sem permissão para alterar este imóvel.' });
  }
  if (listing.status !== 'RENTED') {
    return reply.status(400).send({ error: 'Só um imóvel marcado como alugado pode ser disponibilizado de novo.' });
  }

  const issue = roomCountIssue(listing);
  if (issue) return reply.status(400).send({ error: issue });

  const updated = await prisma.listing.update({ where: { id }, data: { status: 'APPROVED' } });
  return reply.send(updated);
}

export async function rejectOrgListing(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: userId } = request.user as { id: string };
  const { id } = request.params as { id: string };

  const schema = z.object({ reason: z.string().min(5) });
  const parsed = schema.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: validationIssues(parsed.error) });

  const listing = await prisma.listing.findUnique({ where: { id } });
  if (!listing) return reply.status(404).send({ error: 'Imóvel não encontrado.' });

  const denied = await requireOrgListingManager(userId, listing);
  if (denied) return reply.status(denied.code).send({ error: denied.error });

  const updated = await prisma.listing.update({
    where: { id },
    data: { status: 'REJECTED', rejectReason: parsed.data.reason },
  });

  const actingMembership = await getMembership(userId);
  if (actingMembership) {
    await logOrgAudit({
      organizationId: actingMembership.organizationId,
      actorMemberId: actingMembership.id,
      action: 'LISTING_ORG_REJECTED',
      entityType: 'LISTING',
      entityId: id,
      reason: parsed.data.reason,
    });
  }

  if (updated.agentId) {
    await sendNotification({
      userId: updated.agentId,
      title: 'Anúncio Rejeitado ❌',
      message: `Seu imóvel "${updated.name}" foi rejeitado pela sua imobiliária. Motivo: ${parsed.data.reason}`,
      type: 'SYSTEM',
    });
  }

  return reply.send(updated);
}

// ─── DUPLICAR IMÓVEL (requer auth + ser dono, OWNER/AGENT da empresa, OU admin) ──────────────

export async function duplicateListing(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: userId, role } = request.user as { id: string; role: string };
  const { id } = request.params as { id: string };

  const listing = await prisma.listing.findUnique({
    where: { id },
    include: { images: { orderBy: { order: 'asc' } } },
  });
  if (!listing) return reply.status(404).send({ error: 'Imóvel não encontrado.' });

  const isOwner = listing.ownerId === userId;
  const isAdmin = role === 'ADMIN';
  if (!isOwner && !isAdmin && !(await canManageOrgListing(userId, listing))) {
    return reply.status(403).send({ error: 'Sem permissão para duplicar este imóvel.' });
  }

  // Imóvel de organização: a cópia continua da organização, com quem duplicou como novo
  // corretor responsável (mesma lógica de criação); pessoa física mantém o dono original.
  const duplicate = await prisma.listing.create({
    data: {
      name: `${listing.name} (cópia)`,
      isDemo: listing.isDemo,
      description: listing.description,
      features: listing.features,
      neighborhood: listing.neighborhood,
      price: listing.price,
      type: listing.type,
      ...legacyModalityFields(resolveModality({}, listing).operationType),
      location: listing.location,
      bedrooms: listing.bedrooms,
      suites: listing.suites,
      bathrooms: listing.bathrooms,
      parking: listing.parking,
      operationType: listing.operationType,
      createdById: userId,
      ownerId: listing.organizationId ? null : listing.ownerId,
      organizationId: listing.organizationId,
      agentId: listing.organizationId ? userId : null,
      status: 'DRAFT',
      images: {
        create: listing.images.map((img) => ({ url: img.url, order: img.order })),
      },
    },
    include: { images: { orderBy: { order: 'asc' } } },
  });

  return reply.status(201).send(duplicate);
}

// ─── IMPORTAR IMÓVEIS EM LOTE VIA CSV (requer auth + conta Imobiliária) ──────

/**
 * Cada linha vira um anúncio em rascunho (`DRAFT`) — não fica público até o dono revisar
 * e publicar manualmente, mesmo espírito do recurso de rascunho da criação individual.
 *
 * Imagem continua obrigatória (mesma regra da criação manual), mas aqui não há upload de
 * arquivo: a coluna `imagens` traz uma ou mais URLs (separadas por `|`) que já precisam
 * estar hospedadas em algum lugar — as URLs são gravadas como estão, sem novo processamento
 * (mesmo padrão que `duplicateListing` já usa para copiar `ListingImage.url`).
 */
const importRowSchema = z
  .object({
    nome: z.string({ error: 'Nome é obrigatório' }).trim().min(1, 'Nome é obrigatório'),
    descricao: z.string().trim().optional(),
    preco: z.coerce.number({ error: 'Preço inválido' }).positive('Preço deve ser maior que zero'),
    tipo: z.enum(['casa', 'apartamento'], { error: 'Tipo deve ser "casa" ou "apartamento"' }),
    categoria: z.enum(['aluguel', 'venda'], { error: 'Categoria deve ser "aluguel" ou "venda"' }),
    ciclo_cobranca: z
      .enum(['noite', 'mês'], { error: 'Ciclo de cobrança deve ser "noite" ou "mês"' })
      .optional(),
    localizacao: z.string({ error: 'Localização é obrigatória' }).trim().min(1, 'Localização é obrigatória'),
    quartos: z.coerce.number({ error: 'Quartos inválido' }).int().min(0).default(0),
    suites: z.coerce.number({ error: 'Suítes inválidas' }).int().min(0).default(0),
    banheiros: z.coerce.number({ error: 'Banheiros inválido' }).int().min(0).default(0),
    vagas: z.coerce.number({ error: 'Vagas inválido' }).int().min(0).default(0),
    imagens: z
      .string({ error: 'Informe ao menos uma URL de imagem (separe várias com "|")' })
      .trim()
      .min(1, 'Informe ao menos uma URL de imagem (separe várias com "|")'),
  })
  .refine((data) => data.categoria !== 'aluguel' || !!data.ciclo_cobranca, {
    message: 'Ciclo de cobrança é obrigatório para categoria "aluguel" (use "noite" ou "mês")',
    path: ['ciclo_cobranca'],
  });

export async function importListings(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: ownerId } = request.user as { id: string };
  const importMembership = await activeMembershipOf(ownerId);
  if (importMembership && !['OWNER', 'ADMIN', 'BROKER'].includes(importMembership.role)) {
    return reply.status(403).send({ error: 'Sem permissão para importar anúncios nesta imobiliária.' });
  }
  const owner = await prisma.user.findUnique({ where: { id: ownerId }, select: { accountType: true } });
  if (!owner || (owner.accountType !== 'AGENCY' && !importMembership)) {
    return reply.status(403).send({ error: 'Importação em lote é exclusiva para contas Imobiliária.' });
  }

  let csvBuffer: Buffer | null = null;
  for await (const part of request.parts()) {
    if (part.type === 'file' && part.fieldname === 'file') {
      csvBuffer = await part.toBuffer();
    }
  }

  if (!csvBuffer) {
    return reply.status(400).send({ error: 'Envie um arquivo CSV.' });
  }

  let text = csvBuffer.toString('utf-8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // remove BOM do Excel, se presente

  // Excel em pt-BR costuma exportar CSV com ";" (vírgula já é o separador decimal do locale) —
  // detecta pelo separador mais frequente na linha de cabeçalho.
  const headerLine = text.split(/\r?\n/, 1)[0] ?? '';
  const delimiter = (headerLine.match(/;/g)?.length ?? 0) > (headerLine.match(/,/g)?.length ?? 0) ? ';' : ',';

  let rows: Record<string, string>[];
  try {
    rows = parseCsv(text, {
      columns: (header: string[]) => header.map((h) => h.trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')),
      delimiter,
      skip_empty_lines: true,
      trim: true,
    });
  } catch {
    return reply.status(400).send({ error: 'Não foi possível ler o arquivo CSV. Verifique o formato.' });
  }

  if (rows.length === 0) {
    return reply.status(400).send({ error: 'O arquivo não tem linhas de dados.' });
  }
  if (rows.length > MAX_IMPORT_ROWS) {
    return reply.status(400).send({
      error: `Máximo de ${MAX_IMPORT_ROWS} anúncios por importação (o arquivo tem ${rows.length}).`,
    });
  }

  const toCreate: Array<{
    data: {
      name: string; description: string | null; price: number; type: string; category: string;
      billingCycle: string | null; location: string; bedrooms: number; suites: number; bathrooms: number; parking: number;
    };
    imageUrls: string[];
  }> = [];
  const rowErrors: Array<{ row: number; messages: string[] }> = [];

  rows.forEach((rawRow, index) => {
    const rowNumber = index + 2; // +1 pelo cabeçalho, +1 porque a linha 1 é a primeira linha de dados

    const normalized: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(rawRow)) {
      normalized[key] = value === '' ? undefined : value;
    }

    const parsed = importRowSchema.safeParse(normalized);
    if (!parsed.success) {
      rowErrors.push({ row: rowNumber, messages: parsed.error.issues.map((e) => e.message) });
      return;
    }

    const issue = roomCountIssue({ bedrooms: parsed.data.quartos, bathrooms: parsed.data.banheiros, suites: parsed.data.suites });
    if (issue) {
      rowErrors.push({ row: rowNumber, messages: [issue] });
      return;
    }
    const imageUrls = parsed.data.imagens.split('|').map((url) => url.trim()).filter(Boolean);
    if (imageUrls.length === 0) {
      rowErrors.push({ row: rowNumber, messages: ['Informe ao menos uma URL de imagem.'] });
      return;
    }
    if (imageUrls.length > MAX_LISTING_IMAGES) {
      rowErrors.push({ row: rowNumber, messages: [`Máximo de ${MAX_LISTING_IMAGES} imagens por anúncio.`] });
      return;
    }
    const invalidUrl = imageUrls.find((url) => !z.string().url().safeParse(url).success);
    if (invalidUrl) {
      rowErrors.push({ row: rowNumber, messages: [`URL de imagem inválida: ${invalidUrl}`] });
      return;
    }

    toCreate.push({
      data: {
        name: parsed.data.nome,
        description: parsed.data.descricao ?? null,
        price: parsed.data.preco,
        type: parsed.data.tipo,
        category: parsed.data.categoria,
        billingCycle: parsed.data.ciclo_cobranca ?? null,
        location: parsed.data.localizacao,
        bedrooms: parsed.data.quartos,
        suites: parsed.data.suites,
        bathrooms: parsed.data.banheiros,
        parking: parsed.data.vagas,
      },
      imageUrls,
    });
  });

  const created = toCreate.length
    ? await prisma.$transaction(
        toCreate.map(({ data, imageUrls }) =>
          prisma.listing.create({
            data: {
              ...data,
              // Planilha só tem categoria/ciclo: tradução controlada para a modalidade.
              ...resolveModality({ category: data.category, billingCycle: data.billingCycle }),
              createdById: ownerId,
              ownerId: importMembership ? null : ownerId,
              organizationId: importMembership?.organizationId ?? null,
              agentId: importMembership ? ownerId : null,
              status: 'DRAFT',
              images: { create: imageUrls.map((url, order) => ({ url, order })) },
            },
            include: { images: { orderBy: { order: 'asc' } } },
          })
        )
      )
    : [];

  return reply.status(200).send({
    createdCount: created.length,
    listings: created,
    errors: rowErrors,
  });
}

// ─── DELETAR IMÓVEL (requer auth + ser dono OU admin) ────────────────────────

export async function deleteListing(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: userId, role } = request.user as { id: string; role: string };
  const { id } = request.params as { id: string };

  const listing = await prisma.listing.findUnique({ where: { id } });
  if (!listing) return reply.status(404).send({ error: 'Imóvel não encontrado.' });

  const isOwner = listing.ownerId === userId;
  const isAdmin = role === 'ADMIN';

  // Remover não está entre as ações de BROKER/MANAGER (só criar/editar/duplicar o que lhe foi
  // atribuído) — só quem gerencia a organização (OWNER/ADMIN) pode remover um imóvel da equipe.
  let canManageOrgHere = false;
  if (!isOwner && !isAdmin && listing.organizationId) {
    const membership = await getMembership(userId);
    canManageOrgHere =
      membership?.status === 'ACTIVE' && membership.organizationId === listing.organizationId &&
      (membership.role === 'OWNER' || membership.role === 'ADMIN');
  }

  if (!isOwner && !isAdmin && !canManageOrgHere) {
    return reply.status(403).send({ error: 'Sem permissão para remover este imóvel.' });
  }

  // Arquivar (não apagar): ver lib/listing-archive.ts. Rascunho sem vínculos é excluído.
  const body = (request.body ?? {}) as { reason?: unknown };
  const result = await archiveOrDeleteListing({
    listingId: id, actorId: userId, reason: typeof body.reason === 'string' ? body.reason.slice(0, 500) : null,
  });
  if (!result.ok) return reply.status(result.status).send({ error: result.error });
  return reply.status(200).send({ deleted: result.deleted, archived: result.archived });
}
