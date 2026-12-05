// Intenção × atendimento (P1), contra o banco LOCAL: clique sozinho no WhatsApp não vira
// oportunidade no Início; clique que virou conversa conta; etapas (mensagem, resposta, atendimento
// externo, proposta, aceite, fechamento) e tempos desde a entrada × desde a atribuição.
// Cria dados com um tag único e apaga tudo no fim. Rodar: npx tsx tests/attendance-metrics.db.ts
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { prisma } from '../src/lib/prisma.js';
import { organizationsRoutes } from '../src/routes/organizations.routes.js';
import { ensureLeadDetailed } from '../src/lib/leads.js';

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
await app.register(organizationsRoutes);

const tag = `att${Date.now()}`;
const mk = (n: string) => prisma.user.create({ data: { name: `${n} ${tag}`, email: `${n}.${tag}@test.local` } });
const [owner, broker, c1, c2, c3, c4] = await Promise.all(['owner', 'broker', 'c1', 'c2', 'c3', 'c4'].map((n) => mk(n)));
const org = await prisma.organization.create({ data: { name: `Imob ${tag}`, document: tag } });
await prisma.organizationMember.create({ data: { userId: owner.id, role: 'OWNER', organizationId: org.id, receiveLeads: false } });
const mB = await prisma.organizationMember.create({ data: { userId: broker.id, role: 'BROKER', organizationId: org.id } });
const listing = await prisma.listing.create({ data: { name: `Apto ${tag}`, price: 1000, type: 'apartamento', category: 'venda', location: 'X', organizationId: org.id, status: 'APPROVED', operationType: 'SALE' } as any });
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);

try {
  const lead = (u: { id: string }, kind: 'ENTRY' | 'INTENT', source = 'CHAT') =>
    ensureLeadDetailed({ userId: u.id, listingId: listing.id, organizationId: org.id, source, kind, preferredMemberId: mB.id }).then((r) => r.lead);
  // c1: só clicou no WhatsApp.
  await lead(c1, 'INTENT', 'WHATSAPP');
  // c2: clicou e depois mandou mensagem (sem resposta).
  const L2 = await lead(c2, 'INTENT', 'WHATSAPP');
  const conv2 = await prisma.conversation.create({ data: { propertyId: listing.id, leadId: L2.id, participants: { connect: [{ id: c2.id }, { id: broker.id }] } } });
  await prisma.message.create({ data: { conversationId: conv2.id, senderId: c2.id, content: 'Oi' } });
  // c3: entrou há 10 h, ficou 6 h sem responsável, respondido 2 h após a atribuição; proposta, acordo e ganho.
  const L3 = await lead(c3, 'ENTRY');
  await prisma.lead.update({ where: { id: L3.id }, data: { createdAt: hoursAgo(10), status: 'WON', closedAt: hoursAgo(1) } });
  await prisma.leadAssignment.updateMany({ where: { leadId: L3.id }, data: { assignedAt: hoursAgo(4), firstContactAt: hoursAgo(2) } });
  const conv3 = await prisma.conversation.create({ data: { propertyId: listing.id, leadId: L3.id, participants: { connect: [{ id: c3.id }, { id: broker.id }] } } });
  await prisma.message.create({ data: { conversationId: conv3.id, senderId: c3.id, content: 'Quero visitar' } });
  await prisma.negotiation.create({ data: { operationType: 'SALE', referencePrice: 1000, agreedValue: 950, status: 'DEAL_CLOSED', agreedAt: hoursAgo(1.5), dealClosedAt: hoursAgo(1), listingId: listing.id, customerId: c3.id, leadId: L3.id, conversationId: conv3.id } as any });
  // c4: registrado por telefone, atendido por ligação ("falei com o cliente").
  const L4 = await lead(c4, 'ENTRY', 'PHONE');
  await prisma.leadAssignment.updateMany({ where: { leadId: L4.id }, data: { firstContactAt: new Date() } });
  await prisma.leadInteraction.create({ data: { leadId: L4.id, memberId: mB.id, type: 'PHONE_CALL', outcome: 'CONTACT' } });

  const tok = app.jwt.sign({ id: owner.id, role: 'USER', tokenVersion: 0 });
  const r = await app.inject({ method: 'GET', url: '/organizations/workspace?days=30', headers: { authorization: `Bearer ${tok}` } });
  assert.equal(r.statusCode, 200, r.body);
  const w = r.json();
  const a = w.attendance;
  assert.equal(a.total, 4);
  assert.equal(a.clicks, 2);
  assert.equal(a.intentOnly, 1, 'só o clique sem conversa fica de fora');
  assert.equal(a.opportunities, 3);
  assert.equal(w.newLeads, 3, 'Início: clique sozinho não conta como nova oportunidade');
  assert.equal(w.uniqueContacts, 3);
  assert.equal(Object.values(w.trend as Record<string, number>).reduce((s, n) => s + n, 0), 3, 'gráfico sem os cliques sozinhos');
  assert.equal(a.firstMessage, 2);
  assert.equal(a.responded, 2);
  assert.equal(a.externalConfirmed, 1);
  assert.equal(a.proposal, 1);
  assert.equal(a.agreement, 1);
  assert.equal(a.won, 1);
  assert.equal(a.withoutResponse, 1, 'c2 escreveu e ninguém respondeu');
  assert.equal(w.contactedRate, 2 / 3);
  // c3: 8 h desde a entrada, 2 h desde a atribuição (a espera na fila não pesa no corretor).
  assert.equal(a.hoursFromAssignment.samples, 2);
  assert.ok(a.hoursFromEntry.p90 >= 7.9 && a.hoursFromEntry.p90 <= 8.1, JSON.stringify(a.hoursFromEntry));
  assert.ok(a.hoursFromAssignment.p90 >= 1.9 && a.hoursFromAssignment.p90 <= 2.1, JSON.stringify(a.hoursFromAssignment));
  console.log('attendance-metrics.db: ok');
} finally {
  const leads = (await prisma.lead.findMany({ where: { organizationId: org.id }, select: { id: true } })).map((l) => l.id);
  await prisma.negotiation.deleteMany({ where: { listingId: listing.id } });
  await prisma.message.deleteMany({ where: { conversation: { propertyId: listing.id } } });
  await prisma.conversation.deleteMany({ where: { propertyId: listing.id } });
  await prisma.leadInteraction.deleteMany({ where: { leadId: { in: leads } } });
  await prisma.leadAssignment.deleteMany({ where: { leadId: { in: leads } } });
  await prisma.leadEntry.deleteMany({ where: { leadId: { in: leads } } });
  await prisma.lead.deleteMany({ where: { id: { in: leads } } });
  await prisma.listing.deleteMany({ where: { id: listing.id } });
  await prisma.organizationAuditLog.deleteMany({ where: { organizationId: org.id } });
  await prisma.organizationMember.deleteMany({ where: { organizationId: org.id } });
  await prisma.organization.deleteMany({ where: { id: org.id } });
  await prisma.notification.deleteMany({ where: { user: { email: { endsWith: `${tag}@test.local` } } } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `${tag}@test.local` } } });
  await app.close();
  await prisma.$disconnect();
}
