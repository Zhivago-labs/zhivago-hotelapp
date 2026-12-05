import type { FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { workspaceMembership, workspaceLeadScope, WORKSPACE_READ_ALL } from '../lib/workspace.js';
import { computeSlaStatus, leadEligibilityProblem, LEAD_MANAGE_ROLES } from '../lib/leads.js';

/**
 * Fila "Precisa de mim" (P1 · Um lugar para decidir e agir): o que pede ação agora, em quatro
 * blocos, do mais urgente ao menos — cliente esperando resposta (última mensagem é dele), nova
 * oportunidade sem primeiro contato (com o prazo de resposta), oportunidade sem responsável, e o
 * que vence hoje (tarefas, visitas e retornos de contatos de fora do site). Cada item leva à
 * conversa e/ou à ficha. Contatos (histórico), Conversas (responder) e Funil (gestão) continuam.
 *
 * Escopo: "minha" (padrão) = o que está comigo; a gestão pode ver a "equipe" (tudo da imobiliária,
 * com o responsável de cada item). Sem responsável aparece para quem pode decidir (gestão) ou pegar
 * (quem recebe oportunidades).
 */

const SECTION_LIMIT = 50;
const OPEN_LEAD = { status: { notIn: ['WON', 'LOST'] } };
const MESSAGE_LABELS: Record<string, string> = {
  BOOKING_REQUEST: 'Pedido de reserva',
  NEGOTIATION_ROUND: 'Proposta de negociação',
};

type Item = {
  id: string;
  kind: 'WAITING' | 'FIRST_CONTACT' | 'UNASSIGNED' | 'TASK' | 'VISIT' | 'EXTERNAL';
  name: string;
  listing: string | null;
  detail: string | null;
  at: string;
  overdue: boolean;
  sla: string | null;
  leadId: string | null;
  conversationId: string | null;
  externalContactId: string | null;
  responsible: string | null;
};

/** Fim do dia de hoje no horário de Brasília (a imobiliária opera nele; o servidor roda em UTC). */
function endOfBrasiliaDay(now = new Date()): Date {
  const day = new Date(now.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
  return new Date(`${day}T23:59:59.999-03:00`);
}
function startOfBrasiliaDay(now = new Date()): Date {
  const day = new Date(now.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
  return new Date(`${day}T00:00:00.000-03:00`);
}

const snippet = (content: string, type: string) =>
  type === 'TEXT' ? (content.length > 140 ? `${content.slice(0, 140)}…` : content) : MESSAGE_LABELS[type] ?? 'Mensagem do sistema';

export async function getActionQueue(request: FastifyRequest, reply: FastifyReply) {
  const member = await workspaceMembership(request);
  if (!member) return reply.status(403).send({ error: 'Vínculo ativo com uma imobiliária necessário.' });
  const parsed = z.object({ scope: z.enum(['mine', 'team']).optional() }).safeParse(request.query);
  if (!parsed.success) return reply.status(400).send({ error: 'Escopo inválido.' });

  const broad = WORKSPACE_READ_ALL.includes(member.role);
  // Assistente não tem carteira própria: vê a equipe (só leitura).
  const team = member.role === 'ASSISTANT' || (broad && parsed.data.scope === 'team');
  const isManager = (LEAD_MANAGE_ROLES as readonly string[]).includes(member.role);
  const canClaim = leadEligibilityProblem(member, member.organizationId) === null;
  const showUnassigned = team || isManager || canClaim;
  const now = new Date();
  const endToday = endOfBrasiliaDay(now);

  const mineAssignment = { some: { brokerId: member.id, unassignedAt: null } };
  const scope: Prisma.LeadWhereInput = team ? workspaceLeadScope(member) : { organizationId: member.organizationId, assignments: mineAssignment };
  const leadSelect = {
    id: true,
    user: { select: { name: true } },
    listing: { select: { name: true } },
    entries: { orderBy: { createdAt: 'asc' }, take: 1, select: { kind: true } },
    assignments: { where: { unassignedAt: null }, select: { assignedAt: true, firstContactAt: true, broker: { select: { user: { select: { name: true } } } } } },
  } as const;

  // 1) Cliente esperando resposta: última mensagem da conversa (aberta) é do próprio cliente.
  const waitingRows = await prisma.$queryRaw<{ conversationId: string; leadId: string; at: Date; content: string; type: string; total: bigint }[]>`
    SELECT c."id" AS "conversationId", l."id" AS "leadId", last."createdAt" AS "at", last."content", last."type",
           COUNT(*) OVER () AS "total"
    FROM "Conversation" c
    JOIN "Lead" l ON l."id" = c."leadId"
    JOIN LATERAL (
      SELECT m."senderId", m."createdAt", m."content", m."type" FROM "Message" m
      WHERE m."conversationId" = c."id" ORDER BY m."createdAt" DESC LIMIT 1
    ) last ON true
    WHERE l."organizationId" = ${member.organizationId}
      AND c."isClosed" = false
      AND l."status" NOT IN ('WON', 'LOST')
      AND last."senderId" = l."userId"
      AND (${team} OR EXISTS (
        SELECT 1 FROM "LeadAssignment" a WHERE a."leadId" = l."id" AND a."unassignedAt" IS NULL AND a."brokerId" = ${member.id}
      ))
    ORDER BY last."createdAt" ASC
    LIMIT ${SECTION_LIMIT}
  `;
  // Uma linha por oportunidade (a conversa mais antiga esperando).
  const waitingByLead = new Map<string, (typeof waitingRows)[number]>();
  for (const row of waitingRows) if (!waitingByLead.has(row.leadId)) waitingByLead.set(row.leadId, row);
  const waitingLeads = await prisma.lead.findMany({ where: { id: { in: [...waitingByLead.keys()] } }, select: leadSelect });
  const leadById = new Map(waitingLeads.map((l) => [l.id, l]));

  const firstContactWhere: Prisma.LeadWhereInput = {
    ...scope,
    ...OPEN_LEAD,
    assignments: { some: { unassignedAt: null, firstContactAt: null, ...(team ? {} : { brokerId: member.id }) } },
  };
  const unassignedWhere: Prisma.LeadWhereInput = { organizationId: member.organizationId, ...OPEN_LEAD, assignments: { none: { unassignedAt: null } } };
  const taskMine: Prisma.LeadTaskWhereInput = team ? {} : {
    OR: [{ assigneeId: member.id }, { assigneeId: null, memberId: member.id }, { assigneeId: null, lead: { assignments: mineAssignment } }],
  };
  const taskWhere: Prisma.LeadTaskWhereInput = { completedAt: null, dueAt: { lte: endToday }, lead: { ...scope, ...OPEN_LEAD }, ...taskMine };
  const visitWhere: Prisma.VisitWhereInput = {
    lead: scope,
    scheduledAt: { gte: startOfBrasiliaDay(now), lte: endToday },
    status: { in: ['SCHEDULED', 'CONFIRMED'] },
    ...(team ? {} : { brokerId: member.id }),
  };
  const externalWhere: Prisma.ExternalContactWhereInput = {
    organizationId: member.organizationId,
    status: 'OPEN',
    nextStepAt: { lte: endToday },
    ...(team ? {} : { responsibleId: member.id }),
  };

  const [firstContact, firstContactCount, unassigned, unassignedCount, tasks, taskCount, visits, externals, externalCount] = await Promise.all([
    prisma.lead.findMany({ where: firstContactWhere, select: leadSelect, orderBy: { createdAt: 'asc' }, take: SECTION_LIMIT }),
    prisma.lead.count({ where: firstContactWhere }),
    showUnassigned ? prisma.lead.findMany({ where: unassignedWhere, select: { ...leadSelect, queuedAt: true, createdAt: true }, orderBy: { createdAt: 'asc' }, take: SECTION_LIMIT }) : Promise.resolve([]),
    showUnassigned ? prisma.lead.count({ where: unassignedWhere }) : Promise.resolve(0),
    prisma.leadTask.findMany({
      where: taskWhere,
      select: { id: true, title: true, dueAt: true, assignee: { select: { user: { select: { name: true } } } }, member: { select: { user: { select: { name: true } } } }, lead: { select: leadSelect } },
      orderBy: { dueAt: 'asc' },
      take: SECTION_LIMIT,
    }),
    prisma.leadTask.count({ where: taskWhere }),
    prisma.visit.findMany({
      where: visitWhere,
      select: { id: true, scheduledAt: true, broker: { select: { user: { select: { name: true } } } }, lead: { select: leadSelect } },
      orderBy: { scheduledAt: 'asc' },
    }),
    prisma.externalContact.findMany({
      where: externalWhere,
      select: { id: true, name: true, nextStep: true, nextStepAt: true, interest: true, listing: { select: { name: true } }, responsible: { select: { user: { select: { name: true } } } } },
      orderBy: { nextStepAt: 'asc' },
      take: SECTION_LIMIT,
    }),
    prisma.externalContact.count({ where: externalWhere }),
  ]);

  // Entrou por clique no WhatsApp: a conversa pode ter acontecido fora do Zhivago.
  const CLICK_HINT = 'Chegou por clique no WhatsApp — se já conversaram por lá, registre o contato';
  const clickHint = (lead: { entries: { kind: string }[] }) => (lead.entries[0]?.kind === 'INTENT' ? CLICK_HINT : null);
  const responsibleOf = (lead: { assignments: { broker: { user: { name: string } } }[] }) => lead.assignments[0]?.broker.user.name ?? null;
  const slaOf = (lead: { assignments: { assignedAt: Date; firstContactAt: Date | null }[] }) => {
    const a = lead.assignments[0];
    return a && !a.firstContactAt ? computeSlaStatus(a, 'NEW') : null;
  };

  const waiting: Item[] = [...waitingByLead.values()].flatMap((row) => {
    const lead = leadById.get(row.leadId);
    if (!lead) return [];
    return [{
      // Assistente não lê as conversas: vê que o cliente espera, sem o texto da mensagem.
      id: `w-${row.conversationId}`, kind: 'WAITING', name: lead.user.name, listing: lead.listing.name,
      detail: member.role === 'ASSISTANT' ? 'Mensagem do cliente' : snippet(row.content, row.type),
      at: row.at.toISOString(), overdue: now.getTime() - row.at.getTime() > 4 * 3_600_000, sla: slaOf(lead),
      leadId: lead.id, conversationId: row.conversationId, externalContactId: null, responsible: responsibleOf(lead),
    }];
  });
  // Quem já está em "esperando resposta" não se repete em "sem primeiro contato".
  const firstContactItems: Item[] = firstContact.filter((l) => !waitingByLead.has(l.id)).map((lead) => {
    const assignedAt = lead.assignments[0]?.assignedAt ?? now;
    const sla = slaOf(lead);
    return {
      id: `f-${lead.id}`, kind: 'FIRST_CONTACT', name: lead.user.name, listing: lead.listing.name, detail: clickHint(lead),
      at: assignedAt.toISOString(), overdue: sla === 'OVERDUE', sla,
      leadId: lead.id, conversationId: null, externalContactId: null, responsible: responsibleOf(lead),
    };
  });
  const unassignedItems: Item[] = unassigned.map((lead) => ({
    id: `u-${lead.id}`, kind: 'UNASSIGNED', name: lead.user.name, listing: lead.listing.name, detail: clickHint(lead),
    at: (lead.queuedAt ?? lead.createdAt).toISOString(), overdue: false, sla: null,
    leadId: lead.id, conversationId: null, externalContactId: null, responsible: null,
  }));
  const today: Item[] = [
    ...tasks.map((t) => ({
      id: `t-${t.id}`, kind: 'TASK' as const, name: t.lead.user.name, listing: t.lead.listing.name, detail: t.title,
      at: t.dueAt!.toISOString(), overdue: t.dueAt!.getTime() < now.getTime(), sla: null,
      leadId: t.lead.id, conversationId: null, externalContactId: null, responsible: t.assignee?.user.name ?? t.member.user.name,
    })),
    ...visits.map((v) => ({
      id: `v-${v.id}`, kind: 'VISIT' as const, name: v.lead.user.name, listing: v.lead.listing.name, detail: 'Visita',
      at: v.scheduledAt.toISOString(), overdue: false, sla: null,
      leadId: v.lead.id, conversationId: null, externalContactId: null, responsible: v.broker.user.name,
    })),
    ...externals.map((c) => ({
      id: `e-${c.id}`, kind: 'EXTERNAL' as const, name: c.name, listing: c.listing?.name ?? c.interest ?? null, detail: c.nextStep ?? 'Retomar contato',
      at: c.nextStepAt!.toISOString(), overdue: c.nextStepAt!.getTime() < now.getTime(), sla: null,
      leadId: null, conversationId: null, externalContactId: c.id, responsible: c.responsible?.user.name ?? null,
    })),
  ].sort((a, b) => a.at.localeCompare(b.at));

  // Até o limite, conta exata por oportunidade; acima dele, o total de conversas esperando.
  const waitingCount = waitingRows.length < SECTION_LIMIT ? waiting.length : Number(waitingRows[0]?.total ?? 0);
  const sections = {
    waiting: { count: waitingCount, items: waiting },
    firstContact: { count: firstContactCount - (firstContact.length - firstContactItems.length), items: firstContactItems },
    unassigned: { count: unassignedCount, items: unassignedItems, visible: showUnassigned },
    today: { count: taskCount + visits.length + externalCount, items: today },
  };
  return reply.send({
    scope: team ? 'team' : 'mine',
    canSwitchScope: broad && member.role !== 'ASSISTANT',
    canClaim,
    sections,
    total: sections.waiting.count + sections.firstContact.count + sections.unassigned.count + sections.today.count,
    generatedAt: now.toISOString(),
  });
}
