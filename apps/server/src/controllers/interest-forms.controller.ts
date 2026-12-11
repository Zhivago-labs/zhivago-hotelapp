import type { FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { OrganizationMember, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { workspaceMembership, WORKSPACE_READ_ALL } from '../lib/workspace.js';
import { TEAM_ENTRY_SOURCES } from '../lib/leads.js';
import {
  describeVisitPreference,
  interestFormExpiry,
  interestFormState,
  isAcceptableVisitDate,
  isInterestFormToken,
  isPhoneWithAreaCode,
  newInterestFormToken,
  VISIT_PERIODS,
  type VisitPeriod,
} from '../lib/interest-forms.js';
import { sendNotification } from '../services/notification.service.js';

/**
 * Fichas de interesse. A equipe escolhe o imóvel e gera um link de uso único para mandar ao cliente
 * (WhatsApp, por exemplo). O cliente confere o imóvel pela foto e informa nome e contato; o envio
 * vira um Contato de fora do site já com o imóvel, o canal e o responsável (quem gerou o link).
 *
 * Quem vê: gestão e assistente veem todas da imobiliária; corretor vê as que gerou ou de que é
 * responsável (mesma regra dos contatos de fora do site). Quem gera e cancela: todos menos
 * assistente (corretor, só as suas).
 *
 * Público: o link leva só o `token`. Imobiliária, imóvel, corretor e canal ficam no servidor e nunca
 * vêm do formulário. Cada ficha aceita um único envio — garantido no banco (troca PENDING → RECEIVED
 * condicional dentro da transação que cria o contato): clique duplo ou duas abas não criam dois.
 */

const FILTERS = ['ALL', 'PENDING', 'RECEIVED'] as const;
const PAGE_SIZE = 25;

const INCLUDE = {
  listing: { select: { id: true, name: true } },
  createdBy: { select: { id: true, user: { select: { name: true } } } },
  responsible: { select: { id: true, user: { select: { name: true } } } },
  externalContact: { select: { id: true, name: true, phone: true, status: true, linkedLeadId: true } },
} satisfies Prisma.InterestFormInclude;

function visibleScope(m: OrganizationMember): Prisma.InterestFormWhereInput {
  return {
    organizationId: m.organizationId,
    ...(WORKSPACE_READ_ALL.includes(m.role) ? {} : { OR: [{ createdById: m.id }, { responsibleId: m.id }] }),
  };
}

function canManage(m: OrganizationMember, f: { createdById: string | null; responsibleId: string | null }) {
  if (m.role === 'ASSISTANT') return false;
  return WORKSPACE_READ_ALL.includes(m.role) || f.createdById === m.id || f.responsibleId === m.id;
}

type FormRow = Prisma.InterestFormGetPayload<{ include: typeof INCLUDE }>;

function serialize(f: FormRow, viewer: OrganizationMember, now: Date) {
  const state = interestFormState(f, now);
  const manage = canManage(viewer, f);
  return {
    id: f.id,
    // O link só interessa enquanto pode ser respondido, e só a quem cuida da ficha.
    token: state === 'PENDING' && manage ? f.token : null,
    state,
    contactName: f.contactName,
    contactPhone: f.contactPhone,
    channel: f.channel,
    askVisit: f.askVisit,
    listing: f.listing,
    createdBy: f.createdBy ? { id: f.createdBy.id, name: f.createdBy.user.name } : null,
    responsible: f.responsible ? { id: f.responsible.id, name: f.responsible.user.name } : null,
    externalContact: f.externalContact,
    expiresAt: f.expiresAt,
    submittedAt: f.submittedAt,
    canceledAt: f.canceledAt,
    createdAt: f.createdAt,
    canCancel: manage && state === 'PENDING',
  };
}

export async function listInterestForms(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const member = await workspaceMembership(request);
  if (!member) return reply.status(403).send({ error: 'Sem acesso à imobiliária.' });
  const q = request.query as { status?: string; page?: string; listingId?: string };
  const filter = (FILTERS as readonly string[]).includes(q.status ?? '') ? q.status! : 'ALL';
  const page = Math.max(1, Math.floor(Number(q.page) || 1));
  const now = new Date();

  const scope = visibleScope(member);
  const pendingWhere: Prisma.InterestFormWhereInput = { status: 'PENDING', expiresAt: { gt: now } };
  const where: Prisma.InterestFormWhereInput = {
    AND: [
      scope,
      ...(filter === 'PENDING' ? [pendingWhere] : filter === 'RECEIVED' ? [{ status: 'RECEIVED' }] : []),
      ...(q.listingId ? [{ listingId: q.listingId.slice(0, 64) }] : []),
    ],
  };
  const [items, total, all, pending, received] = await Promise.all([
    prisma.interestForm.findMany({ where, include: INCLUDE, orderBy: { createdAt: 'desc' }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
    prisma.interestForm.count({ where }),
    prisma.interestForm.count({ where: scope }),
    prisma.interestForm.count({ where: { AND: [scope, pendingWhere] } }),
    prisma.interestForm.count({ where: { AND: [scope, { status: 'RECEIVED' }] } }),
  ]);
  return reply.send({
    items: items.map((f) => serialize(f, member, now)),
    total,
    page,
    limit: PAGE_SIZE,
    totals: { ALL: all, PENDING: pending, RECEIVED: received },
    canCreate: member.role !== 'ASSISTANT',
  });
}

const optionalText = (max: number) =>
  z.string().trim().max(max).optional().nullable().transform((v) => (v ? v : null));

export async function createInterestForm(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const member = await workspaceMembership(request);
  if (!member || member.role === 'ASSISTANT') return reply.status(403).send({ error: 'Sem permissão para gerar fichas.' });
  const parsed = z.object({
    listingId: z.string().trim().min(1, 'Escolha o imóvel.').max(64),
    contactName: optionalText(120),
    contactPhone: optionalText(30).refine((v) => !v || isPhoneWithAreaCode(v), 'Informe o telefone com DDD.'),
    channel: z.enum(TEAM_ENTRY_SOURCES).optional(),
    askVisit: z.boolean().optional(),
  }).safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Dados inválidos.' });
  const data = parsed.data;

  const listing = await prisma.listing.findUnique({ where: { id: data.listingId }, select: { organizationId: true, status: true } });
  if (!listing || listing.organizationId !== member.organizationId) return reply.status(400).send({ error: 'Imóvel não encontrado na sua imobiliária.' });
  if (listing.status !== 'APPROVED') return reply.status(400).send({ error: 'Só dá para gerar ficha de imóvel publicado e disponível.' });

  const form = await prisma.interestForm.create({
    data: {
      token: newInterestFormToken(),
      organizationId: member.organizationId,
      listingId: data.listingId,
      createdById: member.id,
      // Quem gerou o link é quem está conversando com o cliente: fica responsável pelo contato.
      responsibleId: member.id,
      contactName: data.contactName,
      contactPhone: data.contactPhone,
      channel: data.channel ?? 'WHATSAPP',
      askVisit: data.askVisit ?? false,
      expiresAt: interestFormExpiry(),
    },
    include: INCLUDE,
  });
  return reply.status(201).send(serialize(form, member, new Date()));
}

export async function cancelInterestForm(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const member = await workspaceMembership(request);
  if (!member) return reply.status(403).send({ error: 'Sem acesso à imobiliária.' });
  const { id } = request.params as { id: string };
  const form = await prisma.interestForm.findFirst({ where: { id, ...visibleScope(member) } });
  if (!form) return reply.status(404).send({ error: 'Ficha não encontrada.' });
  if (!canManage(member, form)) return reply.status(403).send({ error: 'Sem permissão para cancelar esta ficha.' });
  const done = await prisma.interestForm.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'CANCELED', canceledAt: new Date() } });
  if (done.count === 0) return reply.status(409).send({ error: 'Esta ficha já foi respondida ou cancelada.' });
  return reply.status(204).send();
}

// ─── PÚBLICO (cliente) ───────────────────────────────────────────────────────────────────────

const PUBLIC_LISTING = {
  id: true, name: true, status: true, operationType: true, price: true, bairro: true, cidade: true, uf: true,
  bedrooms: true, bathrooms: true, parking: true, privateArea: true,
  images: { select: { url: true }, orderBy: { order: 'asc' }, take: 1 },
} satisfies Prisma.ListingSelect;

async function loadPublic(token: string) {
  if (!isInterestFormToken(token)) return null;
  return prisma.interestForm.findUnique({
    where: { token },
    include: {
      organization: { select: { name: true, logo: true } },
      listing: { select: PUBLIC_LISTING },
    },
  });
}

/**
 * O que o cliente vê ao abrir o link. Fora do estado "pendente" (já enviada, cancelada, vencida ou
 * imóvel que saiu do ar) só vai o nome da imobiliária e o motivo — nada do imóvel nem da equipe.
 */
export async function getPublicInterestForm(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { token } = request.params as { token: string };
  const form = await loadPublic(token);
  if (!form) return reply.status(404).send({ error: 'Ficha não encontrada.' });
  reply.header('Cache-Control', 'no-store');
  const state = interestFormState(form);
  const organization = { name: form.organization.name, logo: form.organization.logo };
  if (state !== 'PENDING') return reply.send({ state, organization });
  if (form.listing.status !== 'APPROVED') return reply.send({ state: 'UNAVAILABLE', organization });
  const { images, status: _status, ...listing } = form.listing;
  return reply.send({
    state,
    organization,
    listing: { ...listing, image: images[0]?.url ?? null },
    askVisit: form.askVisit,
    // Só o nome, para facilitar o preenchimento; o telefone anotado pela equipe não volta no link.
    contactName: form.contactName,
  });
}

const submitSchema = z.object({
  name: z.string().trim().min(2, 'Informe seu nome.').max(120),
  phone: z.string().trim().max(30).refine(isPhoneWithAreaCode, 'Informe um telefone com DDD.'),
  email: z.string().trim().max(160).optional().nullable().transform((v) => (v ? v : null))
    .refine((v) => !v || z.string().email().safeParse(v).success, 'E-mail inválido.'),
  visitDate: z.string().trim().optional().nullable().transform((v) => (v ? v : null))
    .refine((v) => !v || isAcceptableVisitDate(v), 'Escolha um dia de hoje até 90 dias à frente.'),
  visitPeriod: z.enum(Object.keys(VISIT_PERIODS) as [VisitPeriod, ...VisitPeriod[]]).optional().nullable(),
  message: z.string().trim().max(500).optional().nullable().transform((v) => (v ? v : null)),
  consent: z.literal(true, { error: 'Para continuar, autorize o contato da imobiliária.' }),
});

class AlreadyAnswered extends Error {}

export async function submitPublicInterestForm(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { token } = request.params as { token: string };
  const form = await loadPublic(token);
  if (!form) return reply.status(404).send({ error: 'Ficha não encontrada.' });
  const state = interestFormState(form);
  if (state === 'RECEIVED') return reply.status(409).send({ error: 'Esta ficha já foi enviada.', state });
  if (state !== 'PENDING') return reply.status(410).send({ error: state === 'EXPIRED' ? 'Este link venceu. Peça um novo à imobiliária.' : 'Este link foi cancelado pela imobiliária.', state });
  if (form.listing.status !== 'APPROVED') return reply.status(410).send({ error: 'Este imóvel não está mais disponível.', state: 'UNAVAILABLE' });

  const parsed = submitSchema.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? 'Confira os dados.' });
  const data = parsed.data;
  const visit = form.askVisit ? describeVisitPreference(data.visitDate, data.visitPeriod ?? null) : null;
  const now = new Date();

  // Responsável só se ainda for da equipe e puder atender (pode ter saído desde que gerou o link).
  const responsible = form.responsibleId
    ? await prisma.organizationMember.findFirst({
        where: { id: form.responsibleId, organizationId: form.organizationId, status: 'ACTIVE', role: { not: 'ASSISTANT' } },
        select: { id: true, userId: true },
      })
    : null;

  const note = [
    visit && `Preferência de visita: ${visit}.`,
    data.message && `Mensagem do cliente: ${data.message}`,
    `Ficha de interesse enviada pelo cliente em ${now.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}.`,
  ].filter(Boolean).join('\n');

  try {
    await prisma.$transaction(async (tx) => {
      // Reserva a ficha antes de criar o contato: o segundo envio simultâneo encontra 0 linhas.
      const claimed = await tx.interestForm.updateMany({
        where: { id: form.id, status: 'PENDING', expiresAt: { gt: now } },
        data: { status: 'RECEIVED', submittedAt: now },
      });
      if (claimed.count === 0) throw new AlreadyAnswered();
      const contact = await tx.externalContact.create({
        data: {
          organizationId: form.organizationId,
          name: data.name,
          phone: data.phone,
          email: data.email,
          channel: form.channel,
          interest: `Ficha de interesse: ${form.listing.name}`,
          note,
          listingId: form.listingId,
          nextStep: visit ? `Confirmar visita (${visit})` : 'Dar sequência à ficha de interesse',
          // Entra hoje em "Precisa de mim" de quem atende.
          nextStepAt: now,
          responsibleId: responsible?.id ?? null,
          createdById: form.createdById,
        },
      });
      await tx.interestForm.update({ where: { id: form.id }, data: { externalContactId: contact.id } });
    });
  } catch (error) {
    if (error instanceof AlreadyAnswered) return reply.status(409).send({ error: 'Esta ficha já foi enviada.', state: 'RECEIVED' });
    throw error;
  }

  if (responsible) {
    void sendNotification({
      userId: responsible.userId,
      title: 'Ficha de interesse recebida',
      message: `${data.name} preencheu a ficha de ${form.listing.name}.`,
      type: 'INTEREST_FORM',
    }).catch(() => {});
  }
  return reply.status(201).send({ state: 'RECEIVED', organization: { name: form.organization.name } });
}
