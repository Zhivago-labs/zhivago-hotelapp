// Regressões da auditoria de vazamento de dados (05/12), contra o banco LOCAL com dados fictícios.
// Cada bloco reproduz um caminho que expunha dados e confere que agora está fechado.
// Cria tudo com um tag único e apaga no fim. Rodar: npx tsx tests/security-audit.db.ts
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { prisma } from '../src/lib/prisma.js';
import { usersRoutes } from '../src/routes/users.routes.js';
import { reviewsRoutes } from '../src/routes/reviews.routes.js';
import { leadsRoutes } from '../src/routes/leads.routes.js';
import { organizationsRoutes } from '../src/routes/organizations.routes.js';
import { chatRoutes } from '../src/routes/chat.routes.js';
import { authRoutes } from '../src/routes/auth.routes.js';
import bcrypt from 'bcryptjs';

if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '')) throw new Error('Só roda em banco local.');

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
for (const r of [usersRoutes, reviewsRoutes, leadsRoutes, organizationsRoutes, chatRoutes, authRoutes]) await app.register(r);

const tag = `sa${Date.now()}`;
let phoneSeq = 0;
const mk = (n: string, extra: Record<string, unknown> = {}) => prisma.user.create({
  data: { name: `${n} ${tag}`, email: `${n.toLowerCase()}.${tag}@test.local`, phone: `319${Date.now().toString().slice(-7)}${phoneSeq++}`, ...extra } as any,
});
const auth = (u: { id: string }) => ({ authorization: `Bearer ${app.jwt.sign({ id: u.id, role: 'USER', tokenVersion: 0 })}` });
const has = (v: unknown, key: string): boolean => Array.isArray(v) ? v.some((x) => has(x, key))
  : !!v && typeof v === 'object' && Object.entries(v).some(([k, x]) => (k === key && x != null && x !== '') || has(x, key));
const listing = (data: Record<string, unknown>) => prisma.listing.create({ data: {
  name: `Imovel ${tag}`, price: 1000, type: 'apartamento', category: 'aluguel', billingCycle: 'mês', operationType: 'MONTHLY_RENT', location: 'X', status: 'APPROVED', ...data,
} as any });

const host = await mk('Anfitriao');
const customer = await mk('Cliente');
const victim = await mk('Vitima');
const ownerA = await mk('DonaA', { accountType: 'AGENCY' });
const broker = await mk('Corretor', { accountType: 'AGENCY' });
const ownerB = await mk('DonaB', { accountType: 'AGENCY' });
const orgA = await prisma.organization.create({ data: { name: `Imob A ${tag}`, document: `${tag}a`, verified: true } });
const orgB = await prisma.organization.create({ data: { name: `Imob B ${tag}`, document: `${tag}b` } }); // não verificada
await prisma.organizationMember.create({ data: { userId: ownerA.id, organizationId: orgA.id, role: 'OWNER', receiveLeads: false } });
const mBroker = await prisma.organizationMember.create({ data: { userId: broker.id, organizationId: orgA.id, role: 'BROKER' } });
await prisma.organizationMember.create({ data: { userId: ownerB.id, organizationId: orgB.id, role: 'OWNER' } });
const pub = await listing({ ownerId: host.id });
const orgListing = await listing({ organizationId: orgA.id, agentId: broker.id });
const draftB = await listing({ organizationId: orgB.id, agentId: ownerB.id, status: 'DRAFT' });

try {
  // ── 3. Telefone pessoal público ──
  await prisma.review.create({ data: { listingId: pub.id, userId: customer.id, rating: 5, comment: 'ótimo' } });
  const reviews = await app.inject({ url: `/listings/${pub.id}/reviews` });
  assert.equal(reviews.statusCode, 200);
  assert.equal(reviews.json().length, 1);
  assert.equal(has(reviews.json(), 'userId'), false, 'avaliação não traz o id de quem avaliou');
  assert.equal(has(reviews.json(), 'bookingId'), false);
  assert.equal(reviews.json()[0].user.name, customer.name, 'nome e avatar continuam');
  const customerProfile = await app.inject({ url: `/users/${customer.id}` });
  assert.equal(customerProfile.json().user?.phone ?? null, null, 'cliente sem anúncio: sem telefone');
  const hostProfile = await app.inject({ url: `/users/${host.id}` });
  assert.equal(hostProfile.json().user.phone, host.phone, 'quem anuncia por conta própria mantém o telefone (WhatsApp)');
  assert.equal(has(hostProfile.json().reviews, 'userId'), false, 'avaliações do perfil sem id de quem avaliou');
  assert.equal(has(hostProfile.json().user, 'status'), false);
  await prisma.user.update({ where: { id: host.id }, data: { status: 'BANNED' } });
  assert.equal((await app.inject({ url: `/users/${host.id}` })).statusCode, 404, 'conta banida sem vitrine');

  // ── 2. Imobiliária não verificada não procura contas ──
  const lookupB = await app.inject({ method: 'POST', url: '/leads', headers: auth(ownerB), payload: { listingId: draftB.id, phone: victim.phone, source: 'PHONE' } });
  assert.equal(lookupB.statusCode, 403, lookupB.body);
  assert.equal(has(lookupB.json(), 'customer'), false);
  const byEmailB = await app.inject({ method: 'POST', url: '/leads', headers: auth(ownerB), payload: { listingId: draftB.id, email: victim.email, source: 'PHONE' } });
  assert.equal(byEmailB.statusCode, 403);
  assert.equal(await prisma.lead.count({ where: { userId: victim.id } }), 0, 'nada gravado');
  const extB = await prisma.externalContact.create({ data: { organizationId: orgB.id, name: `Fora ${tag}`, phone: victim.phone, channel: 'PHONE', createdById: (await prisma.organizationMember.findFirstOrThrow({ where: { userId: ownerB.id } })).id } });
  const previewB = await app.inject({ method: 'POST', url: `/external-contacts/${extB.id}/link-preview`, headers: auth(ownerB), payload: {} });
  assert.equal(previewB.statusCode, 403, previewB.body);
  const linkB = await app.inject({ method: 'POST', url: `/external-contacts/${extB.id}/link`, headers: auth(ownerB), payload: { userId: victim.id, listingId: draftB.id } });
  assert.equal(linkB.statusCode, 403, linkB.body);
  // Verificada continua podendo registrar quem ligou.
  const lookupA = await app.inject({ method: 'POST', url: '/leads', headers: auth(ownerA), payload: { listingId: orgListing.id, phone: victim.phone, source: 'PHONE' } });
  assert.equal(lookupA.statusCode, 201, lookupA.body);
  assert.equal(lookupA.json().customer.id, victim.id);

  // ── 8. Fila sem responsável: corretor não vê contato; gestão vê ──
  const queued = await mk('Fila');
  await prisma.lead.create({ data: { userId: queued.id, listingId: orgListing.id, organizationId: orgA.id, status: 'NEW' } });
  const qBroker = await app.inject({ url: '/leads/queue', headers: auth(broker) });
  assert.equal(qBroker.statusCode, 200, qBroker.body);
  assert.ok(qBroker.json().items.length >= 1);
  assert.equal(has(qBroker.json().items, 'email') || has(qBroker.json().items, 'phone'), false, 'corretor sem e-mail/telefone na fila');
  const qOwner = await app.inject({ url: '/leads/queue', headers: auth(ownerA) });
  assert.equal(has(qOwner.json().items, 'email'), true, 'gestão continua vendo o contato');

  // ── 12. Dados da organização por papel; assistente sem texto das mensagens ──
  await prisma.organization.update({ where: { id: orgA.id }, data: { joinCode: `J${tag}`.slice(0, 16) } });
  const meBroker = (await app.inject({ url: '/organizations/me', headers: auth(broker) })).json();
  assert.equal(has(meBroker.organization, 'joinCode') || has(meBroker.organization, 'document') || 'leadRoundRobinCursor' in meBroker.organization, false, 'corretor sem código/CNPJ');
  assert.equal(has((await app.inject({ url: '/organizations/me', headers: auth(ownerA) })).json().organization, 'joinCode'), true, 'proprietário mantém');
  const assistant = await mk('Assistente', { accountType: 'AGENCY' });
  await prisma.organizationMember.create({ data: { userId: assistant.id, organizationId: orgA.id, role: 'ASSISTANT' } });
  const waitLead = await prisma.lead.findFirstOrThrow({ where: { userId: victim.id, listingId: orgListing.id } }); // registrada acima pela dona A
  const waitConv = await prisma.conversation.create({ data: { propertyId: orgListing.id, leadId: waitLead.id, participants: { connect: [{ id: victim.id }] } } });
  await prisma.message.create({ data: { conversationId: waitConv.id, senderId: victim.id, content: 'texto sigiloso do cliente' } });
  const aq = await app.inject({ url: '/organizations/action-queue', headers: auth(assistant) });
  assert.equal(aq.statusCode, 200, aq.body);
  assert.ok(aq.body.includes('Mensagem do cliente'), 'assistente vê que o cliente espera');
  assert.equal(aq.body.includes('texto sigiloso'), false, 'assistente não lê o texto');
  assert.ok((await app.inject({ url: '/organizations/action-queue?scope=team', headers: auth(ownerA) })).body.includes('texto sigiloso'), 'gestão vê o trecho');

  // ── 10. Código de redefinição: tentativas esgotadas não voltam a zero ──
  await prisma.user.update({ where: { id: customer.id }, data: { resetToken: await bcrypt.hash('123456', 4), resetTokenExpiry: new Date(Date.now() + 10 * 60_000), resetAttempts: 5 } });
  const blocked = await app.inject({ method: 'POST', url: '/auth/reset-password', payload: { email: customer.email, token: '123456', newPassword: 'Nova@12345' } });
  assert.equal(blocked.statusCode, 429);
  const afterBlock = await prisma.user.findUniqueOrThrow({ where: { id: customer.id }, select: { resetToken: true, resetAttempts: true } });
  assert.equal(afterBlock.resetToken, null, 'código invalidado');
  assert.equal(afterBlock.resetAttempts, 5, 'contagem mantida');

  // ── 7. Chave curta do navegador: vale para a API, mas não gera outras ──
  const minted = await app.inject({ method: 'POST', url: '/auth/browser-token', headers: auth(customer) });
  assert.equal(minted.statusCode, 200, minted.body);
  const browserToken = minted.json().token as string;
  const claims = app.jwt.decode<{ kind: string; exp: number; iat: number }>(browserToken)!;
  assert.equal(claims.kind, 'browser');
  assert.ok(claims.exp - claims.iat <= 30 * 60, 'no máximo 30 minutos');
  const bAuth = { authorization: `Bearer ${browserToken}` };
  assert.equal((await app.inject({ url: '/auth/me', headers: bAuth })).statusCode, 200, 'chave curta funciona na API');
  assert.equal((await app.inject({ method: 'POST', url: '/auth/browser-token', headers: bAuth })).statusCode, 403, 'chave curta não renova a si mesma');

  // ── 4. Ex-corretor não volta a receber cliente de oportunidade encerrada ──
  const lead = await prisma.lead.create({ data: { userId: customer.id, listingId: orgListing.id, organizationId: orgA.id, status: 'WON', closedAt: new Date() } });
  await prisma.leadAssignment.create({ data: { leadId: lead.id, brokerId: mBroker.id } });
  const left = await app.inject({ method: 'POST', url: '/organizations/leave', headers: auth(broker) });
  assert.equal(left.statusCode, 200, left.body);
  const conv = await app.inject({ method: 'POST', url: '/conversations', headers: auth(customer), payload: { listingId: orgListing.id } });
  assert.ok([200, 201].includes(conv.statusCode), conv.body);
  const participants = await prisma.conversation.findUniqueOrThrow({ where: { id: conv.json().id }, select: { participants: { select: { id: true } } } });
  assert.equal(participants.participants.some((p) => p.id === broker.id), false, 'ex-corretor fora da conversa nova');
  assert.equal((await app.inject({ url: `/conversations/${conv.json().id}/messages`, headers: auth(broker) })).statusCode, 403);

  console.log('security-audit: ok');
} finally {
  const orgIds = [orgA.id, orgB.id];
  const users = (await prisma.user.findMany({ where: { email: { endsWith: `.${tag}@test.local` } }, select: { id: true } })).map((u) => u.id);
  const listingIds = (await prisma.listing.findMany({ where: { name: `Imovel ${tag}` }, select: { id: true } })).map((l) => l.id);
  const leadIds = (await prisma.lead.findMany({ where: { OR: [{ organizationId: { in: orgIds } }, { userId: { in: users } }] }, select: { id: true } })).map((l) => l.id);
  await prisma.message.deleteMany({ where: { conversation: { propertyId: { in: listingIds } } } });
  await prisma.conversation.deleteMany({ where: { propertyId: { in: listingIds } } });
  await prisma.externalContact.deleteMany({ where: { organizationId: { in: orgIds } } });
  for (const m of ['leadTask', 'leadInteraction', 'leadAssignment', 'leadEntry', 'visit'] as const) await (prisma[m] as any).deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
  await prisma.review.deleteMany({ where: { listingId: { in: listingIds } } });
  await prisma.listing.deleteMany({ where: { id: { in: listingIds } } });
  await prisma.organizationAuditLog.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.organizationMember.deleteMany({ where: { organizationId: { in: orgIds } } });
  await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
  await prisma.notification.deleteMany({ where: { userId: { in: users } } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  await app.close();
  await prisma.$disconnect();
}
