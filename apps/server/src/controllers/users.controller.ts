import type { FastifyRequest, FastifyReply } from 'fastify';
import { prisma } from '../lib/prisma.js';
import { validationIssues } from '../lib/validation.js';
import { z } from 'zod';
import sharp from 'sharp';
import { ownsStoredCover, saveUpload } from '../lib/storage.js';
import { effectiveBookingPrice, bookingPhase } from '../lib/bookings.js';
import { occupancyOf } from '../lib/occupancy.js';
import { myListingsWhere } from './listings.controller.js';
import { catalogListing } from '../lib/catalog-listing.js';
import { getMembership } from '../lib/organizations.js';

/**
 * "Propostas e acordos" do cliente (venda e locação mensal). Aceitar um valor NÃO é compra
 * confirmada: cada item traz o estágio — valor acordado, fechamento registrado, negócio desfeito
 * ou legado a revisar (acordo anterior à separação aceite × fechamento, sem data de acordo).
 */
export async function getMyPurchases(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { id: userId } = request.user as { id: string };
  try {
    const deals = await prisma.negotiation.findMany({
      where: {
        customerId: userId,
        operationType: { in: ['SALE', 'MONTHLY_RENT'] },
        status: { in: ['AGREED', 'DEAL_CLOSED', 'CLOSED'] },
        offers: { some: { buyerId: userId, status: 'ACCEPTED' } },
      },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true, conversationId: true, updatedAt: true, operationType: true, status: true, agreedAt: true, dealClosedAt: true,
        offers: {
          where: { buyerId: userId, status: 'ACCEPTED' },
          orderBy: { createdAt: 'desc' }, take: 1,
          select: { value: true, paymentMethod: true },
        },
        events: { where: { type: 'UNDONE' }, orderBy: { createdAt: 'desc' }, take: 1, select: { reason: true, createdAt: true } },
        listing: { select: {
          id: true, name: true, location: true, type: true,
          bedrooms: true, bathrooms: true, parking: true,
          images: { orderBy: { order: 'asc' }, take: 1, select: { url: true } },
        } },
      },
    });
    return reply.send(deals.flatMap(({ offers, listing, updatedAt, events, status, agreedAt, dealClosedAt, ...deal }) => {
      const accepted = offers[0];
      if (!accepted) return [];
      const undone = events[0];
      if (status === 'CLOSED' && !undone) return [];
      const stage = status === 'DEAL_CLOSED' ? 'DEAL_CLOSED' : status === 'CLOSED' ? 'UNDONE' : agreedAt ? 'AGREED' : 'LEGACY';
      const { images, ...property } = listing;
      return [{
        ...deal,
        stage,
        // Compatibilidade: data do acordo (legado: última atualização da negociação).
        confirmedAt: (agreedAt ?? updatedAt).toISOString(),
        agreedAt: (agreedAt ?? updatedAt).toISOString(),
        dealClosedAt: dealClosedAt?.toISOString() ?? null,
        undoneAt: undone?.createdAt.toISOString() ?? null,
        undoneReason: undone?.reason ?? null,
        ...accepted,
        listing: { ...property, image: images[0]?.url ?? null },
      }];
    }));
  } catch (error) {
    request.log.error(error, 'Erro ao buscar propostas e acordos');
    return reply.status(500).send({ error: 'Não foi possível carregar suas propostas e acordos.' });
  }
}

export async function getUserProfile(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id } = request.params as { id: string };

  try {
    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        avatar: true,
        phone: true,
        createdAt: true,
        accountType: true,
        companyName: true,
        creci: true,
        verified: true,
        logoUrl: true, coverUrl: true, publicDescription: true, publicLocation: true,
        publicPhone: true, publicEmail: true,
        status: true,
      },
    });

    // Conta suspensa ou banida não tem vitrine pública.
    if (!user || user.status !== 'ACTIVE') {
      return reply.status(404).send({ error: 'Usuário não encontrado.' });
    }

    // Vitrine pública (B2B): quando o usuário do perfil pertence a uma organização, o portfólio
    // exibido é o da organização inteira (`organizationId`), não só o que esse membro criou —
    // evita mostrar 0 imóveis pra quem criou uma empresa (imóvel de empresa tem ownerId null).
    const membership = await prisma.organizationMember.findFirst({
      where: { userId: id, status: 'ACTIVE' },
      include: { organization: { select: {
        id: true, name: true, logo: true, verified: true, coverUrl: true,
        description: true, publicLocation: true, phone: true, email: true, createdAt: true, businessHours: true, whatsapp: true,
        members: { where: { status: 'ACTIVE' }, select: {
          role: true, user: { select: { id: true, name: true, avatar: true } },
        }, orderBy: { createdAt: 'asc' } },
      } } },
    });
    const listingsWhere = membership ? { organizationId: membership.organizationId } : { ownerId: id };

    const listings = await prisma.listing.findMany({
      where: {
        ...listingsWhere,
        status: 'APPROVED', isDemo: false,
      },
      orderBy: { createdAt: 'desc' },
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            avatar: true,
            accountType: true,
            companyName: true,
            creci: true,
            verified: true,
          },
        },
        organization: { select: { id: true, name: true, logo: true, verified: true } },
        agent: { select: { id: true, name: true, avatar: true } },
        images: { orderBy: { order: 'asc' } },
      },
    });

    const reviews = await prisma.review.findMany({
      where: { listing: { ...listingsWhere, status: 'APPROVED', isDemo: false } },
      // Campos públicos só: sem id de quem avaliou nem da reserva.
      select: {
        id: true, rating: true, comment: true, createdAt: true, listingId: true,
        user: { select: { name: true, avatar: true } },
        listing: { select: { name: true, id: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 15,
    });

    // Telefone pessoal só de quem anuncia por conta própria e tem anúncio no ar (o mesmo número já
    // aparece no anúncio para o WhatsApp). Cliente, imobiliária e integrante de equipe: nunca.
    const showPhone = user.accountType !== 'AGENCY' && !membership && listings.length > 0;
    const { status: _status, ...publicUser } = user;
    return reply.send({ user: { ...publicUser, phone: showPhone ? user.phone : null }, organization: membership?.organization ?? null, listings: listings.map(catalogListing), reviews });
  } catch (error) {
    console.error('Erro ao buscar perfil:', error);
    return reply.status(500).send({ error: 'Erro ao buscar perfil de usuário.' });
  }
}

function getMonthsInRange(startDate: Date, endDate: Date): string[] {
  const months: string[] = [];
  const curr = new Date(startDate.getFullYear(), startDate.getMonth(), 1);
  const last = new Date(endDate.getFullYear(), endDate.getMonth(), 1);

  while (curr <= last) {
    const year = curr.getFullYear();
    const month = String(curr.getMonth() + 1).padStart(2, '0');
    months.push(`${year}-${month}`);
    curr.setMonth(curr.getMonth() + 1);
  }
  return months;
}

export async function getMyStats(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: userId } = request.user as { id: string };

  const now = new Date();
  const sixMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 5, 1);
  const sixMonthsAgoYear = sixMonthsAgo.getFullYear();
  const sixMonthsAgoMonth = String(sixMonthsAgo.getMonth() + 1).padStart(2, '0');
  const sixMonthsAgoStr = `${sixMonthsAgoYear}-${sixMonthsAgoMonth}`;
  const currentYearMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

  // Mesmo escopo de "Meus Imóveis" — antes era só `ownerId`, que é sempre null em imóvel de
  // organização, então o painel de uma imobiliária ficava inteiro zerado.
  const listings = await prisma.listing.findMany({
    where: await myListingsWhere(userId),
    select: { id: true, name: true, status: true, price: true, operationType: true, createdAt: true }
  });

  const listingIds = listings.map(l => l.id);

  if (listingIds.length === 0) {
    return reply.send({
      statusCounts: { pending: 0, approved: 0, rejected: 0 },
      bookingsByMonth: {},
      revenueByMonth: {},
      propertyRatings: [],
      rentalRevenue: 0,
      salesRevenue: 0,
      occupancy: null
    });
  }

  const [recentBookings, reviews, recentOffers] = await Promise.all([
    prisma.booking.findMany({
      where: {
        listingId: { in: listingIds },
        status: { notIn: ['CANCELLED', 'REJECTED'] },
        OR: [
          { createdAt: { gte: sixMonthsAgo } },
          { endDate: { gte: sixMonthsAgo } }
        ]
      },
      include: { listing: { select: { price: true } } }
    }),
    prisma.review.findMany({
      where: { listingId: { in: listingIds } }
    }),
    // Só propostas de VENDA contam como faturamento de venda: desde a negociação no chat, também
    // existem propostas aceitas de diária (o valor já está na reserva, via discountedPrice) e de
    // aluguel mensal (valor acordado, não receita realizada).
    prisma.offer.findMany({
      where: {
        listingId: { in: listingIds },
        createdAt: { gte: sixMonthsAgo },
        status: 'ACCEPTED',
        negotiation: { operationType: 'SALE' }
      }
    })
  ]);

  const statusCounts = { pending: 0, approved: 0, rejected: 0 };
  listings.forEach(l => {
    if (l.status === 'PENDING') statusCounts.pending++;
    if (l.status === 'APPROVED' || l.status === 'SOLD' || l.status === 'RENTED') statusCounts.approved++;
    if (l.status === 'REJECTED') statusCounts.rejected++;
  });

  const revenueByMonth: Record<string, number> = {};
  const bookingsByMonth: Record<string, number> = {};
  let rentalRevenue = 0;
  let salesRevenue = 0;

  // Preenche por padrão os últimos 6 meses com valor 0
  const tempDate = new Date(sixMonthsAgo);
  while (true) {
    const y = tempDate.getFullYear();
    const m = String(tempDate.getMonth() + 1).padStart(2, '0');
    const ymKey = `${y}-${m}`;
    revenueByMonth[ymKey] = 0;
    bookingsByMonth[ymKey] = 0;
    if (ymKey === currentYearMonth) break;
    tempDate.setMonth(tempDate.getMonth() + 1);
  }

  recentBookings.forEach(b => {
    const months = (b.startDate && b.endDate && new Date(b.startDate) <= new Date(b.endDate))
      ? getMonthsInRange(new Date(b.startDate), new Date(b.endDate))
      : [new Date(b.createdAt).toISOString().slice(0, 7)];

    const price = effectiveBookingPrice(b, b.listing.price);
    months.forEach(m => {
      if (m >= sixMonthsAgoStr && m <= currentYearMonth) {
        revenueByMonth[m] = (revenueByMonth[m] || 0) + price;
        bookingsByMonth[m] = (bookingsByMonth[m] || 0) + 1;
        rentalRevenue += price;
      }
    });
  });

  recentOffers.forEach(o => {
    const month = new Date(o.createdAt).toISOString().slice(0, 7);
    if (month >= sixMonthsAgoStr && month <= currentYearMonth) {
      revenueByMonth[month] = (revenueByMonth[month] || 0) + o.value;
      bookingsByMonth[month] = (bookingsByMonth[month] || 0) + 1;
      salesRevenue += o.value;
    }
  });

  const ratingsByProperty: Record<string, { total: number, count: number, name: string }> = {};
  reviews.forEach(r => {
    if (!ratingsByProperty[r.listingId]) {
      const listingName = listings.find(l => l.id === r.listingId)?.name || 'Desconhecido';
      ratingsByProperty[r.listingId] = { total: 0, count: 0, name: listingName };
    }
    const propRating = ratingsByProperty[r.listingId];
    if (propRating) {
      propRating.total += r.rating;
      propRating.count += 1;
    }
  });

  const propertyRatings = Object.values(ratingsByProperty).map(p => ({
    name: p.name,
    average: p.total / p.count
  }));

  return reply.send({
    statusCounts,
    bookingsByMonth,
    revenueByMonth,
    propertyRatings,
    rentalRevenue,
    salesRevenue,
    // Só imóveis de temporada no ar e reservas confirmadas; `null` quando não há o que medir.
    occupancy: occupancyOf(
      listings.filter(l => l.operationType === 'DAILY_RENT' && l.status === 'APPROVED'),
      recentBookings.filter(b => b.status === 'CONFIRMED'),
      now
    )
  });
}

export async function getMyBookings(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: userId } = request.user as { id: string };

  try {
    const bookings = await prisma.booking.findMany({
      where: { userId },
      include: {
        listing: {
          select: {
            id: true,
            name: true,
            location: true,
            price: true,
            images: { take: 1, orderBy: { order: 'asc' }, select: { url: true } },
          }
        },
        review: { select: { id: true, rating: true } },
        changes: { where: { status: 'PENDING' }, take: 1 },
      },
      orderBy: { startDate: 'desc' }
    });

    const withCoverImage = bookings.map(({ review, changes, ...booking }) => ({
      ...booking,
      pendingChange: changes[0] ?? null,
      // FINISHED/EXPIRED dependem da data — calculados aqui pra todas as telas usarem a mesma regra.
      phase: bookingPhase(booking),
      review,
      price: effectiveBookingPrice(booking, booking.listing.price),
      listing: {
        id: booking.listing.id,
        name: booking.listing.name,
        location: booking.listing.location,
        price: booking.listing.price,
        image: booking.listing.images[0]?.url ?? null,
      },
    }));

    return reply.send(withCoverImage);
  } catch (error) {
    console.error('Erro ao buscar viagens:', error);
    return reply.status(500).send({ error: 'Erro ao buscar histórico de viagens.' });
  }
}

export async function updatePushToken(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: userId } = request.user as { id: string };

  const schema = z.object({
    platform: z.enum(['IOS', 'ANDROID', 'WEB']),
    // Token do Expo Push (IOS/ANDROID) ou a `PushSubscription` do navegador já serializada em
    // JSON (WEB) — um device por usuário por plataforma, o mais recente substitui o anterior.
    token: z.string().min(1),
  });

  try {
    const { platform, token } = schema.parse(request.body);

    await prisma.userDevice.upsert({
      where: { userId_platform: { userId, platform } },
      update: { token },
      create: { userId, platform, token },
    });

    return reply.send({ success: true });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return reply.status(400).send({ error: validationIssues(error) });
    }
    console.error('Erro ao atualizar device de notificação:', error);
    return reply.status(500).send({ error: 'Erro ao atualizar token de notificação.' });
  }
}

export async function getReceivedBookings(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id: userId } = request.user as { id: string };
  const { page = '1', search = '' } = request.query as { page?: string, search?: string };
  const limit = 5;
  const skip = (parseInt(page) - 1) * limit;

  try {
    const listings = await prisma.listing.findMany({
      where: { ownerId: userId },
      select: { id: true }
    });
    const listingIds = listings.map(l => l.id);

    const whereClause: any = {
      listingId: { in: listingIds }
    };

    if (search.trim()) {
      whereClause.OR = [
        { user: { name: { contains: search } } },
        { listing: { name: { contains: search } } }
      ];
    }

    const [total, bookings] = await Promise.all([
      prisma.booking.count({ where: whereClause }),
      prisma.booking.findMany({
        where: whereClause,
        skip,
        take: limit,
        include: {
          listing: {
            select: {
              id: true,
              name: true,
              price: true,
              images: { take: 1, orderBy: { order: 'asc' }, select: { url: true } },
            },
          },
          user: {
            select: { name: true, avatar: true }
          },
          changes: { where: { status: 'PENDING' }, take: 1 },
        },
        orderBy: { startDate: 'desc' }
      })
    ]);

    const bookingsWithCoverImage = bookings.map(({ changes, ...booking }) => ({
      ...booking,
      pendingChange: changes[0] ?? null,
      phase: bookingPhase(booking),
      // Preço travado da reserva (não o efetivo com desconto) — o dono precisa ver o valor base
      // pra gerenciar o desconto pontual a partir dele, não já com o desconto aplicado.
      price: booking.price ?? booking.listing.price,
      listing: {
        id: booking.listing.id,
        name: booking.listing.name,
        price: booking.listing.price,
        image: booking.listing.images[0]?.url ?? null,
      },
    }));

    return reply.send({
      bookings: bookingsWithCoverImage,
      total,
      page: parseInt(page),
      totalPages: Math.ceil(total / limit)
    });
  } catch (error) {
    console.error('Erro ao buscar reservas recebidas:', error);
    return reply.status(500).send({ error: 'Erro ao buscar reservas recebidas.' });
  }
}

// Company settings are independent from personal profile settings. The target is derived
// from the authenticated membership, never from an organization id supplied by a client.
export async function updateShowcase(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { id } = request.user as { id: string };
  const image = z.string().trim().max(2048).url().refine(value => /^https?:\/\//i.test(value), 'Use uma URL HTTP ou HTTPS').nullable();
  const schema = z.object({
    name: z.string().trim().min(2).max(120),
    logo: image, coverUrl: image,
    legalName: z.string().trim().max(200).nullable().optional(),
    address: z.string().trim().max(500).nullable().optional(),
    businessHours: z.string().trim().max(500).nullable().optional(),
    whatsapp: z.string().trim().max(30).regex(/^[+\d\s().-]*$/).refine(value => /^\d{10,15}$/.test(value.replace(/\D/g, ''))).nullable().optional(),
    description: z.string().trim().max(3000).nullable(),
    publicLocation: z.string().trim().max(200).nullable(),
    phone: z.string().trim().max(30).regex(/^[+\d\s().-]*$/)
      .refine(value => /^\d{10,15}$/.test(value.replace(/\D/g, '')), 'Informe um telefone com DDD').nullable(),
    email: z.string().trim().email().max(254).nullable(),
  }).strict();
  const parsed = schema.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: 'Confira os campos da vitrine.' });
  const target = await resolveShowcaseTarget(id);
  if ('error' in target) return reply.status(403).send({ error: target.error });
  const { name, logo, coverUrl, description, publicLocation, phone, email, ...companyDetails } = parsed.data;
  if (target.organizationId) {
    if (coverUrl) {
      const current = await prisma.organization.findUniqueOrThrow({ where: { id: target.organizationId }, select: { coverUrl: true } });
      if (coverUrl !== current.coverUrl && !(await ownsStoredCover(coverUrl, target.organizationId))) {
        return reply.status(400).send({ error: 'Use uma capa enviada pela própria imobiliária.' });
      }
    }
    await prisma.organization.update({ where: { id: target.organizationId }, data: {
      name, logo, coverUrl, description, publicLocation, phone, email,
      ...(companyDetails.legalName !== undefined ? { legalName: companyDetails.legalName } : {}),
      ...(companyDetails.address !== undefined ? { address: companyDetails.address } : {}),
      ...(companyDetails.businessHours !== undefined ? { businessHours: companyDetails.businessHours } : {}),
      ...(companyDetails.whatsapp !== undefined ? { whatsapp: companyDetails.whatsapp } : {}),
    } });
  } else {
    await prisma.user.update({ where: { id }, data: {
      companyName: name, logoUrl: logo, coverUrl, publicDescription: description,
      publicLocation, publicPhone: phone, publicEmail: email,
    } });
  }
  return reply.send({ success: true });
}

/**
 * Quem pode editar a vitrine: OWNER/ADMIN ativo da organização (edita a organização) ou conta AGENCY
 * sem organização (edita o próprio usuário). Membro de organização com outro papel, ou inativo, não.
 */
async function resolveShowcaseTarget(userId: string): Promise<{ organizationId: string | null } | { error: string }> {
  const membership = await getMembership(userId);
  if (membership) {
    if (membership.status !== 'ACTIVE' || !['OWNER', 'ADMIN'].includes(membership.role)) {
      return { error: 'Sem permissão para editar a imobiliária.' };
    }
    return { organizationId: membership.organizationId };
  }
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { accountType: true } });
  if (user?.accountType !== 'AGENCY') return { error: 'Esta conta não é uma imobiliária.' };
  return { organizationId: null };
}

// Logo: quadrado (exibido em ~104px, 400px cobre telas de alta densidade). Capa: faixa larga, mantém a
// proporção e limita a largura. Ambos em WebP.
const SHOWCASE_IMAGE = {
  logo: (input: Buffer) => sharp(input).rotate().resize({ width: 400, height: 400, fit: 'cover' }).webp({ quality: 85 }).toBuffer(),
  cover: (input: Buffer) => sharp(input).rotate().resize({ width: 1600, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer(),
};

/**
 * POST /users/me/showcase/image?kind=logo|cover — envia o arquivo e devolve a URL. Não grava na
 * vitrine: o formulário mostra a prévia e a URL só é publicada quando a pessoa clica em Salvar.
 */
export async function uploadShowcaseImage(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { id } = request.user as { id: string };
  const { kind } = request.query as { kind?: string };
  if (kind !== 'logo' && kind !== 'cover') return reply.status(400).send({ error: 'Tipo de imagem inválido.' });

  const target = await resolveShowcaseTarget(id);
  if ('error' in target) return reply.status(403).send({ error: target.error });

  const file = await request.file();
  if (!file) return reply.status(400).send({ error: 'Nenhuma imagem enviada.' });
  if (!file.mimetype.startsWith('image/')) return reply.status(400).send({ error: 'Envie um arquivo de imagem.' });

  try {
    const processed = await SHOWCASE_IMAGE[kind](await file.toBuffer());
    const owner = target.organizationId ?? id;
    const url = await saveUpload(processed, `showcase-${kind}-${owner}-${Date.now()}.webp`, 'image/webp');
    return reply.send({ url });
  } catch {
    return reply.status(400).send({ error: 'Não foi possível processar a imagem. Tente outra foto.' });
  }
}
