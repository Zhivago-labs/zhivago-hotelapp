import type { Prisma } from '@prisma/client';
import { Prisma as P } from '@prisma/client';
import { prisma } from './prisma.js';
import { percentile } from './leads.js';

/**
 * Intenção e atendimento medidos separadamente (P1 · Medir intenção e atendimento). Coorte: as
 * oportunidades que ENTRARAM no período. Cada etapa é um evento distinto:
 *
 *   clique no WhatsApp → primeira mensagem do cliente → resposta da equipe (primeiro contato, no
 *   chat ou registrado) → atendimento externo confirmado (ligação/WhatsApp com "falei com o
 *   cliente") → proposta (negociação aberta ou pedido de reserva) → aceite (acordo/reserva
 *   confirmada) → fechamento (oportunidade ganha).
 *
 * Um clique sozinho NÃO vira oportunidade nas contas: fica em "só clique" até haver conversa,
 * contato ou proposta. Tempos de resposta em horas, mediana e p90, contados de dois jeitos: desde a
 * entrada do cliente (o que ele sentiu) e desde a atribuição (o que o responsável controlou).
 */

export type AttendanceRow = {
  userId?: string;
  createdAt: Date;
  firstEntryKind: string;
  customerMessageAt: Date | null;
  firstContactAt: Date | null;
  contactAssignedAt: Date | null;
  externalContactAt: Date | null;
  proposalAt: Date | null;
  agreementAt: Date | null;
  wonAt: Date | null;
};

export type AttendanceMetrics = {
  total: number;
  clicks: number;
  intentOnly: number;
  opportunities: number;
  firstMessage: number;
  responded: number;
  externalConfirmed: number;
  proposal: number;
  agreement: number;
  won: number;
  withoutResponse: number;
  hoursFromEntry: { median: number | null; p90: number | null; samples: number };
  hoursFromAssignment: { median: number | null; p90: number | null; samples: number };
};

const hours = (from: Date, to: Date) => Math.max(0, (to.getTime() - from.getTime()) / 3_600_000);
const round1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);

/** Clique no WhatsApp que não virou conversa, contato nem proposta. */
export function isIntentOnly(r: AttendanceRow): boolean {
  return r.firstEntryKind === 'INTENT' && !(r.customerMessageAt || r.firstContactAt || r.externalContactAt || r.proposalAt || r.agreementAt || r.wonAt);
}

export function computeAttendanceMetrics(rows: AttendanceRow[]): AttendanceMetrics {
  const fromEntry: number[] = [];
  const fromAssignment: number[] = [];
  let clicks = 0, intentOnly = 0, firstMessage = 0, responded = 0, externalConfirmed = 0, proposal = 0, agreement = 0, won = 0;
  for (const r of rows) {
    if (r.firstEntryKind === 'INTENT') clicks++;
    if (isIntentOnly(r)) { intentOnly++; continue; }
    if (r.customerMessageAt) firstMessage++;
    if (r.firstContactAt) {
      responded++;
      fromEntry.push(hours(r.createdAt, r.firstContactAt));
      if (r.contactAssignedAt) fromAssignment.push(hours(r.contactAssignedAt, r.firstContactAt));
    }
    if (r.externalContactAt) externalConfirmed++;
    if (r.proposalAt) proposal++;
    if (r.agreementAt) agreement++;
    if (r.wonAt) won++;
  }
  const opportunities = rows.length - intentOnly;
  return {
    total: rows.length,
    clicks,
    intentOnly,
    opportunities,
    firstMessage,
    responded,
    externalConfirmed,
    proposal,
    agreement,
    won,
    withoutResponse: opportunities - responded,
    hoursFromEntry: { median: round1(percentile(fromEntry, 50)), p90: round1(percentile(fromEntry, 90)), samples: fromEntry.length },
    hoursFromAssignment: { median: round1(percentile(fromAssignment, 50)), p90: round1(percentile(fromAssignment, 90)), samples: fromAssignment.length },
  };
}

const earliest = (dates: (Date | null | undefined)[]) =>
  dates.reduce<Date | null>((min, d) => (d && (!min || d < min) ? d : min), null);

/**
 * Carrega a coorte (oportunidades que entraram desde `since` no escopo) e calcula as métricas.
 * `opportunities` devolve as entradas reais (sem "só clique") para contagens e gráficos do painel.
 */
export async function loadAttendanceMetrics(scope: Prisma.LeadWhereInput, since: Date): Promise<{ metrics: AttendanceMetrics; opportunities: { userId: string; createdAt: Date }[] }> {
  const leads = await prisma.lead.findMany({
    where: { ...scope, createdAt: { gte: since } },
    select: {
      id: true,
      userId: true,
      createdAt: true,
      status: true,
      closedAt: true,
      updatedAt: true,
      entries: { orderBy: { createdAt: 'asc' }, take: 1, select: { kind: true } },
      assignments: { orderBy: { assignedAt: 'asc' }, select: { assignedAt: true, firstContactAt: true } },
      interactions: { where: { type: { in: ['PHONE_CALL', 'WHATSAPP'] }, outcome: 'CONTACT' }, orderBy: { createdAt: 'asc' }, take: 1, select: { createdAt: true } },
      negotiations: { select: { createdAt: true, agreedAt: true, status: true } },
      bookings: { select: { createdAt: true, confirmedAt: true, status: true } },
    },
  });
  const ids = leads.map((l) => l.id);
  // Primeira mensagem do próprio cliente nas conversas da oportunidade.
  const firstMessages = ids.length
    ? await prisma.$queryRaw<{ leadId: string; at: Date }[]>`
        SELECT c."leadId" AS "leadId", MIN(m."createdAt") AS "at"
        FROM "Message" m
        JOIN "Conversation" c ON c."id" = m."conversationId"
        JOIN "Lead" l ON l."id" = c."leadId"
        WHERE c."leadId" IN (${P.join(ids)}) AND m."senderId" = l."userId"
        GROUP BY c."leadId"`
    : [];
  const messageAt = new Map(firstMessages.map((r) => [r.leadId, r.at]));

  const rows: AttendanceRow[] = leads.map((l) => {
    const contacted = l.assignments.filter((a) => a.firstContactAt).sort((a, b) => a.firstContactAt!.getTime() - b.firstContactAt!.getTime())[0];
    const agreed = l.negotiations.filter((n) => n.agreedAt || n.status === 'AGREED' || n.status === 'DEAL_CLOSED');
    const confirmed = l.bookings.filter((b) => b.status === 'CONFIRMED' || b.confirmedAt);
    return {
      userId: l.userId,
      createdAt: l.createdAt,
      firstEntryKind: l.entries[0]?.kind ?? 'ENTRY',
      customerMessageAt: messageAt.get(l.id) ?? null,
      firstContactAt: contacted?.firstContactAt ?? null,
      contactAssignedAt: contacted?.assignedAt ?? null,
      externalContactAt: l.interactions[0]?.createdAt ?? null,
      proposalAt: earliest([...l.negotiations.map((n) => n.createdAt), ...l.bookings.map((b) => b.createdAt)]),
      agreementAt: earliest([...agreed.map((n) => n.agreedAt ?? n.createdAt), ...confirmed.map((b) => b.confirmedAt ?? b.createdAt)]),
      wonAt: l.status === 'WON' ? l.closedAt ?? l.updatedAt : null,
    };
  });
  return {
    metrics: computeAttendanceMetrics(rows),
    opportunities: rows.filter((r) => !isIntentOnly(r)).map((r) => ({ userId: r.userId!, createdAt: r.createdAt })),
  };
}
