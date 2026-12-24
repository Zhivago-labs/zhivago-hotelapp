import type { FastifyReply, FastifyRequest } from 'fastify';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ownsStoredCover } from '../lib/storage.js';
import { CATALOG_CARD_SELECT, PUBLIC_CATALOG, catalogCard } from '../lib/catalog-search.js';
import {
  ROLE_LABELS,
  SHOWCASE_EVENTS,
  SHOWCASE_TEMPLATES,
  STAT_PERIODS,
  defaultShowcaseConfig,
  normalizeSlug,
  readShowcaseConfig,
  resolveTheme,
  showcaseConfigSchema,
  slugIssue,
  themeIssue,
  upgradeConfig,
  configImages,
  configListingIds,
  SECTION_TYPES,
  whatsappDigits,
  type SectionType,
  type ShowcaseConfig,
} from '../lib/showcase.js';
import { CAMPAIGN_CODE, MAX_CAMPAIGNS, MAX_COLLECTION, foldPlace, type BlockType } from '../lib/showcase-blocks.js';
import { isPhoneWithAreaCode } from '../lib/interest-forms.js';
import { LEAD_MANAGE_ROLES } from '../lib/leads.js';
import { sendNotification } from '../services/notification.service.js';

type OrgMembership = { id: string; organizationId: string; role: string; userId: string };
const membershipOf = (request: FastifyRequest) => (request as FastifyRequest & { orgMembership: OrgMembership }).orgMembership;

const ORG_PUBLIC_SELECT = {
  id: true, name: true, logo: true, verified: true, coverUrl: true, description: true, publicLocation: true,
  phone: true, email: true, whatsapp: true, businessHours: true, createdAt: true,
} satisfies Prisma.OrganizationSelect;
type OrgPublic = Prisma.OrganizationGetPayload<{ select: typeof ORG_PUBLIC_SELECT }>;

/** Versões publicadas guardadas por empresa. */
const MAX_VERSIONS = 20;
const MODALITY_KEYS = { SALE: 'venda', MONTHLY_RENT: 'aluguel', DAILY_RENT: 'temporada' } as const;

/** Membros ativos com o que pode ir a público: nome, foto e função (nunca e-mail ou login). */
async function activeMembers(organizationId: string) {
  return prisma.organizationMember.findMany({
    where: { organizationId, status: 'ACTIVE', user: { status: 'ACTIVE' } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, role: true, userId: true, user: { select: { name: true, avatar: true } } },
  });
}

const isCore = (type: string): type is SectionType => (SECTION_TYPES as readonly string[]).includes(type);
const BLOCK_LABELS: Record<SectionType | BlockType, string> = {
  hero: 'Apresentação', featured: 'Destaques', catalog: 'Catálogo', about: 'Sobre', team: 'Equipe', contact: 'Contato',
  banner: 'Banner', collection: 'Coleção de imóveis', gallery: 'Galeria', differentials: 'Diferenciais', testimonials: 'Depoimentos',
  faq: 'Perguntas frequentes', map: 'Mapa', social: 'Redes sociais', form: 'Encontre meu imóvel',
};
/** O mesmo texto que o visitante lê é guardado junto do contato. */
const consentText = (name: string) => `Autorizo ${name} a entrar em contato comigo sobre imóveis com os dados que informei.`;

type PlaceRow = { bairro: string | null; cidade: string | null };
/** Cidades e bairros que existem nos anúncios públicos da empresa. */
function publicPlaces(organizationId: string): Promise<PlaceRow[]> {
  return prisma.listing.findMany({ where: { AND: [PUBLIC_CATALOG, { organizationId }] }, distinct: ['cidade', 'bairro'], select: { cidade: true, bairro: true } });
}

/** Imóveis de uma coleção: sempre públicos e da própria empresa, mesmo que a configuração peça outros. */
async function collectionListings(organizationId: string, data: Extract<ShowcaseConfig['sections'][number], { type: 'collection' }>['data'], places: PlaceRow[]) {
  const own = { AND: [PUBLIC_CATALOG, { organizationId }] } satisfies Prisma.ListingWhereInput;
  if (data.source === 'manual') {
    if (!data.listingIds.length) return [];
    const rows = await prisma.listing.findMany({ where: { ...own, id: { in: data.listingIds } }, select: CATALOG_CARD_SELECT });
    const byId = new Map(rows.map((row) => [row.id, row]));
    return data.listingIds.flatMap((listingId) => { const row = byId.get(listingId); return row ? [catalogCard(row)] : []; });
  }
  const where: Prisma.ListingWhereInput = { ...own };
  if (data.modality) where.operationType = { venda: 'SALE', aluguel: 'MONTHLY_RENT', temporada: 'DAILY_RENT' }[data.modality];
  if (data.propertyType) where.type = data.propertyType;
  // As grafias cadastradas variam (“Centro”, “centro ”): compara sem acento e busca todas elas.
  if (data.city) where.cidade = { in: places.flatMap((p) => (p.cidade && foldPlace(p.cidade) === foldPlace(data.city) ? [p.cidade] : [])) };
  if (data.district) where.bairro = { in: places.flatMap((p) => (p.bairro && foldPlace(p.bairro) === foldPlace(data.district) ? [p.bairro] : [])) };
  const rows = await prisma.listing.findMany({ where, select: CATALOG_CARD_SELECT, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: MAX_COLLECTION });
  return rows.map((row) => catalogCard(row));
}

/**
 * Página pública montada a partir da configuração (publicada, rascunho na prévia ou padrão) e dos
 * dados AO VIVO: destaques revalidados (só imóvel publicado, disponível e da própria empresa),
 * equipe só com membros ativos e selecionados, contatos atuais. Blocos vazios ficam de fora — com
 * as âncoras — e o visitante nunca vê aviso de cadastro incompleto (isso vai em `warnings`, só para
 * o painel).
 */
export async function buildShowcaseView(org: OrgPublic, config: ShowcaseConfig, opts: { isDefault: boolean; slug: string | null; published: boolean }) {
  const [members, inventoryGroups, featuredRows, reviews] = await Promise.all([
    activeMembers(org.id),
    prisma.listing.groupBy({ by: ['operationType'], where: { AND: [PUBLIC_CATALOG, { organizationId: org.id }] }, _count: { _all: true } }),
    config.featuredListingIds.length
      ? prisma.listing.findMany({ where: { AND: [PUBLIC_CATALOG, { organizationId: org.id, id: { in: config.featuredListingIds } }] }, select: CATALOG_CARD_SELECT })
      : Promise.resolve([]),
    prisma.review.findMany({
      where: { listing: { organizationId: org.id, status: 'APPROVED', isDemo: false } },
      select: { id: true, rating: true, comment: true, createdAt: true, user: { select: { name: true } }, listing: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 6,
    }),
  ]);

  const modalities = { venda: 0, aluguel: 0, temporada: 0 };
  for (const group of inventoryGroups) {
    const key = MODALITY_KEYS[group.operationType as keyof typeof MODALITY_KEYS];
    if (key) modalities[key] += group._count._all;
  }
  const total = modalities.venda + modalities.aluguel + modalities.temporada;

  const byId = new Map(featuredRows.map((row) => [row.id, row]));
  const featured = config.featuredListingIds.map((id) => byId.get(id)).filter((row) => !!row).map((row) => catalogCard(row!));
  const unavailableFeatured = config.featuredListingIds.filter((id) => !byId.has(id));

  const memberById = new Map(members.map((m) => [m.id, m]));
  // Página padrão (nunca configurada): mostra a equipe ativa como sempre mostrou.
  const teamIds = opts.isDefault ? members.map((m) => m.id) : config.teamMemberIds;
  const team = teamIds.map((id) => memberById.get(id)).filter((m) => !!m).map((m) => ({
    name: m!.user.name,
    avatar: m!.user.avatar,
    role: ROLE_LABELS[m!.role] ?? null,
  }));
  const departedTeam = opts.isDefault ? [] : config.teamMemberIds.filter((id) => !memberById.has(id));

  const whatsapp = whatsappDigits(org.whatsapp);
  const contact = { whatsapp, phone: org.phone || null, email: org.email || null, businessHours: org.businessHours || null, location: org.publicLocation || null };
  const hasChannel = !!(whatsapp || contact.phone || contact.email);
  const owner = members.find((m) => m.role === 'OWNER');

  const publicReviews = reviews.map((r) => ({ id: r.id, rating: r.rating, comment: r.comment, createdAt: r.createdAt.toISOString(), author: r.user.name, listing: r.listing }));
  const nonEmpty: Record<SectionType, boolean> = {
    hero: true,
    featured: featured.length > 0,
    catalog: total > 0,
    about: !!(org.description?.trim() || config.areas.length || reviews.length),
    team: team.length > 0,
    contact: hasChannel || !!contact.businessHours,
  };
  const visible = config.sections.filter((s) => s.visible);
  const sections = visible.flatMap((s) => (isCore(s.type) && nonEmpty[s.type] ? [s.type] : []));
  const hasForm = visible.some((s) => s.type === 'form');
  const places = visible.some((s) => s.type === 'collection' && s.data.source === 'filter') ? await publicPlaces(org.id) : [];
  const targets = { catalog: sections.includes('catalog'), whatsapp: !!whatsapp, contact: sections.includes('contact'), form: hasForm };

  // Blocos prontos para exibir, na ordem. Bloco sem conteúdo fica de fora.
  const blocks = (await Promise.all(visible.map(async (section) => {
    const base = { id: section.id };
    if (isCore(section.type)) return nonEmpty[section.type] ? { ...base, type: section.type } : null;
    switch (section.type) {
      case 'banner': {
        const { ctaTarget, ctaUrl, ctaLabel, ...data } = section.data;
        const works = ctaTarget === 'url' ? !!ctaUrl : ctaTarget !== 'none' && targets[ctaTarget];
        const cta = works && ctaLabel ? { label: ctaLabel, target: ctaTarget as Exclude<typeof ctaTarget, 'none'>, url: ctaTarget === 'url' ? ctaUrl : null } : null;
        return data.title || data.text || data.imageUrl ? { ...base, type: section.type, ...data, cta } : null;
      }
      case 'collection': {
        const listings = await collectionListings(org.id, section.data, places);
        return listings.length ? { ...base, type: section.type, title: section.data.title || 'Seleção de imóveis', layout: section.data.layout, listings } : null;
      }
      case 'gallery':
        return section.data.items.length ? { ...base, type: section.type, title: section.data.title || 'Galeria', items: section.data.items } : null;
      case 'differentials': {
        const items = section.data.items.filter((item) => item.title);
        return items.length || section.data.text ? { ...base, type: section.type, title: section.data.title || 'Por que escolher a gente', text: section.data.text, items } : null;
      }
      case 'testimonials': {
        const items = section.data.items.filter((item) => item.author && item.text);
        const shown = section.data.showReviews ? publicReviews.filter((review) => review.comment) : [];
        return items.length || shown.length ? { ...base, type: section.type, title: section.data.title || 'O que dizem os clientes', reviews: shown, items } : null;
      }
      case 'faq': {
        const items = section.data.items.filter((item) => item.question && item.answer);
        return items.length ? { ...base, type: section.type, title: section.data.title || 'Perguntas frequentes', items } : null;
      }
      case 'map': {
        const address = section.data.address ?? contact.location;
        return address ? { ...base, type: section.type, title: section.data.title || 'Onde estamos', address } : null;
      }
      case 'social': {
        const links = Object.entries(section.data.links).flatMap(([network, url]) => (url ? [{ network, url }] : []));
        return links.length ? { ...base, type: section.type, title: section.data.title || 'Redes sociais', links } : null;
      }
      case 'form':
        return { ...base, type: section.type, title: section.data.title || 'Encontre meu imóvel', text: section.data.text, consent: consentText(org.name) };
    }
  }))).filter((block) => !!block);
  const shownIds = new Set(blocks.map((block) => block.id));

  const appearance = config.appearance;
  // A ação escolhida só vale se existir: sem WhatsApp válido, o botão leva aos imóveis; sem imóveis,
  // ao contato; sem nenhum dos dois, não há botão.
  let primaryAction: 'listings' | 'whatsapp' | 'contact' | null = appearance.primaryAction;
  if (primaryAction === 'whatsapp' && !whatsapp) primaryAction = 'listings';
  if (primaryAction === 'listings' && !sections.includes('catalog') && !sections.includes('featured')) primaryAction = hasChannel ? (whatsapp ? 'whatsapp' : 'contact') : null;
  if (primaryAction === 'contact' && !sections.includes('contact')) primaryAction = null;

  const warnings: { code: string; message: string }[] = [];
  if (unavailableFeatured.length) warnings.push({ code: 'FEATURED_UNAVAILABLE', message: `${unavailableFeatured.length === 1 ? '1 imóvel em destaque não está' : `${unavailableFeatured.length} imóveis em destaque não estão`} mais disponível e saiu da página.` });
  if (departedTeam.length) warnings.push({ code: 'TEAM_DEPARTED', message: `${departedTeam.length === 1 ? '1 pessoa selecionada saiu' : `${departedTeam.length} pessoas selecionadas saíram`} da equipe e não aparece mais.` });
  if (!hasChannel) warnings.push({ code: 'NO_CHANNEL', message: 'Nenhum canal público de contato. Cadastre WhatsApp, telefone ou e-mail em Configurações.' });
  if (!whatsapp && appearance.primaryAction === 'whatsapp') warnings.push({ code: 'NO_WHATSAPP', message: 'O botão principal está como WhatsApp, mas a empresa não tem WhatsApp comercial válido.' });
  if (total === 0) warnings.push({ code: 'NO_LISTINGS', message: 'Nenhum imóvel publicado: filtros e catálogo ficam ocultos até o primeiro anúncio entrar no ar.' });
  for (const section of visible) {
    if (!shownIds.has(section.id) && section.type !== 'catalog' && section.type !== 'contact') {
      warnings.push({ code: 'SECTION_EMPTY', message: `O bloco “${BLOCK_LABELS[section.type]}” está ativo, mas não tem conteúdo e fica oculto.` });
    }
  }

  const contrastIssue = themeIssue(config.theme);
  if (contrastIssue) warnings.push({ code: 'LOW_CONTRAST', message: contrastIssue });
  const theme = resolveTheme(config.theme);
  return {
    organization: {
      id: org.id,
      name: org.name,
      logo: org.logo,
      verified: org.verified,
      since: org.createdAt.toISOString(),
      description: org.description?.trim() || null,
      responsible: owner && config.appearance.showResponsible ? { name: owner.user.name, avatar: owner.user.avatar } : null,
    },
    slug: opts.slug,
    canonicalPath: opts.slug && opts.published ? `/i/${opts.slug}` : null,
    isDefault: opts.isDefault,
    appearance: {
      title: appearance.title || org.name,
      subtitle: appearance.subtitle ?? org.publicLocation ?? null,
      // Sites publicados antes dos templates só conhecem esta cor.
      accentColor: theme.template === 'classico' && !config.theme.primary ? null : theme.primary,
      ctaLabel: appearance.ctaLabel,
      primaryAction,
      coverKind: appearance.coverKind,
      coverUrl: appearance.coverUrl,
      coverMobileUrl: appearance.coverMobileUrl,
      coverSlides: appearance.coverSlides,
      coverYoutubeId: appearance.coverYoutubeId,
      coverFocusX: appearance.coverFocusX,
      coverFocusY: appearance.coverFocusY,
      coverText: appearance.coverText,
    },
    theme,
    // `sections` só com os blocos antigos: é o que um site ainda não atualizado sabe desenhar.
    sections,
    blocks,
    seo: config.seo,
    featured,
    team,
    areas: config.areas,
    contact,
    inventory: { total, modalities },
    reviews: publicReviews,
    warnings,
    featuredUnavailableIds: unavailableFeatured,
  };
}

/** Configuração que o visitante vê: a publicada; sem ela (ou ilegível), a padrão. */
async function publicView(org: OrgPublic, showcase: { slug: string | null; slugPublished: boolean; published: unknown } | null) {
  const published = readShowcaseConfig(showcase?.published);
  const members = published ? [] : await activeMembers(org.id);
  const config = published ?? defaultShowcaseConfig({ coverUrl: org.coverUrl, activeMemberIds: members.map((m) => m.id) });
  const view = await buildShowcaseView(org, config, { isDefault: !published, slug: showcase?.slugPublished ? showcase.slug : null, published: !!published });
  // O público nunca recebe avisos do painel nem ids internos.
  const { warnings: _w, featuredUnavailableIds: _f, ...rest } = view;
  return rest;
}

// ─── Público ──────────────────────────────────────────────────────────────────────────────────

/** GET /public/showcases/:slug — só vitrine publicada com esse endereço. */
export async function getShowcaseBySlug(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { slug } = request.params as { slug: string };
  const normalized = normalizeSlug(slug ?? '');
  if (!normalized || normalized !== slug) return reply.status(404).send({ error: 'Vitrine não encontrada.' });
  const showcase = await prisma.organizationShowcase.findUnique({
    where: { slug: normalized, slugPublished: true },
    select: { slug: true, slugPublished: true, published: true, organization: { select: ORG_PUBLIC_SELECT } },
  });
  if (!showcase?.published) return reply.status(404).send({ error: 'Vitrine não encontrada.' });
  return reply.send(await publicView(showcase.organization, showcase));
}

/**
 * GET /public/showcases/by-user/:userId — o link antigo /imobiliaria/{id} leva o id de um integrante;
 * a vitrine é a da imobiliária em que ele está ativo. Sem vínculo ativo: 404 (o site mostra o perfil
 * individual de sempre).
 */
export async function getShowcaseByUser(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { userId } = request.params as { userId: string };
  if (!/^[\w-]{1,64}$/.test(userId ?? '')) return reply.status(404).send({ error: 'Vitrine não encontrada.' });
  const member = await prisma.organizationMember.findFirst({
    where: { userId, status: 'ACTIVE', user: { status: 'ACTIVE' } },
    select: { organization: { select: { ...ORG_PUBLIC_SELECT, showcase: { select: { slug: true, slugPublished: true, published: true } } } } },
  });
  if (!member) return reply.status(404).send({ error: 'Vitrine não encontrada.' });
  const { showcase, ...org } = member.organization;
  return reply.send(await publicView(org, showcase));
}

const campaignCode = (value: unknown) => (typeof value === 'string' && value.length <= 40 && CAMPAIGN_CODE.test(value) ? value : null);

const leadSchema = z.object({
  name: z.string().trim().min(2, 'Informe seu nome.').max(120),
  phone: z.string().trim().max(30).refine(isPhoneWithAreaCode, 'Informe um telefone com DDD.'),
  email: z.string().trim().max(160).nullish().transform((v) => v || null).refine((v) => !v || z.string().email().safeParse(v).success, 'E-mail inválido.'),
  modality: z.enum(['venda', 'aluguel', 'temporada']).nullish(),
  propertyType: z.enum(['casa', 'apartamento']).nullish(),
  region: z.string().trim().max(120).nullish(),
  bedrooms: z.number().int().min(1).max(10).nullish(),
  maxPrice: z.number().int().min(1).max(999_999_999).nullish(),
  message: z.string().trim().max(500).nullish(),
  consent: z.literal(true, { error: 'Para continuar, autorize o contato da imobiliária.' }),
  campaign: z.string().max(40).nullish(),
  /** Campo invisível para pessoas: preenchido = robô. */
  website: z.string().max(200).optional(),
});
const MAX_FORMS_PER_DAY = 100;

/**
 * POST /public/showcases/:organizationId/leads — “Encontre meu imóvel”. O visitante não tem conta nem
 * escolheu um imóvel, então vira contato externo (o Lead exige os dois), sem responsável: a gestão
 * distribui. Só funciona se a página publicada tiver o formulário visível.
 */
export async function submitShowcaseLead(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { organizationId } = request.params as { organizationId: string };
  const unavailable = () => reply.status(404).send({ error: 'Este formulário não está mais disponível.' });
  if (!/^[0-9a-f-]{36}$/i.test(organizationId ?? '')) return unavailable();
  const showcase = await prisma.organizationShowcase.findUnique({ where: { organizationId }, select: { published: true, organization: { select: { name: true } } } });
  if (!readShowcaseConfig(showcase?.published)?.sections.some((s) => s.type === 'form' && s.visible)) return unavailable();

  const parsed = leadSchema.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Confira os dados.', field: parsed.error.issues[0]?.path[0] ?? null });
  const data = parsed.data;
  if (data.website) return reply.status(201).send({ ok: true });

  const now = new Date();
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const [repeated, today] = await Promise.all([
    prisma.externalContact.findFirst({ where: { organizationId, phone: data.phone, consentAt: { gte: ago(10 * 60_000) } }, select: { id: true } }),
    prisma.externalContact.count({ where: { organizationId, consentAt: { gte: ago(86_400_000) } } }),
  ]);
  // Clique duplo ou reenvio: a pessoa vê o mesmo sucesso e o CRM não ganha contato repetido.
  if (repeated) return reply.status(201).send({ ok: true });
  if (today >= MAX_FORMS_PER_DAY) return reply.status(429).send({ error: 'Muitos pedidos hoje. Fale com a imobiliária pelos contatos da página.' });

  const code = campaignCode(data.campaign);
  const campaign = code ? await prisma.showcaseCampaign.findUnique({ where: { organizationId_code: { organizationId, code } }, select: { code: true, name: true } }) : null;
  const interest = [
    data.modality && { venda: 'Comprar', aluguel: 'Alugar', temporada: 'Temporada' }[data.modality],
    data.propertyType && { casa: 'casa', apartamento: 'apartamento' }[data.propertyType],
    data.bedrooms && `${data.bedrooms}+ ${data.bedrooms === 1 ? 'quarto' : 'quartos'}`,
    data.region,
    data.maxPrice && `até R$ ${data.maxPrice.toLocaleString('pt-BR')}`,
  ].filter(Boolean).join(' · ');
  await prisma.externalContact.create({
    data: {
      organizationId, name: data.name, phone: data.phone, email: data.email, channel: 'FORM',
      interest: interest || 'Procura imóvel (sem preferências informadas)',
      note: [data.message && `Mensagem do cliente: ${data.message}`, `Origem: formulário da vitrine${campaign ? `, campanha “${campaign.name}”` : ''}.`].filter(Boolean).join('\n'),
      nextStep: 'Primeiro contato: pedido pela vitrine', nextStepAt: new Date(now.getTime() + 3_600_000),
      consentAt: now, consentText: consentText(showcase!.organization.name), campaign: campaign?.code ?? null,
    },
  });
  if (campaign) await prisma.showcaseCampaign.update({ where: { organizationId_code: { organizationId, code: campaign.code } }, data: { forms: { increment: 1 } } }).catch(() => {});

  const managers = await prisma.organizationMember.findMany({ where: { organizationId, status: 'ACTIVE', role: { in: [...LEAD_MANAGE_ROLES] } }, select: { userId: true } });
  for (const { userId } of managers) {
    void sendNotification({ userId, title: 'Novo contato pela vitrine', message: `${data.name} preencheu “Encontre meu imóvel”. Escolha quem vai atender.`, type: 'INTEREST_FORM' }).catch(() => {});
  }
  return reply.status(201).send({ ok: true });
}

/**
 * POST /public/showcases/:organizationId/events/:event — contador agregado (visualização ou clique
 * no WhatsApp). Uma única instrução, sem IP nem visitante; empresa inexistente não grava nada.
 * Sempre 204: métrica nunca atrapalha o contato.
 */
export async function recordShowcaseEvent(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { organizationId, event } = request.params as { organizationId: string; event: string };
  const kind = SHOWCASE_EVENTS[event as keyof typeof SHOWCASE_EVENTS];
  if (!kind || !/^[0-9a-f-]{36}$/i.test(organizationId ?? '')) return reply.status(204).send();
  const campaign = campaignCode((request.query as { campanha?: unknown }).campanha);
  try {
    if (campaign) {
      await prisma.showcaseCampaign.updateMany({
        where: { organizationId, code: campaign },
        data: kind === 'VIEW' ? { views: { increment: 1 } } : { whatsappClicks: { increment: 1 } },
      });
    }
    await prisma.$executeRaw`
      INSERT INTO "ShowcaseDailyStat" ("organizationId", "day", "event", "count")
      SELECT "id", (now() AT TIME ZONE 'America/Sao_Paulo')::date, ${kind}, 1 FROM "Organization" WHERE "id" = ${organizationId}
      ON CONFLICT ("organizationId", "day", "event") DO UPDATE SET "count" = "ShowcaseDailyStat"."count" + 1`;
  } catch (error) {
    request.log.warn({ err: error }, 'Contador da vitrine indisponível');
  }
  return reply.status(204).send();
}

// ─── Painel (OWNER/ADMIN da imobiliária ativa) ───────────────────────────────────────────────

function editorState(row: { draftVersion: number; publishedVersion: number | null; published: unknown } | null) {
  if (!row) return 'NEVER_SAVED';
  if (row.published == null) return 'DRAFT_NEVER_PUBLISHED';
  return row.publishedVersion === row.draftVersion ? 'PUBLISHED' : 'DRAFT_SAVED';
}

async function editorPayload(organizationId: string) {
  const [org, row, members, owner] = await Promise.all([
    prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: ORG_PUBLIC_SELECT }),
    prisma.organizationShowcase.findUnique({ where: { organizationId } }),
    activeMembers(organizationId),
    prisma.organizationMember.findFirst({ where: { organizationId, role: 'OWNER', status: 'ACTIVE' }, orderBy: { createdAt: 'asc' }, select: { userId: true } }),
  ]);
  const fallback = defaultShowcaseConfig({ coverUrl: org.coverUrl, activeMemberIds: members.map((m) => m.id) });
  const draft = readShowcaseConfig(row?.draft) ?? fallback;
  const published = readShowcaseConfig(row?.published);
  // Sempre no painel, mesmo oculto na página: a prévia precisa do nome para mostrá-lo de volta.
  const responsible = members.find((m) => m.role === 'OWNER');
  const [preview, places, versions, campaigns, listings] = await Promise.all([
    buildShowcaseView(org, draft, { isDefault: false, slug: row?.slugPublished ? row.slug : null, published: !!published }),
    publicPlaces(organizationId),
    prisma.showcaseVersion.findMany({ where: { organizationId }, orderBy: { publishedAt: 'desc' }, take: MAX_VERSIONS, select: { id: true, publishedAt: true, publishedById: true } }),
    prisma.showcaseCampaign.findMany({ where: { organizationId }, orderBy: { createdAt: 'desc' } }),
    prisma.listing.findMany({
      where: { organizationId, id: { in: configListingIds(draft).map((item) => item.id) } },
      select: { id: true, name: true, status: true, isDemo: true },
    }),
  ]);
  const authors = await prisma.user.findMany({ where: { id: { in: versions.flatMap((v) => v.publishedById ?? []) } }, select: { id: true, name: true } });
  const authorName = new Map(authors.map((a) => [a.id, a.name]));
  const labels = (values: (string | null)[]) => [...new Map(values.flatMap((v) => (v?.trim() ? [[foldPlace(v), v.trim()] as const] : []))).values()].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  return {
    state: editorState(row),
    draft,
    draftVersion: row?.draftVersion ?? 0,
    draftUpdatedAt: row?.draftUpdatedAt?.toISOString() ?? null,
    published: published ? true : false,
    publishedAt: row?.publishedAt?.toISOString() ?? null,
    slug: row?.slug ?? null,
    slugLocked: row?.slugPublished ?? false,
    fallbackPath: owner ? `/imobiliaria/${owner.userId}` : null,
    defaults: defaultShowcaseConfig({ coverUrl: org.coverUrl, activeMemberIds: members.map((m) => m.id) }),
    organization: {
      id: org.id, name: org.name, logo: org.logo, description: org.description, publicLocation: org.publicLocation,
      phone: org.phone, email: org.email, whatsapp: org.whatsapp, businessHours: org.businessHours, coverUrl: org.coverUrl,
      responsible: responsible ? { name: responsible.user.name, avatar: responsible.user.avatar } : null,
    },
    templates: SHOWCASE_TEMPLATES,
    versions: versions.map((v, index) => ({ id: v.id, publishedAt: v.publishedAt.toISOString(), author: v.publishedById ? authorName.get(v.publishedById) ?? null : null, current: index === 0 })),
    campaigns: campaigns.map(({ code, name, views, whatsappClicks, forms }) => ({ code, name, views, whatsappClicks, forms })),
    options: {
      cities: labels(places.map((p) => p.cidade)),
      districts: labels(places.map((p) => p.bairro)),
      listings: listings.map((l) => ({
        id: l.id, name: l.name, available: !l.isDemo && l.status === 'APPROVED',
      })),
      members: members.map((m) => ({ id: m.id, name: m.user.name, avatar: m.user.avatar, role: ROLE_LABELS[m.role] ?? m.role })),
    },
    preview,
  };
}

/** GET /organizations/showcase — rascunho, estado de publicação, opções e prévia. */
export async function getShowcaseEditor(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  return reply.send(await editorPayload(membershipOf(request).organizationId));
}

const saveSchema = z.object({
  config: z.unknown(),
  slug: z.string().max(80).nullable(),
  baseVersion: z.number().int().min(0),
}).strict();

const conflict = (reply: FastifyReply, currentVersion: number) =>
  reply.status(409).send({ error: 'Outra pessoa salvou a vitrine depois que você abriu. Seu trabalho continua na tela: recarregue a versão atual para comparar.', code: 'VERSION_CONFLICT', currentVersion });

/**
 * PUT /organizations/showcase/draft — grava o rascunho (invisível ao público). Valida tudo no
 * servidor: imóveis e membros da própria empresa, imagens da própria empresa, endereço normalizado,
 * reservado e único. Concorrência otimista: `baseVersion` precisa ser a versão salva atual.
 */
export async function saveShowcaseDraft(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const membership = membershipOf(request);
  const organizationId = membership.organizationId;
  const body = saveSchema.safeParse(request.body);
  if (!body.success) return reply.status(400).send({ error: 'Dados inválidos.' });
  const parsed = showcaseConfigSchema.safeParse(upgradeConfig(body.data.config));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return reply.status(400).send({ error: issue?.message && !issue.message.startsWith('Invalid') ? issue.message : 'Confira os campos da vitrine.', field: issue?.path.join('.') ?? null });
  }
  const config = parsed.data;

  const wanted = configListingIds(config);
  const wantedIds = [...new Set(wanted.map((item) => item.id))];
  const [org, row, ownListings, ownMembers] = await Promise.all([
    prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { coverUrl: true } }),
    prisma.organizationShowcase.findUnique({ where: { organizationId } }),
    wantedIds.length
      ? prisma.listing.findMany({ where: { organizationId, id: { in: wantedIds } }, select: { id: true } })
      : Promise.resolve([]),
    config.teamMemberIds.length
      ? prisma.organizationMember.findMany({
          where: { organizationId, id: { in: config.teamMemberIds } },
          select: { id: true, status: true, user: { select: { status: true } } },
        })
      : Promise.resolve([]),
  ]);
  const ownIds = new Set(ownListings.map((listing) => listing.id));
  const foreign = wanted.find((item) => !ownIds.has(item.id));
  if (foreign) return reply.status(400).send({ error: 'Só é possível usar imóveis da própria imobiliária.', field: foreign.field });
  const currentVersion = row?.draftVersion ?? 0;
  if (body.data.baseVersion !== currentVersion) return conflict(reply, currentVersion);
  const knownIds = new Set(ownMembers.map((member) => member.id));
  const activeIds = new Set(ownMembers.filter((member) => member.status === 'ACTIVE' && member.user.status === 'ACTIVE').map((member) => member.id));
  const previouslySelected = readShowcaseConfig(row?.draft)?.teamMemberIds ?? [];
  if (config.teamMemberIds.some((id) => !knownIds.has(id) && !previouslySelected.includes(id))) {
    return reply.status(400).send({ error: 'Só é possível exibir integrantes ativos da própria equipe.', field: 'teamMemberIds' });
  }
  config.teamMemberIds = config.teamMemberIds.filter((id) => activeIds.has(id));
  const checked = new Map<string, boolean>([[org.coverUrl ?? '', true]]);
  for (const { field, url } of configImages(config)) {
    if (!checked.has(url)) checked.set(url, await ownsStoredCover(url, organizationId));
    if (!checked.get(url)) return reply.status(400).send({ error: 'Use uma imagem enviada pela própria imobiliária.', field });
  }

  let slug: string | null = null;
  if (body.data.slug?.trim()) {
    slug = normalizeSlug(body.data.slug);
    const issue = slugIssue(slug);
    if (issue) return reply.status(400).send({ error: issue, field: 'slug' });
  }
  if (row?.slugPublished && slug !== row.slug) {
    return reply.status(400).send({ error: 'O endereço fica fixo depois da primeira publicação, para não quebrar links já divulgados.', field: 'slug' });
  }

  const userId = membership.userId;
  try {
    if (!row) {
      await prisma.organizationShowcase.create({ data: { organizationId, slug, draft: config, draftVersion: 1, draftUpdatedById: userId } });
    } else {
      const updated = await prisma.organizationShowcase.updateMany({
        where: { organizationId, draftVersion: currentVersion },
        data: { slug, draft: config, draftVersion: { increment: 1 }, draftUpdatedAt: new Date(), draftUpdatedById: userId },
      });
      if (updated.count === 0) {
        const fresh = await prisma.organizationShowcase.findUnique({ where: { organizationId }, select: { draftVersion: true } });
        return conflict(reply, fresh?.draftVersion ?? currentVersion);
      }
    }
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const target = String((error.meta as { target?: unknown } | undefined)?.target ?? '');
      if (target.includes('slug') || (slug && (await prisma.organizationShowcase.findFirst({ where: { slug, NOT: { organizationId } }, select: { id: true } })))) {
        return reply.status(409).send({ error: 'Este endereço já está em uso por outra imobiliária. Escolha outro — o restante do rascunho continua na tela.', field: 'slug', code: 'SLUG_TAKEN' });
      }
      const fresh = await prisma.organizationShowcase.findUnique({ where: { organizationId }, select: { draftVersion: true } });
      return conflict(reply, fresh?.draftVersion ?? currentVersion);
    }
    throw error;
  }
  const saved = await editorPayload(organizationId);
  if (saved.draftVersion !== currentVersion + 1) return conflict(reply, saved.draftVersion);
  return reply.send(saved);
}

const versionSchema = z.object({ baseVersion: z.number().int().min(1) }).strict();

/**
 * POST /organizations/showcase/publish — publica o rascunho SALVO na versão informada, numa única
 * instrução condicional: se alguém salvou depois, nada muda e a resposta é 409.
 */
export async function publishShowcase(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const membership = membershipOf(request);
  const body = versionSchema.safeParse(request.body);
  if (!body.success) return reply.status(400).send({ error: 'Salve o rascunho antes de publicar.' });
  const row = await prisma.organizationShowcase.findUnique({ where: { organizationId: membership.organizationId } });
  if (!row) return reply.status(400).send({ error: 'Salve o rascunho antes de publicar.' });
  if (row.draftVersion !== body.data.baseVersion) return conflict(reply, row.draftVersion);
  const draft = readShowcaseConfig(row.draft);
  if (!draft) return reply.status(400).send({ error: 'O rascunho salvo está inválido. Salve novamente antes de publicar.' });
  const contrastIssue = themeIssue(draft.theme);
  if (contrastIssue) return reply.status(400).send({ error: contrastIssue, field: 'theme.text' });
  const organizationId = membership.organizationId;
  const now = new Date();
  const published = await prisma.$transaction(async (tx) => {
    const updated = await tx.organizationShowcase.updateMany({
      where: { organizationId, draftVersion: body.data.baseVersion },
      data: {
        published: draft,
        draftVersion: { increment: 1 },
        publishedVersion: body.data.baseVersion + 1,
        slugPublished: !!row.slug,
        publishedAt: now,
        publishedById: membership.userId,
      },
    });
    if (updated.count === 0) return false;
    // Publicada antes de existir histórico: a versão que está saindo do ar também entra nele.
    const previous = readShowcaseConfig(row.published);
    if (previous && (await tx.showcaseVersion.count({ where: { organizationId } })) === 0) {
      await tx.showcaseVersion.create({ data: { organizationId, config: previous, publishedAt: row.publishedAt ?? row.createdAt, publishedById: row.publishedById } });
    }
    await tx.showcaseVersion.create({ data: { organizationId, config: draft, publishedAt: now, publishedById: membership.userId } });
    const old = await tx.showcaseVersion.findMany({ where: { organizationId }, orderBy: { publishedAt: 'desc' }, skip: MAX_VERSIONS, select: { id: true } });
    if (old.length) await tx.showcaseVersion.deleteMany({ where: { id: { in: old.map((v) => v.id) } } });
    return true;
  });
  if (!published) {
    const fresh = await prisma.organizationShowcase.findUnique({ where: { organizationId: membership.organizationId }, select: { draftVersion: true } });
    return conflict(reply, fresh?.draftVersion ?? row.draftVersion);
  }
  return reply.send(await editorPayload(membership.organizationId));
}

/**
 * POST /organizations/showcase/discard — o rascunho volta a ser a versão publicada (ou a padrão, se
 * nunca publicou). A página pública não muda.
 */
export async function discardShowcaseDraft(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const membership = membershipOf(request);
  const organizationId = membership.organizationId;
  const body = versionSchema.safeParse(request.body);
  if (!body.success) return reply.status(400).send({ error: 'Dados inválidos.' });
  const row = await prisma.organizationShowcase.findUnique({ where: { organizationId } });
  if (!row) return reply.send(await editorPayload(organizationId));
  if (row.draftVersion !== body.data.baseVersion) return conflict(reply, row.draftVersion);
  const published = readShowcaseConfig(row.published);
  let next: ShowcaseConfig;
  if (published) next = published;
  else {
    const [org, members] = await Promise.all([
      prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { coverUrl: true } }),
      activeMembers(organizationId),
    ]);
    next = defaultShowcaseConfig({ coverUrl: org.coverUrl, activeMemberIds: members.map((m) => m.id) });
  }
  const updated = await prisma.organizationShowcase.updateMany({
    where: { organizationId, draftVersion: body.data.baseVersion },
    data: {
      draft: next,
      ...(published && !row.slugPublished ? { slug: null } : {}),
      draftVersion: { increment: 1 },
      draftUpdatedAt: new Date(),
      draftUpdatedById: membership.userId,
      // Com versão publicada, o rascunho descartado É a publicada: nada fica pendente.
      ...(published ? { publishedVersion: body.data.baseVersion + 1 } : {}),
    },
  });
  if (updated.count === 0) {
    const fresh = await prisma.organizationShowcase.findUnique({ where: { organizationId }, select: { draftVersion: true } });
    return conflict(reply, fresh?.draftVersion ?? row.draftVersion);
  }
  return reply.send(await editorPayload(organizationId));
}

/**
 * POST /organizations/showcase/preview — monta a página com o que está na tela, sem gravar nada. É a
 * mesma função da página pública: prévia e publicação não têm como divergir.
 */
export async function previewShowcase(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { organizationId } = membershipOf(request);
  const parsed = showcaseConfigSchema.safeParse((request.body as { config?: unknown } | null)?.config);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return reply.status(400).send({ error: issue && !issue.message.startsWith('Invalid') ? issue.message : 'Confira os campos da vitrine.', field: issue?.path.join('.') ?? null });
  }
  const [org, row] = await Promise.all([
    prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: ORG_PUBLIC_SELECT }),
    prisma.organizationShowcase.findUnique({ where: { organizationId }, select: { slug: true, slugPublished: true } }),
  ]);
  return reply.send(await buildShowcaseView(org, parsed.data, { isDefault: false, slug: row?.slugPublished ? row.slug : null, published: !!row?.slugPublished }));
}

/**
 * POST /organizations/showcase/restore — uma versão publicada volta como RASCUNHO; a página só muda ao
 * publicar. Imóveis e integrantes que não existem mais saem da configuração restaurada.
 */
export async function restoreShowcaseVersion(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const membership = membershipOf(request);
  const { organizationId } = membership;
  const body = versionSchema.extend({ versionId: z.string().uuid() }).safeParse(request.body);
  if (!body.success) return reply.status(400).send({ error: 'Dados inválidos.' });
  const version = await prisma.showcaseVersion.findFirst({ where: { id: body.data.versionId, organizationId } });
  const config = readShowcaseConfig(version?.config);
  if (!config) return reply.status(404).send({ error: 'Versão não encontrada.' });
  const [listings, members] = await Promise.all([
    prisma.listing.findMany({ where: { organizationId, id: { in: configListingIds(config).map((item) => item.id) } }, select: { id: true } }),
    activeMembers(organizationId),
  ]);
  const listingIds = new Set(listings.map((l) => l.id));
  const memberIds = new Set(members.map((m) => m.id));
  config.featuredListingIds = config.featuredListingIds.filter((listingId) => listingIds.has(listingId));
  config.teamMemberIds = config.teamMemberIds.filter((memberId) => memberIds.has(memberId));
  for (const section of config.sections) if (section.type === 'collection') section.data.listingIds = section.data.listingIds.filter((listingId) => listingIds.has(listingId));
  const updated = await prisma.organizationShowcase.updateMany({
    where: { organizationId, draftVersion: body.data.baseVersion },
    data: { draft: config, draftVersion: { increment: 1 }, draftUpdatedAt: new Date(), draftUpdatedById: membership.userId },
  });
  if (updated.count === 0) {
    const fresh = await prisma.organizationShowcase.findUnique({ where: { organizationId }, select: { draftVersion: true } });
    return conflict(reply, fresh?.draftVersion ?? body.data.baseVersion);
  }
  return reply.send(await editorPayload(organizationId));
}

/** POST /organizations/showcase/campaigns — cria um link rastreável. O código sai do nome. */
export async function createShowcaseCampaign(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { organizationId } = membershipOf(request);
  const parsed = z.object({ name: z.string().trim().min(2, 'Dê um nome à campanha.').max(60).refine((v) => !/[<>]/.test(v), 'Use apenas texto.') }).strict().safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Dados inválidos.' });
  const code = normalizeSlug(parsed.data.name);
  if (!code) return reply.status(400).send({ error: 'Use letras ou números no nome.' });
  if ((await prisma.showcaseCampaign.count({ where: { organizationId } })) >= MAX_CAMPAIGNS) return reply.status(400).send({ error: `Use até ${MAX_CAMPAIGNS} campanhas. Remova uma antiga para criar outra.` });
  try {
    const { name, views, whatsappClicks, forms } = await prisma.showcaseCampaign.create({ data: { organizationId, code, name: parsed.data.name } });
    return reply.status(201).send({ code, name, views, whatsappClicks, forms });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return reply.status(409).send({ error: 'Já existe uma campanha com esse nome.' });
    throw error;
  }
}

/** DELETE /organizations/showcase/campaigns/:code — o link continua abrindo a vitrine, só deixa de contar. */
export async function deleteShowcaseCampaign(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { organizationId } = membershipOf(request);
  await prisma.showcaseCampaign.deleteMany({ where: { organizationId, code: String((request.params as { code: string }).code).slice(0, 40) } });
  return reply.status(204).send();
}

/**
 * GET /organizations/showcase/stats?dias=30 — indicadores da vitrine (contadores agregados) e, à
 * parte, números de TODA a empresa vindos das fontes existentes (fichas e leads do chat). Nenhuma
 * taxa de conversão: clique no WhatsApp não comprova conversa nem lead.
 */
export async function getShowcaseStats(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { organizationId } = membershipOf(request);
  const requested = Number((request.query as { dias?: string }).dias);
  const days = (STAT_PERIODS as readonly number[]).includes(requested) ? requested : 30;
  const [clock] = await prisma.$queryRaw<{ today: string }[]>`SELECT to_char((now() AT TIME ZONE 'America/Sao_Paulo')::date, 'YYYY-MM-DD') AS today`;
  const today = clock?.today ?? new Date().toISOString().slice(0, 10);
  const end = new Date(`${today}T00:00:00.000Z`);
  const start = new Date(end.getTime() - (days - 1) * 86_400_000);
  // Início do período no fuso de Brasília (00:00 em São Paulo = 03:00 UTC).
  const since = new Date(start.getTime() + 3 * 3_600_000);
  const now = new Date();

  const [rows, firstStat, generated, received, pending, chatLeads, forms] = await Promise.all([
    prisma.showcaseDailyStat.findMany({ where: { organizationId, day: { gte: start } }, select: { day: true, event: true, count: true } }),
    prisma.showcaseDailyStat.findFirst({ where: { organizationId }, orderBy: { day: 'asc' }, select: { day: true } }),
    prisma.interestForm.count({ where: { organizationId, createdAt: { gte: since } } }),
    prisma.interestForm.count({ where: { organizationId, submittedAt: { gte: since } } }),
    prisma.interestForm.count({ where: { organizationId, status: 'PENDING', expiresAt: { gt: now } } }),
    prisma.lead.count({ where: { organizationId, source: 'CHAT', createdAt: { gte: since } } }),
    prisma.externalContact.count({ where: { organizationId, consentAt: { gte: since } } }),
  ]);

  const series: { day: string; views: number; whatsappClicks: number }[] = [];
  for (let i = 0; i < days; i++) {
    const day = new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10);
    series.push({ day, views: 0, whatsappClicks: 0 });
  }
  const index = new Map(series.map((s) => [s.day, s]));
  for (const row of rows) {
    const bucket = index.get(row.day.toISOString().slice(0, 10));
    if (!bucket) continue;
    if (row.event === 'VIEW') bucket.views += row.count;
    if (row.event === 'WHATSAPP_CLICK') bucket.whatsappClicks += row.count;
  }
  const measuredSince = firstStat?.day.toISOString().slice(0, 10) ?? null;
  return reply.send({
    days,
    showcase: {
      measuredSince,
      views: measuredSince ? series.reduce((sum, s) => sum + s.views, 0) : null,
      whatsappClicks: measuredSince ? series.reduce((sum, s) => sum + s.whatsappClicks, 0) : null,
      forms,
      series,
    },
    company: {
      interestFormsGenerated: generated,
      interestFormsReceived: received,
      interestFormsPending: pending,
      chatLeads,
    },
  });
}
