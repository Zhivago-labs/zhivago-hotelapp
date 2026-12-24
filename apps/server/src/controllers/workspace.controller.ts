import type { FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { workspaceMembership, workspaceLeadScope, workspaceListingScope, workspaceConversationScope, WORKSPACE_READ_ALL } from '../lib/workspace.js';
import { buildLeadWhere, leadFilterSchema, opportunitySelect, summarizePeople, toOpportunity } from '../lib/crm-query.js';
import { SLA_OVERDUE_HOURS, computeSlaStatus } from '../lib/leads.js';
import { loadAttendanceMetrics } from '../lib/attendance-metrics.js';

const OPEN = { status: { notIn: ['WON', 'LOST'] } };

/**
 * Início: indicadores do período + blocos operacionais (novos sem resposta, sem responsável, SLA
 * vencido, próximas tarefas, visitas de hoje). Gestão começa na visão da equipe e pode alternar
 * para a própria carteira (`mine=true`); corretor sempre vê a própria carteira.
 */
export async function getWorkspace(request: FastifyRequest, reply: FastifyReply) {
  const member = await workspaceMembership(request);
  if (!member) return reply.status(403).send({ error: 'Vínculo ativo com uma imobiliária necessário.' });
  const parsed = z
    .object({ days: z.coerce.number().refine((n) => [7, 30, 90].includes(n)).default(30), mine: z.enum(['true', 'false']).optional() })
    .safeParse(request.query);
  if (!parsed.success) return reply.status(400).send({ error: 'Período inválido.' });
  const days = parsed.data.days;
  const broad = WORKSPACE_READ_ALL.includes(member.role);
  const mine = !broad || parsed.data.mine === 'true';
  const since = new Date(Date.now() - days * 86400000);
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
  const endOfDay = new Date(startOfDay.getTime() + 86400000);
  const scope: Prisma.LeadWhereInput = mine
    ? { organizationId: member.organizationId, assignments: { some: { brokerId: member.id, unassignedAt: null } } }
    : workspaceLeadScope(member);
  const listingScope = workspaceListingScope(member);
  const overdueCut = new Date(Date.now() - SLA_OVERDUE_HOURS * 3_600_000);
  const leadCard = { id: true, status: true, createdAt: true, user: { select: { name: true } }, listing: { select: { name: true } } } as const;

  const listingCard = { id: true, name: true, status: true, viewCount: true, _count: { select: { leads: true } } } as const;
  const [published, topListings, topContactListings, visits, seasonCount, upcomingBookings, newNoResponse, newNoResponseCount, unassigned, unassignedCount, overdue, overdueCount, tasks, visitsToday] = await Promise.all([
    // Contagem e rankings no banco (antes: todos os imóveis da imobiliária vinham para a memória).
    prisma.listing.count({ where: { ...listingScope, status: 'APPROVED' } }),
    prisma.listing.findMany({ where: listingScope, select: listingCard, orderBy: [{ viewCount: 'desc' }, { id: 'asc' }], take: 5 }),
    prisma.listing.findMany({ where: listingScope, select: listingCard, orderBy: [{ leads: { _count: 'desc' } }, { id: 'asc' }], take: 5 }),
    prisma.visit.findMany({ where: { lead: scope, scheduledAt: { gte: new Date() }, status: { in: ['SCHEDULED', 'CONFIRMED'] } }, include: { lead: { select: { id: true, user: { select: { name: true } }, listing: { select: { name: true } } } } }, orderBy: { scheduledAt: 'asc' }, take: 8 }),
    prisma.listing.count({ where: { organizationId: member.organizationId, operationType: 'DAILY_RENT' } }),
    prisma.booking.findMany({
      where: {
        listing: { organizationId: member.organizationId, operationType: 'DAILY_RENT' },
        ...(mine ? { lead: scope } : {}),
        startDate: { gte: today }, status: { in: ['PENDING', 'CONFIRMED'] },
      },
      select: { id: true, startDate: true, status: true, user: { select: { name: true } }, listing: { select: { name: true } } }, orderBy: { startDate: 'asc' }, take: 5,
    }),
    prisma.lead.findMany({ where: { ...scope, status: 'NEW', assignments: { some: { unassignedAt: null, firstContactAt: null } } }, select: leadCard, orderBy: { createdAt: 'asc' }, take: 6 }),
    prisma.lead.count({ where: { ...scope, status: 'NEW', assignments: { some: { unassignedAt: null, firstContactAt: null } } } }),
    mine ? Promise.resolve([]) : prisma.lead.findMany({ where: { ...scope, ...OPEN, assignments: { none: { unassignedAt: null } } }, select: leadCard, orderBy: { createdAt: 'asc' }, take: 6 }),
    mine ? Promise.resolve(0) : prisma.lead.count({ where: { ...scope, ...OPEN, assignments: { none: { unassignedAt: null } } } }),
    prisma.lead.findMany({ where: { ...scope, ...OPEN, assignments: { some: { unassignedAt: null, firstContactAt: null, assignedAt: { lte: overdueCut } } } }, select: leadCard, orderBy: { createdAt: 'asc' }, take: 6 }),
    prisma.lead.count({ where: { ...scope, ...OPEN, assignments: { some: { unassignedAt: null, firstContactAt: null, assignedAt: { lte: overdueCut } } } } }),
    prisma.leadTask.findMany({
      where: {
        completedAt: null,
        lead: { ...scope, ...OPEN },
        ...(mine ? { OR: [{ assigneeId: member.id }, { assigneeId: null, memberId: member.id }, { assigneeId: null, lead: { assignments: { some: { brokerId: member.id, unassignedAt: null } } } }] } : {}),
      },
      select: { id: true, title: true, dueAt: true, lead: { select: { id: true, user: { select: { name: true } }, listing: { select: { name: true } } } } },
      orderBy: [{ dueAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
      take: 6,
    }),
    prisma.visit.findMany({
      where: { lead: scope, scheduledAt: { gte: startOfDay, lt: endOfDay }, status: { in: ['SCHEDULED', 'CONFIRMED'] }, ...(mine ? { brokerId: member.id } : {}) },
      include: { lead: { select: { id: true, user: { select: { name: true } }, listing: { select: { name: true } } } } },
      orderBy: { scheduledAt: 'asc' },
    }),
  ]);
  const pendingWhere = { ...scope, ...OPEN, OR: [{ status: 'NEW' }, { assignments: { none: { unassignedAt: null } } }] };
  const [pending, pendingCount, anyLead, cohort] = await Promise.all([
    prisma.lead.findMany({ where: pendingWhere, select: { id: true, status: true, user: { select: { name: true } }, listing: { select: { name: true } } }, orderBy: { createdAt: 'asc' }, take: 8 }),
    prisma.lead.count({ where: pendingWhere }),
    // Distingue "já respondi todos" de "nunca chegou nenhum" no texto do painel vazio.
    prisma.lead.findFirst({ where: scope, select: { id: true } }),
    // Intenção × atendimento: clique sozinho no WhatsApp não conta como oportunidade.
    loadAttendanceMetrics(scope, since),
  ]);
  const attendance = cohort.metrics;
  const trend: Record<string, number> = {};
  for (const lead of cohort.opportunities) { const key = lead.createdAt.toISOString().slice(0, 10); trend[key] = (trend[key] ?? 0) + 1; }

  return reply.send({
    days, since, scope: mine ? 'assigned' : 'organization', canSwitchScope: broad,
    // newLeads = oportunidades reais (sem os cliques que não viraram conversa/contato/proposta).
    newLeads: attendance.opportunities, uniqueContacts: new Set(cohort.opportunities.map((lead) => lead.userId)).size,
    pendingCount, contactedRate: attendance.opportunities ? attendance.responded / attendance.opportunities : null,
    attendance, hasLeads: !!anyLead,
    published, topListings, topContactListings,
    pending, visits, trend, upcomingBookings, hasSeason: seasonCount > 0,
    blocks: {
      newNoResponse: { count: newNoResponseCount, items: newNoResponse },
      unassigned: { count: unassignedCount, items: unassigned },
      overdue: { count: overdueCount, items: overdue },
      tasks: { items: tasks },
      visitsToday: { count: visitsToday.length, items: visitsToday },
    },
  });
}

// ─── CONTATOS ────────────────────────────────────────────────────────────────────────────────

const CONTACTS_PAGE = 50;
const contactsQuery = leadFilterSchema.extend({
  view: z.enum(['people', 'opportunities']).default('people'),
  sort: z.enum(['activity', 'name', 'created', 'nextAction', 'waiting']).default('activity'),
  page: z.coerce.number().int().positive().default(1),
});

/**
 * Contatos como base histórica: visão Pessoas (uma linha por `userId`, com as oportunidades que
 * atendem ao filtro) e visão Oportunidades (uma linha por `leadId`, que precisa atender a todos os
 * filtros). Escopo do papel aplicado antes de filtrar/contar. Totais de pessoas e de
 * oportunidades sempre separados. Identidade só por `userId` — nomes/telefones iguais não fundem.
 */
export async function getWorkspaceContacts(request: FastifyRequest, reply: FastifyReply) {
  const member = await workspaceMembership(request);
  if (!member) return reply.status(403).send({ error: 'Vínculo ativo necessário.' });
  const parsed = contactsQuery.safeParse(request.query);
  if (!parsed.success) return reply.status(400).send({ error: 'Filtros inválidos.' });
  const { view, sort, page, ...filters } = parsed.data;
  const where = await buildLeadWhere(member, filters);
  const select = opportunitySelect(member.userId);
  const skip = (page - 1) * CONTACTS_PAGE;

  const scope = workspaceLeadScope(member);
  // `baseTotal` = oportunidades autorizadas sem nenhum filtro: diferencia "base vazia" de
  // "nenhum resultado para o recorte" sem depender de quais parâmetros a tela mandou.
  // Totais: o de pessoas só precisa dos ids distintos (sem agregados); a página de pessoas vem
  // agregada, ordenada e cortada no banco (ver mais abaixo).
  const [opportunityTotal, peopleIds, baseTotal] = await Promise.all([
    prisma.lead.count({ where }),
    prisma.lead.groupBy({ by: ['userId'], where }),
    prisma.lead.count({ where: scope }),
  ]);
  const peopleTotal = peopleIds.length;

  if (view === 'opportunities') {
    let rows;
    if (sort === 'nextAction' || sort === 'waiting') {
      // Ordenações derivadas calculadas no banco: só os ids do filtro saem do Prisma; a chave
      // (próximo compromisso / há quanto tempo espera), a ordem e o corte da página ficam no SQL.
      const pageIds = await derivedSortPage(where, sort, skip, CONTACTS_PAGE);
      const fetched = await prisma.lead.findMany({ where: { id: { in: pageIds } }, select });
      const byId = new Map(fetched.map((row) => [row.id, row]));
      rows = pageIds.flatMap((id) => byId.get(id) ?? []);
    } else {
      const orderBy: Prisma.LeadOrderByWithRelationInput[] =
        sort === 'name' ? [{ user: { name: 'asc' } }, { id: 'asc' }]
          : sort === 'created' ? [{ createdAt: 'desc' }, { id: 'asc' }]
            : [{ lastActivityAt: 'desc' }, { id: 'asc' }];
      rows = await prisma.lead.findMany({ where, select, orderBy, skip, take: CONTACTS_PAGE });
    }
    return reply.send({ view, sort, page, limit: CONTACTS_PAGE, peopleTotal, opportunityTotal, baseTotal, total: opportunityTotal, items: rows.map(toOpportunity) });
  }

  // Visão Pessoas: agrupa por cliente, ordena e pagina no banco (desempate por id = página estável).
  let pageUserIds: string[];
  if (sort === 'name') {
    const users = await prisma.user.findMany({
      where: { id: { in: peopleIds.map((g) => g.userId) } },
      select: { id: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip, take: CONTACTS_PAGE,
    });
    pageUserIds = users.map((u) => u.id);
  } else {
    const page = await prisma.lead.groupBy({
      by: ['userId'], where,
      orderBy: [sort === 'created' ? { _min: { createdAt: 'desc' } } : { _max: { lastActivityAt: 'desc' } }, { userId: 'asc' }],
      skip, take: CONTACTS_PAGE,
    });
    pageUserIds = page.map((g) => g.userId);
  }
  const peopleGroups = pageUserIds.length
    ? await prisma.lead.groupBy({ by: ['userId'], where: { AND: [where, { userId: { in: pageUserIds } }] }, _max: { lastActivityAt: true }, _min: { createdAt: true }, _count: { _all: true } })
    : [];

  // Resumo por pessoa (imóvel principal, "+N", abertas) sempre sobre o ESCOPO do papel — nunca
  // sobre todas as oportunidades da pessoa na imobiliária.
  const [users, matched, visibleRows] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: pageUserIds } }, select: { id: true, name: true, email: true, phone: true } }),
    prisma.lead.findMany({ where: { AND: [where, { userId: { in: pageUserIds } }] }, select, orderBy: [{ lastActivityAt: 'desc' }, { id: 'asc' }] }),
    prisma.lead.findMany({
      where: { AND: [scope, { userId: { in: pageUserIds } }] },
      select: { id: true, userId: true, status: true, lastActivityAt: true, listing: { select: { id: true, name: true } } },
    }),
  ]);
  const summaries = summarizePeople(visibleRows, pageUserIds);
  const items = pageUserIds.flatMap((id) => {
    const user = users.find((u) => u.id === id);
    const group = peopleGroups.find((g) => g.userId === id);
    const summary = summaries.get(id);
    if (!user || !group || !summary) return [];
    return [{
      ...user,
      lastActivityAt: group._max.lastActivityAt,
      firstEntryAt: group._min.createdAt,
      visibleOpportunities: summary.visibleOpportunities,
      openOpportunities: summary.openOpportunities,
      matchedOpportunities: group._count._all,
      primaryListing: summary.primaryListing,
      otherOpportunities: summary.otherOpportunities,
      stages: summary.stages,
      opportunities: matched.filter((row) => row.userId === id).map(toOpportunity),
    }];
  });
  return reply.send({ view, sort, page, limit: CONTACTS_PAGE, peopleTotal, opportunityTotal, baseTotal, total: peopleTotal, items });
}

/**
 * Página de oportunidades nas ordenações derivadas, calculada no PostgreSQL.
 * - `waiting`: sem primeiro contato primeiro, esperando há mais tempo (atribuição → fila → entrada);
 *   já respondidas vão para o fim.
 * - `nextAction`: próximo compromisso (tarefa aberta com prazo ou visita futura); sem nenhum, no fim.
 * Desempate por id: a mesma consulta devolve sempre a mesma página.
 */
async function derivedSortPage(where: Prisma.LeadWhereInput, sort: 'waiting' | 'nextAction', skip: number, take: number): Promise<string[]> {
  const ids = (await prisma.lead.findMany({ where, select: { id: true } })).map((l) => l.id);
  if (ids.length === 0) return [];
  // Agregação de uma vez (GROUP BY / DISTINCT ON sobre o recorte), não uma subconsulta por linha.
  const rows = sort === 'waiting'
    ? await prisma.$queryRaw<{ id: string }[]>`
        WITH ids AS (SELECT unnest(${ids}::text[]) AS id),
        a AS (
          SELECT DISTINCT ON (a."leadId") a."leadId", a."assignedAt", a."firstContactAt"
          FROM "LeadAssignment" a JOIN ids ON ids.id = a."leadId"
          WHERE a."unassignedAt" IS NULL
          ORDER BY a."leadId", a."assignedAt" DESC
        )
        SELECT l.id FROM "Lead" l JOIN ids ON ids.id = l.id LEFT JOIN a ON a."leadId" = l.id
        ORDER BY (a."firstContactAt" IS NOT NULL), COALESCE(a."assignedAt", l."queuedAt", l."createdAt") ASC, l.id ASC
        OFFSET ${skip} LIMIT ${take}`
    : await prisma.$queryRaw<{ id: string }[]>`
        WITH ids AS (SELECT unnest(${ids}::text[]) AS id),
        t AS (
          SELECT t."leadId", MIN(t."dueAt") AS due FROM "LeadTask" t JOIN ids ON ids.id = t."leadId"
          WHERE t."completedAt" IS NULL AND t."dueAt" IS NOT NULL GROUP BY t."leadId"
        ),
        v AS (
          SELECT v."leadId", MIN(v."scheduledAt") AS at FROM "Visit" v JOIN ids ON ids.id = v."leadId"
          WHERE v."scheduledAt" >= now() AND v.status IN ('SCHEDULED', 'CONFIRMED') GROUP BY v."leadId"
        )
        SELECT ids.id FROM ids LEFT JOIN t ON t."leadId" = ids.id LEFT JOIN v ON v."leadId" = ids.id
        ORDER BY LEAST(t.due, v.at) ASC NULLS LAST, ids.id ASC
        OFFSET ${skip} LIMIT ${take}`;
  return rows.map((r) => r.id);
}

/** Ficha do contato: todas as oportunidades autorizadas da pessoa. Sem nenhuma visível → 404. */
export async function getWorkspaceContact(request: FastifyRequest, reply: FastifyReply) {
  const member = await workspaceMembership(request);
  if (!member) return reply.status(403).send({ error: 'Vínculo ativo necessário.' });
  const { userId } = request.params as { userId: string };
  const leads = await prisma.lead.findMany({
    where: { AND: [workspaceLeadScope(member), { userId }] },
    select: opportunitySelect(member.userId),
    orderBy: [{ lastActivityAt: 'desc' }, { id: 'asc' }],
  });
  if (!leads.length) return reply.status(404).send({ error: 'Contato não encontrado.' });
  const [user, entries] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true, phone: true, avatar: true, createdAt: true } }),
    prisma.leadEntry.findMany({ where: { leadId: { in: leads.map((l) => l.id) } }, orderBy: { createdAt: 'desc' }, take: 30, select: { id: true, leadId: true, source: true, kind: true, createdAt: true, note: true } }),
  ]);
  const opportunities = leads.map(toOpportunity);
  return reply.send({
    contact: user,
    opportunities,
    entries,
    lastActivityAt: opportunities[0]?.lastActivityAt ?? null,
    canMutate: member.role !== 'ASSISTANT',
  });
}

export async function getWorkspaceMessages(request: FastifyRequest, reply: FastifyReply) {
  const member = await workspaceMembership(request);
  if (!member) return reply.status(403).send({ error: 'Vínculo ativo necessário.' });
  const items = await prisma.conversation.findMany({
    where: workspaceConversationScope(member),
    select: {
      id: true, isClosed: true, property: { select: { name: true } },
      lead: { select: { id: true, status: true, user: { select: { name: true } }, assignments: { where: { unassignedAt: null }, select: { assignedAt: true, firstContactAt: true } } } },
      messages: { orderBy: { createdAt: 'desc' }, take: 1, select: { content: true, createdAt: true } },
    },
    orderBy: { updatedAt: 'desc' }, take: 100,
  });
  return reply.send(items.map((item) => ({
    ...item,
    lead: item.lead ? { id: item.lead.id, status: item.lead.status, user: item.lead.user, slaStatus: computeSlaStatus(item.lead.assignments?.[0], item.lead.status) } : null,
  })));
}

export async function getWorkspaceBookings(request: FastifyRequest, reply: FastifyReply) {
  const member = await workspaceMembership(request);
  if (!member) return reply.status(403).send({ error: 'Vínculo ativo necessário.' });
  const parsed = z.object({ page: z.coerce.number().int().positive().default(1), search: z.string().max(120).default('') }).safeParse(request.query);
  if (!parsed.success) return reply.status(400).send({ error: 'Filtros inválidos.' });
  const { page, search } = parsed.data;
  const scope = workspaceLeadScope(member);
  const where = { listing: { organizationId: member.organizationId, operationType: 'DAILY_RENT' },
    ...(!WORKSPACE_READ_ALL.includes(member.role) ? { lead: scope } : {}),
    ...(search ? { OR: [{ user: { name: { contains: search, mode: 'insensitive' as const } } }, { listing: { name: { contains: search, mode: 'insensitive' as const } } }] } : {}),
  };
  const [total, bookings] = await prisma.$transaction([
    prisma.booking.count({ where }), prisma.booking.findMany({ where, skip: (page - 1) * 20, take: 20, orderBy: { startDate: 'desc' },
      include: { listing: { select: { id: true, name: true, price: true, images: { take: 1, orderBy: { order: 'asc' } } } }, user: { select: { name: true, avatar: true, email: true, phone: true } }, changes: { where: { status: 'PENDING' }, take: 1 } } }),
  ]);
  return reply.send({ total, page, totalPages: Math.max(1, Math.ceil(total / 20)), bookings: bookings.map(({ changes, ...booking }) => ({ ...booking, pendingChange: changes[0] ?? null, price: booking.price ?? booking.listing.price, listing: { ...booking.listing, image: booking.listing.images[0]?.url ?? null } })) });
}
