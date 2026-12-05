// Fila "Precisa de mim" (P1), contra o banco LOCAL: cliente esperando resposta (última mensagem é
// dele), sem primeiro contato, sem responsável (para quem decide/pega), tarefas/visitas/retornos de
// hoje; escopo "minha" × "equipe" e papéis. Cria dados com um tag único e apaga tudo no fim.
// Rodar: npx tsx tests/action-queue.db.ts
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { prisma } from '../src/lib/prisma.js';
import { organizationsRoutes } from '../src/routes/organizations.routes.js';
import { ensureLeadDetailed } from '../src/lib/leads.js';

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
await app.register(organizationsRoutes);

const tag = `aq${Date.now()}`;
const mk = (n: string) => prisma.user.create({ data: { name: `${n} ${tag}`, email: `${n}.${tag}@test.local` } });
const [owner, brokerA, brokerB, assistant, c1, c2, c3, c4] = await Promise.all(
  ['owner', 'brokera', 'brokerb', 'assistant', 'c1', 'c2', 'c3', 'c4'].map((n) => mk(n)),
);
const org = await prisma.organization.create({ data: { name: `Imob ${tag}`, document: tag } });
const mem = (u: { id: string }, role: string) => prisma.organizationMember.create({ data: { userId: u.id, role, organizationId: org.id } });
const mOwner = await mem(owner, 'OWNER');
const mA = await mem(brokerA, 'BROKER');
const mB = await mem(brokerB, 'BROKER');
await mem(assistant, 'ASSISTANT');
const listing = await prisma.listing.create({ data: { name: `Apto ${tag}`, price: 1, type: 'apartamento', category: 'venda', location: 'X', organizationId: org.id, status: 'APPROVED', operationType: 'SALE' } as any });

const tok = (u: { id: string }) => app.jwt.sign({ id: u.id, role: 'USER', tokenVersion: 0 });
const queue = async (u: { id: string }, q = '') => {
  const r = await app.inject({ method: 'GET', url: `/organizations/action-queue${q}`, headers: { authorization: `Bearer ${tok(u)}` } });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
const names = (section: any) => section.items.map((i: any) => i.name.split(' ')[0]).sort();
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);

try {
  const lead = (user: { id: string }, preferred: string | null) =>
    ensureLeadDetailed({ userId: user.id, listingId: listing.id, organizationId: org.id, source: 'CHAT', preferredMemberId: preferred }).then((r) => r.lead);
  // L1: com A, cliente escreveu por último há 5h → esperando resposta (atrasado).
  const L1 = await lead(c1, mA.id);
  const conv1 = await prisma.conversation.create({ data: { propertyId: listing.id, leadId: L1.id, participants: { connect: [{ id: c1.id }, { id: brokerA.id }] } } });
  await prisma.message.create({ data: { conversationId: conv1.id, senderId: brokerA.id, content: 'Olá!', createdAt: hoursAgo(6) } });
  await prisma.message.create({ data: { conversationId: conv1.id, senderId: c1.id, content: 'Ainda está disponível?', createdAt: hoursAgo(5) } });
  // L2: com A, A respondeu por último e já fez o primeiro contato → nada a fazer na conversa.
  const L2 = await lead(c2, mA.id);
  const conv2 = await prisma.conversation.create({ data: { propertyId: listing.id, leadId: L2.id, participants: { connect: [{ id: c2.id }, { id: brokerA.id }] } } });
  await prisma.message.create({ data: { conversationId: conv2.id, senderId: c2.id, content: 'Oi', createdAt: hoursAgo(3) } });
  await prisma.message.create({ data: { conversationId: conv2.id, senderId: brokerA.id, content: 'Oi! Posso ajudar?', createdAt: hoursAgo(2) } });
  await prisma.leadAssignment.updateMany({ where: { leadId: L2.id, unassignedAt: null }, data: { firstContactAt: hoursAgo(2) } });
  // L4: com A, conversa encerrada com mensagem do cliente → não conta; sem primeiro contato há 5h.
  const L4 = await lead(c4, mA.id);
  await prisma.leadAssignment.updateMany({ where: { leadId: L4.id, unassignedAt: null }, data: { assignedAt: hoursAgo(5) } });
  const conv4 = await prisma.conversation.create({ data: { propertyId: listing.id, leadId: L4.id, isClosed: true, participants: { connect: [{ id: c4.id }, { id: brokerA.id }] } } });
  await prisma.message.create({ data: { conversationId: conv4.id, senderId: c4.id, content: 'Tchau' } });
  // L3: sem responsável.
  const L3 = await prisma.lead.create({ data: { userId: c3.id, listingId: listing.id, organizationId: org.id, source: 'CHAT', queuedAt: hoursAgo(1), queueReason: 'MANUAL_MODE' } });
  // Tarefas de A: vencida ontem (entra, atrasada) e amanhã (não entra).
  await prisma.leadTask.create({ data: { leadId: L2.id, memberId: mA.id, title: 'Enviar proposta', dueAt: hoursAgo(24) } });
  await prisma.leadTask.create({ data: { leadId: L2.id, memberId: mA.id, title: 'Depois', dueAt: new Date(Date.now() + 48 * 3_600_000) } });
  // Retornos de fora do site: A hoje (entra), A semana que vem (não), B ontem (só de B).
  await prisma.externalContact.create({ data: { organizationId: org.id, name: `Plantão ${tag}`, phone: '1', channel: 'WALK_IN', nextStep: 'Ligar', nextStepAt: hoursAgo(1), responsibleId: mA.id, createdById: mA.id } });
  await prisma.externalContact.create({ data: { organizationId: org.id, name: `Futuro ${tag}`, phone: '1', channel: 'PHONE', nextStepAt: new Date(Date.now() + 7 * 86_400_000), responsibleId: mA.id, createdById: mA.id } });
  await prisma.externalContact.create({ data: { organizationId: org.id, name: `Indicação ${tag}`, phone: '1', channel: 'REFERRAL', nextStepAt: hoursAgo(20), responsibleId: mB.id, createdById: mB.id } });

  // ── Corretor A (minha) ───────────────────────────────────────────────────────────────────
  const a = await queue(brokerA);
  assert.equal(a.scope, 'mine');
  assert.deepEqual(names(a.sections.waiting), ['c1'], 'só a conversa em que o cliente falou por último (e aberta)');
  const w = a.sections.waiting.items[0];
  assert.equal(w.conversationId, conv1.id);
  assert.equal(w.detail, 'Ainda está disponível?');
  assert.equal(w.overdue, true, 'esperando há mais de 4h');
  assert.deepEqual(names(a.sections.firstContact), ['c4'], 'L1 já está em "esperando"; L2 teve contato');
  assert.equal(a.sections.firstContact.items[0].sla, 'OVERDUE');
  assert.deepEqual(names(a.sections.unassigned), ['c3'], 'quem recebe oportunidades vê o que pode pegar');
  assert.equal(a.canClaim, true);
  assert.deepEqual(a.sections.today.items.map((i: any) => i.detail), ['Enviar proposta', 'Ligar'], 'tarefa vencida e retorno de hoje, por horário');
  assert.equal(a.sections.today.items[0].overdue, true);
  assert.equal(a.total, 1 + 1 + 1 + 2);
  assert.equal(a.canSwitchScope, false);
  assert.equal((await queue(brokerA, '?scope=team')).scope, 'mine', 'corretor não vê a equipe');

  // ── Corretor B: só o retorno dele e o que pode pegar ─────────────────────────────────────
  const b = await queue(brokerB);
  assert.equal(b.sections.waiting.count, 0);
  assert.equal(b.sections.firstContact.count, 0);
  assert.deepEqual(b.sections.today.items.map((i: any) => i.name.split(' ')[0]), ['Indicação']);

  // ── Gestão: minha carteira vazia + sem responsável; equipe vê tudo com o responsável ─────
  const mine = await queue(owner);
  assert.equal(mine.sections.waiting.count, 0);
  assert.deepEqual(names(mine.sections.unassigned), ['c3'], 'gestão decide quem atende');
  const teamView = await queue(owner, '?scope=team');
  assert.equal(teamView.scope, 'team');
  assert.equal(teamView.canSwitchScope, true);
  assert.deepEqual(names(teamView.sections.waiting), ['c1']);
  assert.equal(teamView.sections.waiting.items[0].responsible, `brokera ${tag}`);
  assert.deepEqual(teamView.sections.today.items.map((i: any) => i.name.split(' ')[0]).sort(), ['Indicação', 'Plantão', 'c2'].sort());

  // ── Assistente: vê a equipe, não pega ────────────────────────────────────────────────────
  const asst = await queue(assistant);
  assert.equal(asst.scope, 'team');
  assert.equal(asst.canClaim, false);
  assert.equal(asst.canSwitchScope, false);
  assert.deepEqual(names(asst.sections.waiting), ['c1']);

  // ── Respondeu → sai da fila ──────────────────────────────────────────────────────────────
  await prisma.message.create({ data: { conversationId: conv1.id, senderId: brokerA.id, content: 'Está sim!' } });
  assert.equal((await queue(brokerA)).sections.waiting.count, 0);
  void L3;
  console.log('action-queue.db: ok');
} finally {
  const leads = (await prisma.lead.findMany({ where: { organizationId: org.id }, select: { id: true } })).map((l) => l.id);
  await prisma.message.deleteMany({ where: { conversation: { propertyId: listing.id } } });
  await prisma.conversation.deleteMany({ where: { propertyId: listing.id } });
  await prisma.externalContact.deleteMany({ where: { organizationId: org.id } });
  await prisma.leadTask.deleteMany({ where: { leadId: { in: leads } } });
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
