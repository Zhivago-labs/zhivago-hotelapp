// Corretor que muda de imobiliária (P1), contra o banco LOCAL: sai por conta própria (atendimento
// transferido, acesso às conversas revogado, histórico preservado), entra em outra imobiliária pelo
// convite, não pode ter dois vínculos ativos e, voltando para a primeira, reativa o vínculo antigo.
// Cria dados com um tag único e apaga tudo no fim. Rodar: npx tsx tests/member-transfer.db.ts
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { prisma } from '../src/lib/prisma.js';
import { organizationsRoutes } from '../src/routes/organizations.routes.js';
import { leadsRoutes } from '../src/routes/leads.routes.js';
import { ensureLeadDetailed } from '../src/lib/leads.js';

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
await app.register(organizationsRoutes);
await app.register(leadsRoutes);

const tag = `mt${Date.now()}`;
const mk = (n: string) => prisma.user.create({ data: { name: `${n} ${tag}`, email: `${n}.${tag}@test.local`, accountType: n.startsWith('owner') ? 'AGENCY' : 'INDIVIDUAL' } });
const [ownerA, manager, broker, ownerB, c1, c2] = await Promise.all(['ownerA', 'manager', 'broker', 'ownerB', 'c1', 'c2'].map(mk));
const orgA = await prisma.organization.create({ data: { name: `Imob A ${tag}`, document: `${tag}a` } });
const orgB = await prisma.organization.create({ data: { name: `Imob B ${tag}`, document: `${tag}b` } });
const mOwnerA = await prisma.organizationMember.create({ data: { userId: ownerA.id, organizationId: orgA.id, role: 'OWNER', receiveLeads: false } });
const mManager = await prisma.organizationMember.create({ data: { userId: manager.id, organizationId: orgA.id, role: 'MANAGER' } });
const mBroker = await prisma.organizationMember.create({ data: { userId: broker.id, organizationId: orgA.id, role: 'BROKER' } });
await prisma.user.update({ where: { id: broker.id }, data: { accountType: 'AGENCY' } });
await prisma.organizationMember.create({ data: { userId: ownerB.id, organizationId: orgB.id, role: 'OWNER', receiveLeads: false } });
const listing = await prisma.listing.create({ data: { name: `Apto ${tag}`, price: 1000, type: 'apartamento', category: 'aluguel', billingCycle: 'mês', operationType: 'MONTHLY_RENT', location: 'X', organizationId: orgA.id, agentId: broker.id, status: 'APPROVED' } as any });
const building = await prisma.organizationBuilding.create({ data: { name: `Ed ${tag}`, organizationId: orgA.id, leadOwnerMemberId: mBroker.id } });
const auth = (u: { id: string }) => ({ authorization: `Bearer ${app.jwt.sign({ id: u.id, role: 'USER', tokenVersion: 0 })}` });

try {
  // Carteira do corretor na imobiliária A: uma oportunidade aberta e uma encerrada, cada uma com conversa.
  const open = (await ensureLeadDetailed({ userId: c1.id, listingId: listing.id, organizationId: orgA.id, source: 'CHAT', preferredMemberId: mBroker.id })).lead;
  const closed = (await ensureLeadDetailed({ userId: c2.id, listingId: listing.id, organizationId: orgA.id, source: 'CHAT', preferredMemberId: mBroker.id })).lead;
  await prisma.lead.update({ where: { id: closed.id }, data: { status: 'WON', closedAt: new Date() } });
  const conv1 = await prisma.conversation.create({ data: { propertyId: listing.id, leadId: open.id, participants: { connect: [{ id: c1.id }, { id: broker.id }] } } });
  const conv2 = await prisma.conversation.create({ data: { propertyId: listing.id, leadId: closed.id, participants: { connect: [{ id: c2.id }, { id: broker.id }] } } });
  await prisma.message.create({ data: { conversationId: conv2.id, senderId: broker.id, content: 'Obrigado pela compra!' } });
  const task = await prisma.leadTask.create({ data: { leadId: closed.id, memberId: mBroker.id, assigneeId: mBroker.id, title: 'Pós-venda', dueAt: new Date() } });
  const contact = await prisma.externalContact.create({ data: { organizationId: orgA.id, name: `Fora ${tag}`, channel: 'PHONE', responsibleId: mBroker.id, createdById: mBroker.id } });

  // Proprietário não sai da própria imobiliária.
  assert.equal((await app.inject({ method: 'POST', url: '/organizations/leave', headers: auth(ownerA) })).statusCode, 409);

  // Corretor sai por conta própria.
  const left = await app.inject({ method: 'POST', url: '/organizations/leave', headers: auth(broker) });
  assert.equal(left.statusCode, 200, left.body);
  const summary = left.json();
  assert.equal(summary.reassignedListings, 1);
  assert.equal(summary.reassignedLeads + summary.queuedLeads, 1, 'a oportunidade aberta segue para outra pessoa ou para a fila');
  assert.equal(summary.keptClosedLeads, 1);
  // A aberta já trocou de responsável (e de participante); a encerrada é revogada aqui.
  assert.ok(summary.revokedConversations >= 1);

  const oldMember = await prisma.organizationMember.findUniqueOrThrow({ where: { id: mBroker.id } });
  assert.equal(oldMember.status, 'INACTIVE');
  assert.ok(oldMember.leftAt, 'data de saída registrada');
  assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } })).agentId, ownerA.id);
  const openAssignment = await prisma.leadAssignment.findFirst({ where: { leadId: open.id, unassignedAt: null } });
  assert.notEqual(openAssignment?.brokerId, mBroker.id);
  for (const id of [conv1.id, conv2.id]) {
    const c = await prisma.conversation.findUniqueOrThrow({ where: { id }, include: { participants: { select: { id: true } } } });
    assert.equal(c.participants.some((p) => p.id === broker.id), false, 'quem saiu não lê mais a conversa');
  }
  assert.equal(await prisma.message.count({ where: { conversationId: conv2.id } }), 1, 'mensagens ficam com a equipe');
  assert.equal((await prisma.leadTask.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, mOwnerA.id, 'tarefa pendente vai para o proprietário');
  assert.equal((await prisma.externalContact.findUniqueOrThrow({ where: { id: contact.id } })).responsibleId, mOwnerA.id);
  assert.equal((await prisma.organizationBuilding.findUniqueOrThrow({ where: { id: building.id } })).leadOwnerMemberId, null);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: broker.id } })).accountType, 'INDIVIDUAL');
  // Histórico preservado: a atribuição antiga continua apontando para o vínculo antigo.
  assert.ok(await prisma.leadAssignment.findFirst({ where: { leadId: closed.id, brokerId: mBroker.id } }));
  // ...mas quem saiu não é mais o responsável atual da encerrada (cliente que volta não cai com ele).
  assert.equal(await prisma.leadAssignment.count({ where: { leadId: closed.id, brokerId: mBroker.id, unassignedAt: null } }), 0);
  // Gestão avisada; ação registrada.
  assert.ok(await prisma.notification.findFirst({ where: { userId: ownerA.id, title: 'Integrante saiu da equipe' } }));
  assert.ok(await prisma.organizationAuditLog.findFirst({ where: { organizationId: orgA.id, action: 'MEMBER_LEFT', entityId: mBroker.id } }));
  // Sem permissão nenhuma na equipe antiga.
  assert.equal((await app.inject({ url: '/organizations/me', headers: auth(broker) })).statusCode, 404);
  assert.equal((await app.inject({ url: '/leads/workspace', headers: auth(broker) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/organizations/leave', headers: auth(broker) })).statusCode, 404);
  void mOwnerA; void mManager;

  // Entra na imobiliária B pelo convite (antes: bloqueado para sempre).
  const inviteB = await prisma.organizationInvite.create({ data: { organizationId: orgB.id, email: broker.email, role: 'BROKER', token: `${tag}-b`, invitedBy: ownerB.id, expiresAt: new Date(Date.now() + 86_400_000) } as any });
  const accepted = await app.inject({ method: 'POST', url: `/organizations/invites/${inviteB.token}/accept`, headers: auth(broker) });
  assert.equal(accepted.statusCode, 201, accepted.body);
  const me = (await app.inject({ url: '/organizations/me', headers: auth(broker) })).json();
  assert.equal(me.organization.id, orgB.id);
  assert.equal(me.role, 'BROKER');
  assert.equal(await prisma.organizationMember.count({ where: { userId: broker.id } }), 2, 'vínculo antigo preservado');

  // Um vínculo ativo por vez: convite de volta para A é recusado enquanto está em B.
  const inviteA = await prisma.organizationInvite.create({ data: { organizationId: orgA.id, email: broker.email, role: 'MANAGER', token: `${tag}-a`, invitedBy: ownerA.id, expiresAt: new Date(Date.now() + 86_400_000) } as any });
  const blocked = await app.inject({ method: 'POST', url: `/organizations/invites/${inviteA.token}/accept`, headers: auth(broker) });
  assert.equal(blocked.statusCode, 409);
  assert.match(blocked.json().error, /outra imobiliária/);
  // E o banco também barra dois ativos (índice único parcial).
  await assert.rejects(prisma.organizationMember.update({ where: { id: mBroker.id }, data: { status: 'ACTIVE' } }));

  // Sai de B e volta para A: reativa o vínculo antigo (mesmo id, histórico junto), com o papel novo.
  assert.equal((await app.inject({ method: 'POST', url: '/organizations/leave', headers: auth(broker) })).statusCode, 200);
  const back = await app.inject({ method: 'POST', url: `/organizations/invites/${inviteA.token}/accept`, headers: auth(broker) });
  assert.equal(back.statusCode, 201, back.body);
  assert.equal(back.json().id, mBroker.id);
  const reactivated = await prisma.organizationMember.findUniqueOrThrow({ where: { id: mBroker.id } });
  assert.deepEqual([reactivated.status, reactivated.role, reactivated.leftAt], ['ACTIVE', 'MANAGER', null]);
  assert.equal(await prisma.organizationMember.count({ where: { userId: broker.id, status: 'ACTIVE' } }), 1);
  console.log('member-transfer.db: ok');
} finally {
  const orgIds = [orgA.id, orgB.id];
  const leads = (await prisma.lead.findMany({ where: { organizationId: { in: orgIds } }, select: { id: true } })).map((l) => l.id);
  await prisma.message.deleteMany({ where: { conversation: { propertyId: listing.id } } });
  await prisma.conversation.deleteMany({ where: { propertyId: listing.id } });
  await prisma.externalContact.deleteMany({ where: { organizationId: { in: orgIds } } });
  for (const m of ['leadTask', 'leadInteraction', 'leadAssignment', 'leadEntry', 'visit'] as const) await (prisma[m] as any).deleteMany({ where: { leadId: { in: leads } } });
  await prisma.lead.deleteMany({ where: { id: { in: leads } } });
  await prisma.listing.deleteMany({ where: { id: listing.id } });
  await prisma.organizationBuilding.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.organizationInvite.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.organizationAuditLog.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.organizationMember.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
  await prisma.notification.deleteMany({ where: { user: { email: { endsWith: `${tag}@test.local` } } } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `${tag}@test.local` } } });
  await app.close();
  await prisma.$disconnect();
}
