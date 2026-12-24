import type { FastifyReply, FastifyRequest } from 'fastify';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { ownsStoredCover } from '../lib/storage.js';
import { CATALOG_CARD_SELECT, PUBLIC_CATALOG, catalogCard } from '../lib/catalog-search.js';
import {
  MAX_FEATURED,
  ROLE_LABELS,
  SHOWCASE_EVENTS,
  STAT_PERIODS,
  defaultShowcaseConfig,
  normalizeSlug,
  readShowcaseConfig,
  showcaseConfigSchema,
  slugIssue,
  whatsappDigits,
  type SectionType,
  type ShowcaseConfig,
} from '../lib/showcase.js';

type OrgMembership = { id: string; organizationId: string; role: string; userId: string };
const membershipOf = (request: FastifyRequest) => (request as FastifyRequest & { orgMembership: OrgMembership }).orgMembership;

const ORG_PUBLIC_SELECT = {
  id: true, name: true, logo: true, verified: true, coverUrl: true, description: true, publicLocation: true,
  phone: true, email: true, whatsapp: true, businessHours: true, createdAt: true,
} satisfies Prisma.OrganizationSelect;
type OrgPublic = Prisma.OrganizationGetPayload<{ select: typeof ORG_PUBLIC_SELECT }>;

const MODALITY_KEYS = { SALE: 'venda', MONTHLY_RENT: 'aluguel', DAILY_RENT: 'temporada' } as const;

/** Membros ativos com o que pode ir a público: nome, foto e função (nunca e-mail ou login). */
async function activeMembers(organizationId: string) {
  return prisma.organizationMember.findMany({
    where: { organizationId, status: 'ACTIVE', user: { status: 'ACTIVE' } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, role: true, userId: true, user: { select: { name: true, avatar: true } } },
  });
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

  const nonEmpty: Record<SectionType, boolean> = {
    hero: true,
    featured: featured.length > 0,
    catalog: total > 0,
    about: !!(org.description?.trim() || config.areas.length || reviews.length),
    team: team.length > 0,
    contact: hasChannel || !!contact.businessHours,
  };
  const sections = config.sections.filter((s) => s.visible && nonEmpty[s.type]).map((s) => s.type);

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
  for (const section of config.sections) {
    if (section.visible && !nonEmpty[section.type] && section.type !== 'catalog' && section.type !== 'contact') {
      const label = { featured: 'Destaques', about: 'Sobre', team: 'Equipe', hero: 'Apresentação' }[section.type];
      warnings.push({ code: 'SECTION_EMPTY', message: `O bloco “${label}” está ativo, mas não tem conteúdo e fica oculto.` });
    }
  }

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
      accentColor: appearance.accentColor,
      ctaLabel: appearance.ctaLabel,
      primaryAction,
      coverUrl: appearance.coverUrl,
      coverMobileUrl: appearance.coverMobileUrl,
      coverFocusX: appearance.coverFocusX,
      coverFocusY: appearance.coverFocusY,
      coverText: appearance.coverText,
    },
    sections,
    featured,
    team,
    areas: config.areas,
    contact,
    inventory: { total, modalities },
    reviews: reviews.map((r) => ({ id: r.id, rating: r.rating, comment: r.comment, createdAt: r.createdAt.toISOString(), author: r.user.name, listing: r.listing })),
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

/**
 * POST /public/showcases/:organizationId/events/:event — contador agregado (visualização ou clique
 * no WhatsApp). Uma única instrução, sem IP nem visitante; empresa inexistente não grava nada.
 * Sempre 204: métrica nunca atrapalha o contato.
 */
export async function recordShowcaseEvent(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { organizationId, event } = request.params as { organizationId: string; event: string };
  const kind = SHOWCASE_EVENTS[event as keyof typeof SHOWCASE_EVENTS];
  if (!kind || !/^[0-9a-f-]{36}$/i.test(organizationId ?? '')) return reply.status(204).send();
  try {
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
  const [preview, listings] = await Promise.all([
    buildShowcaseView(org, draft, { isDefault: false, slug: row?.slugPublished ? row.slug : null, published: !!published }),
    prisma.listing.findMany({
      where: { organizationId, id: { in: draft.featuredListingIds } },
      select: { id: true, name: true, status: true, isDemo: true },
    }),
  ]);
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
    options: {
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
  const parsed = showcaseConfigSchema.safeParse(body.data.config);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return reply.status(400).send({ error: issue?.message && !issue.message.startsWith('Invalid') ? issue.message : 'Confira os campos da vitrine.', field: issue?.path.join('.') ?? null });
  }
  const config = parsed.data;

  const [org, row, ownListings, ownMembers] = await Promise.all([
    prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { coverUrl: true } }),
    prisma.organizationShowcase.findUnique({ where: { organizationId } }),
    config.featuredListingIds.length
      ? prisma.listing.findMany({ where: { organizationId, id: { in: config.featuredListingIds } }, select: { id: true } })
      : Promise.resolve([]),
    config.teamMemberIds.length
      ? prisma.organizationMember.findMany({
          where: { organizationId, id: { in: config.teamMemberIds } },
          select: { id: true, status: true, user: { select: { status: true } } },
        })
      : Promise.resolve([]),
  ]);
  if (ownListings.length !== config.featuredListingIds.length) {
    return reply.status(400).send({ error: 'Só é possível destacar imóveis da própria imobiliária.', field: 'featuredListingIds' });
  }
  if (config.featuredListingIds.length > MAX_FEATURED) return reply.status(400).send({ error: `Escolha até ${MAX_FEATURED} destaques.`, field: 'featuredListingIds' });
  const currentVersion = row?.draftVersion ?? 0;
  if (body.data.baseVersion !== currentVersion) return conflict(reply, currentVersion);
  const knownIds = new Set(ownMembers.map((member) => member.id));
  const activeIds = new Set(ownMembers.filter((member) => member.status === 'ACTIVE' && member.user.status === 'ACTIVE').map((member) => member.id));
  const previouslySelected = readShowcaseConfig(row?.draft)?.teamMemberIds ?? [];
  if (config.teamMemberIds.some((id) => !knownIds.has(id) && !previouslySelected.includes(id))) {
    return reply.status(400).send({ error: 'Só é possível exibir integrantes ativos da própria equipe.', field: 'teamMemberIds' });
  }
  config.teamMemberIds = config.teamMemberIds.filter((id) => activeIds.has(id));
  for (const [field, url] of [['appearance.coverUrl', config.appearance.coverUrl], ['appearance.coverMobileUrl', config.appearance.coverMobileUrl]] as const) {
    if (url && url !== org.coverUrl && !(await ownsStoredCover(url, organizationId))) return reply.status(400).send({ error: 'Use uma imagem enviada pela própria imobiliária.', field });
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
  const updated = await prisma.organizationShowcase.updateMany({
    where: { organizationId: membership.organizationId, draftVersion: body.data.baseVersion },
    data: {
      published: draft,
      draftVersion: { increment: 1 },
      publishedVersion: body.data.baseVersion + 1,
      slugPublished: !!row.slug,
      publishedAt: new Date(),
      publishedById: membership.userId,
    },
  });
  if (updated.count === 0) {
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

  const [rows, firstStat, generated, received, pending, chatLeads] = await Promise.all([
    prisma.showcaseDailyStat.findMany({ where: { organizationId, day: { gte: start } }, select: { day: true, event: true, count: true } }),
    prisma.showcaseDailyStat.findFirst({ where: { organizationId }, orderBy: { day: 'asc' }, select: { day: true } }),
    prisma.interestForm.count({ where: { organizationId, createdAt: { gte: since } } }),
    prisma.interestForm.count({ where: { organizationId, submittedAt: { gte: since } } }),
    prisma.interestForm.count({ where: { organizationId, status: 'PENDING', expiresAt: { gt: now } } }),
    prisma.lead.count({ where: { organizationId, source: 'CHAT', createdAt: { gte: since } } }),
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
