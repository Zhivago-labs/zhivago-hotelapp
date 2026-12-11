import type { FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { OrganizationMember, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { workspaceMembership, WORKSPACE_READ_ALL } from '../lib/workspace.js';
import { ensureLeadDetailed, LEAD_MANAGE_ROLES, TEAM_ENTRY_SOURCES } from '../lib/leads.js';
import { canLookupCustomers, findCustomerAccount, LOOKUP_UNVERIFIED_ERROR, maskEmail, maskPhone } from '../lib/customer-lookup.js';

/**
 * Contatos de fora do site (P1 · CRM para quem atende fora do site). A equipe registra quem chegou
 * por telefone, WhatsApp, plantão ou indicação sem exigir conta do cliente nem imóvel: nome, um meio
 * de contato, canal, interesse e próximo passo. Depois, "vincular" acha a conta existente, mostra
 * quem é para a equipe confirmar e só então vira oportunidade (Lead) no imóvel escolhido.
 *
 * Quem vê: gestão e assistente veem todos da imobiliária; corretor vê os que registrou ou de que é
 * responsável. Quem altera: todos menos assistente (corretor, só os seus). Trocar o responsável é
 * da gestão.
 */

const STATUSES = ['OPEN', 'LINKED', 'ARCHIVED'] as const;
const PAGE_SIZE = 25;

const INCLUDE = {
  listing: { select: { id: true, name: true } },
  responsible: { select: { id: true, user: { select: { name: true } } } },
  createdBy: { select: { id: true, user: { select: { name: true } } } },
  // Veio de uma ficha de interesse preenchida pelo próprio cliente.
  interestForm: { select: { id: true, submittedAt: true } },
} satisfies Prisma.ExternalContactInclude;

const isManager = (m: OrganizationMember) => (LEAD_MANAGE_ROLES as readonly string[]).includes(m.role);

function visibleScope(m: OrganizationMember): Prisma.ExternalContactWhereInput {
  return {
    organizationId: m.organizationId,
    ...(WORKSPACE_READ_ALL.includes(m.role) ? {} : { OR: [{ responsibleId: m.id }, { createdById: m.id }] }),
  };
}

function canEdit(m: OrganizationMember, c: { responsibleId: string | null; createdById: string | null }) {
  if (m.role === 'ASSISTANT') return false;
  return WORKSPACE_READ_ALL.includes(m.role) || c.responsibleId === m.id || c.createdById === m.id;
}

const optionalText = (max: number) =>
  z.string().trim().max(max).optional().nullable().transform((v) => (v ? v : null));

const baseFields = {
  name: z.string().trim().min(2, 'Informe o nome do contato.').max(120),
  phone: optionalText(30),
  email: z.string().trim().max(160).optional().nullable().transform((v) => (v ? v : null))
    .refine((v) => !v || z.string().email().safeParse(v).success, 'E-mail inválido.'),
  channel: z.enum(TEAM_ENTRY_SOURCES),
  interest: optionalText(500),
  note: optionalText(1000),
  listingId: optionalText(64),
  nextStep: optionalText(200),
  nextStepAt: z.coerce.date().optional().nullable(),
  responsibleId: optionalText(64),
};

async function validListing(listingId: string | null | undefined, organizationId: string) {
  if (!listingId) return true;
  const listing = await prisma.listing.findUnique({ where: { id: listingId }, select: { organizationId: true } });
  return listing?.organizationId === organizationId;
}

async function validResponsible(memberId: string | null | undefined, organizationId: string) {
  if (!memberId) return true;
  const member = await prisma.organizationMember.findUnique({ where: { id: memberId }, select: { organizationId: true, status: true, role: true } });
  return !!member && member.organizationId === organizationId && member.status === 'ACTIVE' && member.role !== 'ASSISTANT';
}

function serialize<T extends { responsibleId: string | null; createdById: string | null }>(c: T, viewer: OrganizationMember) {
  return { ...c, canEdit: canEdit(viewer, c) };
}

export async function listExternalContacts(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const member = await workspaceMembership(request);
  if (!member) return reply.status(403).send({ error: 'Sem acesso à imobiliária.' });
  const q = request.query as { status?: string; search?: string; page?: string };
  const status = (STATUSES as readonly string[]).includes(q.status ?? '') ? q.status! : 'OPEN';
  const page = Math.max(1, Math.floor(Number(q.page) || 1));
  const search = q.search?.trim().slice(0, 120);
  const digits = search?.replace(/\D/g, '') ?? '';

  const scope = visibleScope(member);
  const where: Prisma.ExternalContactWhereInput = {
    AND: [
      scope,
      { status },
      ...(search
        ? [{
            OR: [
              { name: { contains: search, mode: 'insensitive' as const } },
              { email: { contains: search, mode: 'insensitive' as const } },
              { interest: { contains: search, mode: 'insensitive' as const } },
              { phone: { contains: search } },
              ...(digits.length >= 3 && digits !== search ? [{ phone: { contains: digits } }] : []),
            ],
          }]
        : []),
    ],
  };
  // Abertos: o próximo passo mais urgente primeiro (sem data por último); demais: mais recentes.
  const orderBy: Prisma.ExternalContactOrderByWithRelationInput[] = status === 'OPEN'
    ? [{ nextStepAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'desc' }]
    : [{ updatedAt: 'desc' }];

  const [items, total, counts] = await Promise.all([
    prisma.externalContact.findMany({ where, include: INCLUDE, orderBy, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
    prisma.externalContact.count({ where }),
    prisma.externalContact.groupBy({ by: ['status'], where: scope, _count: { _all: true } }),
  ]);
  const totals = Object.fromEntries(STATUSES.map((s) => [s, counts.find((c) => c.status === s)?._count._all ?? 0]));
  return reply.send({
    items: items.map((c) => serialize(c, member)),
    total,
    page,
    limit: PAGE_SIZE,
    totals,
    canCreate: member.role !== 'ASSISTANT',
    canChooseResponsible: isManager(member),
  });
}

export async function createExternalContact(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const member = await workspaceMembership(request);
  if (!member || member.role === 'ASSISTANT') return reply.status(403).send({ error: 'Sem permissão para registrar contatos.' });
  const parsed = z.object(baseFields)
    .refine((v) => v.phone || v.email, { message: 'Informe o telefone ou o e-mail do contato.' })
    .safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Dados inválidos.' });
  const data = parsed.data;

  if (!(await validListing(data.listingId, member.organizationId))) return reply.status(400).send({ error: 'Imóvel não encontrado na sua imobiliária.' });
  // Corretor fica responsável pelo que registra; a gestão pode indicar outra pessoa da equipe.
  const responsibleId = isManager(member) ? data.responsibleId ?? member.id : member.id;
  if (!(await validResponsible(responsibleId, member.organizationId))) return reply.status(400).send({ error: 'Escolha um integrante ativo da equipe como responsável.' });

  const contact = await prisma.externalContact.create({
    data: {
      organizationId: member.organizationId,
      name: data.name,
      phone: data.phone,
      email: data.email,
      channel: data.channel,
      interest: data.interest,
      note: data.note,
      listingId: data.listingId,
      nextStep: data.nextStep,
      nextStepAt: data.nextStepAt ?? null,
      responsibleId,
      createdById: member.id,
    },
    include: INCLUDE,
  });
  return reply.status(201).send(serialize(contact, member));
}

export async function updateExternalContact(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const member = await workspaceMembership(request);
  if (!member) return reply.status(403).send({ error: 'Sem acesso à imobiliária.' });
  const { id } = request.params as { id: string };
  const contact = await prisma.externalContact.findFirst({ where: { id, ...visibleScope(member) } });
  if (!contact) return reply.status(404).send({ error: 'Contato não encontrado.' });
  if (!canEdit(member, contact)) return reply.status(403).send({ error: 'Sem permissão para alterar este contato.' });
  if (contact.status === 'LINKED') return reply.status(409).send({ error: 'Este contato já virou oportunidade: continue pela ficha dela.' });

  const parsed = z.object({ ...baseFields, status: z.enum(['OPEN', 'ARCHIVED']).optional() }).partial()
    .safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Dados inválidos.' });
  const data = parsed.data;

  const phone = data.phone !== undefined ? data.phone : contact.phone;
  const email = data.email !== undefined ? data.email : contact.email;
  if (!phone && !email) return reply.status(400).send({ error: 'Informe o telefone ou o e-mail do contato.' });
  if (data.listingId !== undefined && !(await validListing(data.listingId, member.organizationId))) {
    return reply.status(400).send({ error: 'Imóvel não encontrado na sua imobiliária.' });
  }
  if (data.responsibleId !== undefined && data.responsibleId !== contact.responsibleId) {
    if (!isManager(member)) return reply.status(403).send({ error: 'Só a gestão troca o responsável.' });
    if (!data.responsibleId || !(await validResponsible(data.responsibleId, member.organizationId))) {
      return reply.status(400).send({ error: 'Escolha um integrante ativo da equipe como responsável.' });
    }
  }

  const { status, ...rest } = data;
  // Só o que veio no corpo muda (exactOptionalPropertyTypes: chaves ausentes não viram undefined).
  const fields = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as Prisma.ExternalContactUncheckedUpdateInput;
  const updated = await prisma.externalContact.update({
    where: { id },
    data: {
      ...fields,
      ...(status ? { status, archivedAt: status === 'ARCHIVED' ? new Date() : null } : {}),
    },
    include: INCLUDE,
  });
  return reply.send(serialize(updated, member));
}

const lookupSchema = z.object({
  email: z.string().trim().max(160).optional().nullable(),
  phone: z.string().trim().max(30).optional().nullable(),
});

async function loadForLink(request: FastifyRequest) {
  const member = await workspaceMembership(request);
  if (!member) return { error: { status: 403, error: 'Sem acesso à imobiliária.' } } as const;
  const { id } = request.params as { id: string };
  const contact = await prisma.externalContact.findFirst({ where: { id, ...visibleScope(member) } });
  if (!contact) return { error: { status: 404, error: 'Contato não encontrado.' } } as const;
  if (!canEdit(member, contact)) return { error: { status: 403, error: 'Sem permissão para vincular este contato.' } } as const;
  if (contact.status !== 'OPEN') return { error: { status: 409, error: contact.status === 'LINKED' ? 'Este contato já foi vinculado.' : 'Reative o contato arquivado antes de vincular.' } } as const;
  return { member, contact } as const;
}

/**
 * 1º passo do vínculo: procura a conta (pelo e-mail/telefone informado ou, sem informar, pelos do
 * próprio contato) e devolve quem é, com e-mail e telefone mascarados, para a equipe confirmar.
 */
export async function previewExternalContactLink(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const loaded = await loadForLink(request);
  if ('error' in loaded) return reply.status(loaded.error.status).send({ error: loaded.error.error });
  const parsed = lookupSchema.safeParse(request.body ?? {});
  if (!parsed.success) return reply.status(400).send({ error: 'Dados inválidos.' });
  const email = parsed.data.email || (parsed.data.phone ? null : loaded.contact.email);
  const phone = parsed.data.phone || (parsed.data.email ? null : loaded.contact.phone);
  if (!(await canLookupCustomers(loaded.member.organizationId))) return reply.status(403).send({ error: LOOKUP_UNVERIFIED_ERROR });
  const found = await findCustomerAccount(email, phone);
  if (!found.ok) return reply.status(found.status).send({ error: found.error });
  const c = found.customer;
  if (c.id === loaded.member.userId) return reply.status(400).send({ error: 'Essa é a sua própria conta.' });
  return reply.send({ customer: { id: c.id, name: c.name, email: maskEmail(c.email), phone: maskPhone(c.phone) }, lookup: { email, phone } });
}

/**
 * 2º passo: a equipe confirma a conta mostrada (mesma busca + id esperado, para não vincular outra
 * pessoa se algo mudou no meio) e o imóvel. Cria ou reaproveita a oportunidade com o canal de
 * origem, leva interesse/observação como nota de entrada e o próximo passo como tarefa.
 */
export async function confirmExternalContactLink(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const loaded = await loadForLink(request);
  if ('error' in loaded) return reply.status(loaded.error.status).send({ error: loaded.error.error });
  const { member, contact } = loaded;
  const parsed = lookupSchema.extend({ userId: z.string().min(1), listingId: z.string().min(1).optional() }).safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: 'Confirme a conta encontrada.' });
  const listingId = parsed.data.listingId ?? contact.listingId;
  if (!listingId) return reply.status(400).send({ error: 'Escolha o imóvel da oportunidade.' });
  if (!(await validListing(listingId, member.organizationId))) return reply.status(400).send({ error: 'Imóvel não encontrado na sua imobiliária.' });

  if (!(await canLookupCustomers(member.organizationId))) return reply.status(403).send({ error: LOOKUP_UNVERIFIED_ERROR });
  const found = await findCustomerAccount(parsed.data.email, parsed.data.phone);
  if (!found.ok || found.customer.id !== parsed.data.userId) {
    return reply.status(409).send({ error: 'A conta encontrada mudou. Procure de novo antes de confirmar.' });
  }
  if (found.customer.id === member.userId) return reply.status(400).send({ error: 'Essa é a sua própria conta.' });

  // Reserva o contato (OPEN → LINKED) antes de criar a oportunidade: dois cliques não vinculam duas vezes.
  const claimed = await prisma.externalContact.updateMany({
    where: { id: contact.id, status: 'OPEN' },
    data: { status: 'LINKED', linkedUserId: found.customer.id, linkedAt: new Date(), linkedById: member.id, listingId },
  });
  if (claimed.count === 0) return reply.status(409).send({ error: 'Este contato já foi vinculado.' });

  try {
    const note = [contact.interest && `Interesse: ${contact.interest}`, contact.note, `Registrado por fora do site em ${contact.createdAt.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}.`]
      .filter(Boolean).join('\n');
    const { lead, created } = await ensureLeadDetailed({
      userId: found.customer.id,
      listingId,
      organizationId: member.organizationId,
      source: contact.channel,
      note,
      createdByMemberId: member.id,
      preferredMemberId: contact.responsibleId,
    });
    if (contact.nextStep) {
      await prisma.leadTask.create({
        data: { leadId: lead.id, memberId: member.id, assigneeId: contact.responsibleId, title: contact.nextStep, dueAt: contact.nextStepAt },
      });
    }
    await prisma.externalContact.update({ where: { id: contact.id }, data: { linkedLeadId: lead.id } });
    return reply.send({ leadId: lead.id, created, customer: { id: found.customer.id, name: found.customer.name } });
  } catch (error) {
    await prisma.externalContact.update({
      where: { id: contact.id },
      data: { status: 'OPEN', linkedUserId: null, linkedAt: null, linkedById: null, listingId: contact.listingId },
    });
    throw error;
  }
}
