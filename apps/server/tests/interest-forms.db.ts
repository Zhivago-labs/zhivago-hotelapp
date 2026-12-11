// Fichas de interesse, contra o banco LOCAL: quem gera, quem vê e quem cancela; o que o link público
// mostra; envio único (dois envios ao mesmo tempo criam um só contato); vencida, cancelada e imóvel
// fora do ar; o contato de fora do site criado com imóvel, canal e responsável; aviso ao corretor.
// Cria dados com um tag único e apaga tudo no fim. Rodar: npx tsx tests/interest-forms.db.ts
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { prisma } from '../src/lib/prisma.js';
import { interestFormsRoutes } from '../src/routes/interest-forms.routes.js';
import { leadsRoutes } from '../src/routes/leads.routes.js';

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
await app.register(interestFormsRoutes);
await app.register(leadsRoutes);

const tag = `fic${Date.now()}`;
const mk = (n: string) => prisma.user.create({ data: { name: `${n} ${tag}`, email: `${n}.${tag}@test.local` } });
const [owner, brokerA, brokerB, assistant, outsider] = await Promise.all(['owner', 'brokera', 'brokerb', 'assistant', 'outsider'].map(mk));
const org = await prisma.organization.create({ data: { name: `Imob ${tag}`, document: tag, verified: true } });
const otherOrg = await prisma.organization.create({ data: { name: `Outra ${tag}`, document: `${tag}b` } });
const mem = (u: { id: string }, role: string, organizationId = org.id) => prisma.organizationMember.create({ data: { userId: u.id, role, organizationId } });
const mOwner = await mem(owner, 'OWNER');
const mA = await mem(brokerA, 'BROKER');
await mem(brokerB, 'BROKER');
await mem(assistant, 'ASSISTANT');
await mem(outsider, 'OWNER', otherOrg.id);
const mkListing = (name: string, organizationId: string, status = 'APPROVED') =>
  prisma.listing.create({ data: { name: `${name} ${tag}`, price: 350000, type: 'casa', category: 'venda', location: 'X', bairro: 'Caladinho', cidade: 'Coronel Fabriciano', uf: 'MG', organizationId, status, operationType: 'SALE' } as any });
const listing = await mkListing('Casa', org.id);
const draft = await mkListing('Rascunho', org.id, 'DRAFT');
const foreign = await mkListing('Fora', otherOrg.id);

const tok = (u: { id: string }) => app.jwt.sign({ id: u.id, role: 'USER', tokenVersion: 0 });
const call = async (u: { id: string } | null, method: string, url: string, payload?: object) => {
  const r = await app.inject({ method: method as never, url, payload, headers: u ? { authorization: `Bearer ${tok(u)}` } : {} });
  let body: any = null; try { body = r.json(); } catch { /* vazio */ }
  return { status: r.statusCode, body };
};
const answer = { name: 'Ana Souza', phone: '(31) 98888-7777', email: 'ana@example.com', consent: true };

try {
  // ── Gerar ────────────────────────────────────────────────────────────────────────────────
  assert.equal((await call(assistant, 'POST', '/interest-forms', { listingId: listing.id })).status, 403, 'assistente não gera');
  assert.equal((await call(brokerA, 'POST', '/interest-forms', { listingId: foreign.id })).status, 400, 'imóvel de outra imobiliária');
  assert.equal((await call(brokerA, 'POST', '/interest-forms', { listingId: draft.id })).status, 400, 'imóvel fora do ar');
  assert.equal((await call(brokerA, 'POST', '/interest-forms', { listingId: listing.id, contactPhone: '9999' })).status, 400, 'telefone sem DDD');

  const f1 = await call(brokerA, 'POST', '/interest-forms', { listingId: listing.id, contactName: 'Ana', contactPhone: '(31) 98888-7777', askVisit: true });
  assert.equal(f1.status, 201, JSON.stringify(f1.body));
  assert.equal(f1.body.state, 'PENDING');
  assert.equal(f1.body.responsible.id, mA.id, 'quem gera fica responsável');
  assert.equal(f1.body.channel, 'WHATSAPP');
  assert.equal(f1.body.token.length, 32);
  const f2 = await call(owner, 'POST', '/interest-forms', { listingId: listing.id });
  assert.equal(f2.status, 201);

  // ── Quem vê ──────────────────────────────────────────────────────────────────────────────
  const ids = (b: any) => b.items.map((i: any) => i.id).sort();
  assert.deepEqual(ids((await call(owner, 'GET', '/interest-forms')).body), [f1.body.id, f2.body.id].sort(), 'gestão vê todas');
  const asAssistant = (await call(assistant, 'GET', '/interest-forms')).body;
  assert.equal(asAssistant.items.length, 2, 'assistente vê todas');
  assert.equal(asAssistant.items.every((i: any) => i.token === null && i.canCancel === false), true, 'assistente não recebe o link nem cancela');
  assert.deepEqual(ids((await call(brokerA, 'GET', '/interest-forms')).body), [f1.body.id], 'corretor vê só as suas');
  assert.equal((await call(brokerB, 'GET', '/interest-forms')).body.items.length, 0);
  assert.equal((await call(outsider, 'GET', '/interest-forms')).body.items.length, 0, 'outra imobiliária não vê');
  assert.equal((await call(brokerB, 'POST', `/interest-forms/${f1.body.id}/cancel`)).status, 404, 'corretor não cancela o que não vê');

  // ── Link público ─────────────────────────────────────────────────────────────────────────
  assert.equal((await call(null, 'GET', '/public/interest-forms/curto')).status, 404);
  assert.equal((await call(null, 'GET', `/public/interest-forms/${'x'.repeat(32)}`)).status, 404);
  const pub = await call(null, 'GET', `/public/interest-forms/${f1.body.token}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.body.state, 'PENDING');
  assert.equal(pub.body.organization.name, org.name);
  assert.equal(pub.body.listing.id, listing.id);
  assert.equal(pub.body.listing.bairro, 'Caladinho');
  assert.equal(pub.body.askVisit, true);
  assert.equal(pub.body.contactName, 'Ana');
  const raw = JSON.stringify(pub.body);
  assert.ok(!raw.includes('98888') && !raw.includes(mA.id) && !raw.includes(org.id), 'link não expõe telefone anotado, corretor nem ids internos');

  // ── Envio ────────────────────────────────────────────────────────────────────────────────
  assert.equal((await call(null, 'POST', `/public/interest-forms/${f1.body.token}`, { ...answer, consent: false })).status, 400, 'exige autorização');
  assert.equal((await call(null, 'POST', `/public/interest-forms/${f1.body.token}`, { ...answer, phone: '123' })).status, 400, 'telefone com DDD');
  assert.equal((await call(null, 'POST', `/public/interest-forms/${f1.body.token}`, { ...answer, visitDate: '2020-01-01' })).status, 400, 'dia passado');
  const visitDate = new Date(Date.now() + 3 * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  // Dois envios ao mesmo tempo (clique duplo / duas abas): um só vale.
  const [s1, s2] = await Promise.all([
    call(null, 'POST', `/public/interest-forms/${f1.body.token}`, { ...answer, visitDate, visitPeriod: 'AFTERNOON', message: 'Posso levar meu marido?' }),
    call(null, 'POST', `/public/interest-forms/${f1.body.token}`, { ...answer, visitDate, visitPeriod: 'AFTERNOON' }),
  ]);
  assert.deepEqual([s1.status, s2.status].sort(), [201, 409], `um envio só: ${s1.status}/${s2.status}`);
  const contacts = await prisma.externalContact.findMany({ where: { organizationId: org.id } });
  assert.equal(contacts.length, 1, 'um contato só');
  const c = contacts[0]!;
  assert.equal(c.name, 'Ana Souza');
  assert.equal(c.channel, 'WHATSAPP');
  assert.equal(c.listingId, listing.id);
  assert.equal(c.responsibleId, mA.id);
  assert.equal(c.createdById, mA.id);
  assert.equal(c.status, 'OPEN');
  assert.ok(c.nextStep?.startsWith('Confirmar visita ('), c.nextStep ?? '');
  assert.ok(c.nextStepAt && c.nextStepAt.getTime() <= Date.now(), 'entra hoje em Precisa de mim');
  assert.ok(c.note?.includes('Preferência de visita:') && c.note.includes('à tarde'), c.note ?? '');

  const again = await call(null, 'GET', `/public/interest-forms/${f1.body.token}`);
  assert.equal(again.body.state, 'RECEIVED');
  assert.equal(again.body.listing, undefined, 'depois de enviada não mostra mais o imóvel');
  assert.equal((await call(null, 'POST', `/public/interest-forms/${f1.body.token}`, answer)).status, 409);

  const listA = (await call(brokerA, 'GET', '/interest-forms?status=RECEIVED')).body;
  assert.equal(listA.items.length, 1);
  assert.equal(listA.items[0].state, 'RECEIVED');
  assert.equal(listA.items[0].token, null, 'recebida não devolve o link');
  assert.equal(listA.items[0].externalContact.id, c.id);
  assert.equal((await call(brokerA, 'POST', `/interest-forms/${f1.body.id}/cancel`)).status, 409, 'recebida não cancela');

  // O contato aparece em "Fora do site" marcado como vindo da ficha.
  const ext = (await call(brokerA, 'GET', '/external-contacts')).body;
  assert.equal(ext.items[0].id, c.id);
  assert.ok(ext.items[0].interestForm?.id === f1.body.id, 'contato marcado como vindo da ficha');

  // Aviso ao corretor responsável.
  const notes = await prisma.notification.findMany({ where: { userId: brokerA.id, type: 'INTEREST_FORM' } });
  assert.equal(notes.length, 1);

  // ── Cancelada, vencida, imóvel fora do ar ────────────────────────────────────────────────
  assert.equal((await call(assistant, 'POST', `/interest-forms/${f2.body.id}/cancel`)).status, 403, 'assistente não cancela');
  assert.equal((await call(owner, 'POST', `/interest-forms/${f2.body.id}/cancel`)).status, 204);
  assert.equal((await call(null, 'GET', `/public/interest-forms/${f2.body.token}`)).body.state, 'CANCELED');
  assert.equal((await call(null, 'POST', `/public/interest-forms/${f2.body.token}`, answer)).status, 410);

  const f3 = await call(brokerA, 'POST', '/interest-forms', { listingId: listing.id });
  await prisma.interestForm.update({ where: { id: f3.body.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await call(null, 'GET', `/public/interest-forms/${f3.body.token}`)).body.state, 'EXPIRED');
  assert.equal((await call(null, 'POST', `/public/interest-forms/${f3.body.token}`, answer)).status, 410);
  const pendingA = (await call(brokerA, 'GET', '/interest-forms?status=PENDING')).body;
  assert.equal(pendingA.items.length, 0, 'vencida não conta como aguardando');
  assert.equal(pendingA.totals.ALL, 2);

  const f4 = await call(brokerA, 'POST', '/interest-forms', { listingId: listing.id });
  await prisma.listing.update({ where: { id: listing.id }, data: { status: 'SOLD' } });
  const sold = await call(null, 'GET', `/public/interest-forms/${f4.body.token}`);
  assert.equal(sold.body.state, 'UNAVAILABLE');
  assert.equal(sold.body.listing, undefined);
  assert.equal((await call(null, 'POST', `/public/interest-forms/${f4.body.token}`, answer)).status, 410);
  await prisma.listing.update({ where: { id: listing.id }, data: { status: 'APPROVED' } });

  // Responsável que saiu da equipe: o contato chega sem responsável (a gestão vê e distribui).
  const f5 = await call(brokerA, 'POST', '/interest-forms', { listingId: listing.id });
  await prisma.organizationMember.update({ where: { id: mA.id }, data: { status: 'INACTIVE' } });
  assert.equal((await call(null, 'POST', `/public/interest-forms/${f5.body.token}`, { ...answer, name: 'Bruno' })).status, 201);
  const bruno = await prisma.externalContact.findFirst({ where: { organizationId: org.id, name: 'Bruno' } });
  assert.equal(bruno?.responsibleId, null);
  assert.ok((await call(owner, 'GET', '/external-contacts')).body.items.some((i: any) => i.id === bruno?.id), 'gestão vê o contato sem responsável');

  console.log('✔ fichas de interesse: todos os cenários passaram');
} finally {
  await prisma.notification.deleteMany({ where: { userId: { in: [owner.id, brokerA.id, brokerB.id, assistant.id, outsider.id] } } });
  await prisma.interestForm.deleteMany({ where: { organizationId: { in: [org.id, otherOrg.id] } } });
  await prisma.externalContact.deleteMany({ where: { organizationId: { in: [org.id, otherOrg.id] } } });
  await prisma.listing.deleteMany({ where: { id: { in: [listing.id, draft.id, foreign.id] } } });
  await prisma.organizationMember.deleteMany({ where: { organizationId: { in: [org.id, otherOrg.id] } } });
  await prisma.organization.deleteMany({ where: { id: { in: [org.id, otherOrg.id] } } });
  await prisma.user.deleteMany({ where: { id: { in: [owner.id, brokerA.id, brokerB.id, assistant.id, outsider.id] } } });
  await prisma.$disconnect();
}
