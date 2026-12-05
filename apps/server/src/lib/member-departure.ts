import type { OrganizationMember, Prisma } from '@prisma/client';
import { planAndApplyMemberDeparture } from './leads.js';

type Tx = Prisma.TransactionClient;

/**
 * Saída de um integrante da equipe (removido pela gestão ou saindo por conta própria) — P1 ·
 * Corretor que muda de imobiliária. Tudo numa transação: falhou, nada muda.
 *
 * Transferência de atendimento:
 * - anúncios sob responsabilidade dele passam ao proprietário da imobiliária;
 * - oportunidades em andamento seguem a hierarquia de distribuição sem ele (ou vão para a fila da
 *   gestão), levando tarefas pendentes e visitas futuras; encerradas ficam como histórico;
 * - tarefas pendentes que sobraram com ele (de oportunidades encerradas ou na fila) e contatos de
 *   fora do site em aberto passam ao proprietário, que redistribui;
 * - deixa de ser dono/backup de empreendimentos.
 *
 * Revogação de permissões:
 * - o vínculo fica INATIVO (toda permissão exige ACTIVE) e marcado com a data de saída;
 * - sai das conversas com clientes dos imóveis da imobiliária (inclusive as já encerradas) — as
 *   mensagens continuam com a equipe;
 * - quem virou "imobiliária" só por ter entrado na equipe volta a ser conta pessoal.
 *
 * O vínculo NUNCA é apagado (atribuições, interações e visitas apontam para ele): a conta segue
 * com a pessoa, livre para entrar em outra imobiliária, e o histórico fica com a equipe antiga.
 */
export async function departMemberTx(
  tx: Tx,
  { departing, actorMemberId, owner }: { departing: OrganizationMember; actorMemberId: string; owner: OrganizationMember }
) {
  const ownerUserId = owner.userId;
  const organizationId = departing.organizationId;
  const { count: reassignedListings } = await tx.listing.updateMany({
    where: { organizationId, agentId: departing.userId },
    data: { agentId: ownerUserId },
  });
  const plan = await planAndApplyMemberDeparture(tx, { departing, actorMemberId });

  const { count: unassignedTasks } = await tx.leadTask.updateMany({
    // Sem responsável a tarefa voltaria para quem criou (quem está saindo): vai para o proprietário.
    where: { completedAt: null, OR: [{ assigneeId: departing.id }, { assigneeId: null, memberId: departing.id }] },
    data: { assigneeId: owner.id },
  });
  const { count: releasedContacts } = await tx.externalContact.updateMany({
    where: { organizationId, responsibleId: departing.id, status: 'OPEN' },
    data: { responsibleId: owner.id },
  });
  const owned = await tx.organizationBuilding.updateMany({ where: { leadOwnerMemberId: departing.id }, data: { leadOwnerMemberId: null } });
  const backup = await tx.organizationBuilding.updateMany({ where: { backupMemberId: departing.id }, data: { backupMemberId: null } });

  // Conversas com clientes dos imóveis da imobiliária: quem sai deixa de ler (exceto se for o
  // próprio cliente daquela conversa, caso raro de quem também comprou/alugou com a equipe).
  const conversations = await tx.conversation.findMany({
    where: { property: { organizationId }, participants: { some: { id: departing.userId } } },
    select: { id: true, lead: { select: { userId: true } } },
  });
  let revokedConversations = 0;
  for (const conversation of conversations) {
    if (conversation.lead?.userId === departing.userId) continue;
    await tx.conversation.update({ where: { id: conversation.id }, data: { participants: { disconnect: { id: departing.userId } } } });
    revokedConversations++;
  }

  await tx.organizationMember.update({
    where: { id: departing.id },
    data: { status: 'INACTIVE', receiveLeads: false, leftAt: new Date() },
  });
  // Quem entrou por convite/pedido virou AGENCY só por isso (`acceptInvite`/`approveJoinRequest`)
  // — ao sair, volta a ser conta pessoal. `document` só é gravado para quem se cadastrou como
  // imobiliária de verdade (`register`/`completeOnboarding`), então ele distingue os dois casos.
  await tx.user.updateMany({
    where: { id: departing.userId, accountType: 'AGENCY', document: null },
    data: { accountType: 'INDIVIDUAL' },
  });

  return {
    reassignedListings,
    plan,
    unassignedTasks,
    releasedContacts,
    releasedBuildings: owned.count + backup.count,
    revokedConversations,
    reassignedLeads: plan.filter((p) => p.outcome === 'REASSIGNED').length,
    queuedLeads: plan.filter((p) => p.outcome === 'QUEUED').length,
    keptClosedLeads: plan.filter((p) => p.outcome === 'KEPT_CLOSED').length,
  };
}
