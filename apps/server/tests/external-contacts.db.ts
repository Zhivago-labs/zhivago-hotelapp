// Contatos de fora do site (P1 · CRM para quem atende fora do site), contra o banco LOCAL: registrar
// sem conta nem imóvel, quem vê e quem altera, vincular em dois passos (procurar → confirmar) virando
// oportunidade com tarefa do próximo passo, vínculo repetido, conta trocada no meio, arquivar.
// Cria dados com um tag único e apaga tudo no fim. Rodar: npx tsx tests/external-contacts.db.ts
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { prisma } from '../src/lib/prisma.js';
import { leadsRoutes } from '../src/routes/leads.routes.js';

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
await app.register(leadsRoutes);

const tag = `ext${Date.now()}`;
const mk = (n: string, phone?: string) =>
  prisma.user.create({ data: { name: `${n} ${tag}`, email: `${n}.${tag}@test.local`, phone: phone ?? null } });
const [owner, brokerA, brokerB, assistant, outsider] = await Promise.all(['owner', 'brokera', 'brokerb', 'assistant', 'outsider'].map((n) => mk(n)));
// Telefone único por execução (o vínculo por telefone exige uma única conta).
const phoneDigits = `319${String(Date.now()).slice(-8)}`;
const customer = await mk('cliente', `(${phoneDigits.slice(0, 2)}) ${phoneDigits.slice(2, 7)}-${phoneDigits.slice(7)}`);

const org = await prisma.organization.create({ data: { name: `Imob ${tag}`, document: tag, verified: true } });
const otherOrg = await prisma.organization.create({ data: { name: `Outra ${tag}`, document: `${tag}b` } });
const mem = (u: { id: string }, role: string, organizationId = org.id) => prisma.organizationMember.create({ data: { userId: u.id, role, organizationId } });
const mOwner = await mem(owner, 'OWNER');
const mA = await mem(brokerA, 'BROKER');
const mB = await mem(brokerB, 'BROKER');
await mem(assistant, 'ASSISTANT');
await mem(outsider, 'OWNER', otherOrg.id);
const listing = await prisma.listing.create({ data: { name: `Apto ${tag}`, price: 1, type: 'apartamento', category: 'venda', location: 'X', organizationId: org.id, status: 'APPROVED', operationType: 'SALE' } as any });
const foreignListing = await prisma.listing.create({ data: { name: `Fora ${tag}`, price: 1, type: 'casa', category: 'venda', location: 'X', organizationId: otherOrg.id, status: 'APPROVED', operationType: 'SALE' } as any });

const tok = (u: { id: string }) => app.jwt.sign({ id: u.id, role: 'USER', tokenVersion: 0 });
const call = async (u: { id: string }, method: string, url: string, payload?: object) => {
  const r = await app.inject({ method: method as never, url, payload, headers: { authorization: `Bearer ${tok(u)}` } });
  let body: any = null; try { body = r.json(); } catch { /* vazio */ }
  return { status: r.statusCode, body };
};

try {
  // ── Registrar sem conta e sem imóvel ─────────────────────────────────────────────────────
  assert.equal((await call(assistant, 'POST', '/external-contacts', { name: 'X', phone: '1', channel: 'PHONE' })).status, 403, 'assistente não registra');
  assert.equal((await call(brokerA, 'POST', '/external-contacts', { name: 'Sem meio', channel: 'PHONE' })).status, 400, 'exige telefone ou e-mail');
  assert.equal((await call(brokerA, 'POST', '/external-contacts', { name: 'Imóvel alheio', phone: '1', channel: 'PHONE', listingId: foreignListing.id })).status, 400);

  const tomorrow = new Date(Date.now() + 86400000).toISOString();
  const c1 = await call(brokerA, 'POST', '/external-contacts', {
    name: 'Ana do plantão', phone: customer.phone, channel: 'WALK_IN', interest: '2 quartos no Centro', nextStep: 'Ligar com opções', nextStepAt: tomorrow,
    responsibleId: mB.id, // corretor não escolhe outro responsável: fica com ele mesmo
  });
  assert.equal(c1.status, 201, JSON.stringify(c1.body));
  assert.equal(c1.body.responsibleId, mA.id, 'corretor fica responsável pelo que registra');
  assert.equal(c1.body.listingId, null);
  assert.equal(c1.body.canEdit, true);

  const c2 = await call(owner, 'POST', '/external-contacts', { name: 'Bruno indicação', email: `ninguem.${tag}@test.local`, channel: 'REFERRAL', responsibleId: mB.id });
  assert.equal(c2.status, 201, JSON.stringify(c2.body));
  assert.equal(c2.body.responsibleId, mB.id, 'gestão indica o responsável');

  // ── Quem vê ──────────────────────────────────────────────────────────────────────────────
  const ids = (b: any) => b.items.map((i: any) => i.id).sort();
  assert.deepEqual(ids((await call(owner, 'GET', '/external-contacts')).body), [c1.body.id, c2.body.id].sort(), 'gestão vê todos');
  assert.deepEqual(ids((await call(assistant, 'GET', '/external-contacts')).body), [c1.body.id, c2.body.id].sort(), 'assistente vê todos');
  const asA = (await call(brokerA, 'GET', '/external-contacts')).body;
  assert.deepEqual(ids(asA), [c1.body.id], 'corretor vê só os seus');
  assert.equal(asA.totals.OPEN, 1);
  assert.equal((await call(outsider, 'GET', '/external-contacts')).body.items.length, 0, 'outra imobiliária não vê');
  assert.equal((await call(assistant, 'GET', '/external-contacts')).body.items.every((i: any) => i.canEdit === false), true);
  // Busca por nome e por telefone com pontuação diferente.
  assert.deepEqual(ids((await call(owner, 'GET', `/external-contacts?search=${encodeURIComponent('ana do')}`)).body), [c1.body.id]);
  assert.deepEqual(ids((await call(owner, 'GET', `/external-contacts?search=${customer.phone!.slice(0, 9)}`)).body), [c1.body.id]);

  // ── Quem altera ──────────────────────────────────────────────────────────────────────────
  assert.equal((await call(brokerA, 'PATCH', `/external-contacts/${c2.body.id}`, { nextStep: 'x' })).status, 404, 'corretor não altera o que não vê');
  assert.equal((await call(assistant, 'PATCH', `/external-contacts/${c1.body.id}`, { nextStep: 'x' })).status, 403);
  assert.equal((await call(brokerA, 'PATCH', `/external-contacts/${c1.body.id}`, { responsibleId: mB.id })).status, 403, 'só a gestão troca o responsável');
  assert.equal((await call(brokerA, 'PATCH', `/external-contacts/${c1.body.id}`, { phone: null })).status, 400, 'não fica sem meio de contato');
  const edited = await call(brokerA, 'PATCH', `/external-contacts/${c1.body.id}`, { interest: '2 ou 3 quartos no Centro' });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.interest, '2 ou 3 quartos no Centro');
  assert.equal(edited.body.nextStep, 'Ligar com opções', 'o que não veio no corpo fica igual');

  // ── Vincular: procurar ───────────────────────────────────────────────────────────────────
  const notFound = await call(owner, 'POST', `/external-contacts/${c2.body.id}/link-preview`, {});
  assert.equal(notFound.status, 404, 'e-mail do contato sem conta');
  const preview = await call(brokerA, 'POST', `/external-contacts/${c1.body.id}/link-preview`, {});
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.customer.id, customer.id, 'achou pela telefone do próprio contato');
  assert.ok(preview.body.customer.email.includes('•••'), 'e-mail mascarado');
  assert.equal(preview.body.customer.phone, `•••• ${phoneDigits.slice(-4)}`);

  // ── Vincular: confirmar ──────────────────────────────────────────────────────────────────
  const lookup = preview.body.lookup;
  assert.equal((await call(brokerA, 'POST', `/external-contacts/${c1.body.id}/link`, { ...lookup, userId: customer.id })).status, 400, 'sem imóvel não vira oportunidade');
  assert.equal((await call(brokerA, 'POST', `/external-contacts/${c1.body.id}/link`, { ...lookup, userId: owner.id, listingId: listing.id })).status, 409, 'conta diferente da encontrada');
  const linked = await call(brokerA, 'POST', `/external-contacts/${c1.body.id}/link`, { ...lookup, userId: customer.id, listingId: listing.id });
  assert.equal(linked.status, 200, JSON.stringify(linked.body));
  assert.equal(linked.body.created, true);
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: linked.body.leadId }, include: { entries: true, tasks: true, assignments: { where: { unassignedAt: null } } } });
  assert.equal(lead.userId, customer.id);
  assert.equal(lead.listingId, listing.id);
  assert.equal(lead.source, 'WALK_IN', 'origem = canal do contato');
  assert.ok(lead.entries[0]?.note?.includes('2 ou 3 quartos no Centro'), 'interesse vai como nota da entrada');
  assert.equal(lead.tasks[0]?.title, 'Ligar com opções', 'próximo passo vira tarefa');
  assert.equal(lead.tasks[0]?.assigneeId, mA.id);
  assert.equal(lead.assignments[0]?.brokerId, mA.id, 'responsável do contato fica com a oportunidade');
  const after = await prisma.externalContact.findUniqueOrThrow({ where: { id: c1.body.id } });
  assert.equal(after.status, 'LINKED');
  assert.equal(after.linkedLeadId, lead.id);
  assert.equal(after.linkedUserId, customer.id);

  assert.equal((await call(brokerA, 'POST', `/external-contacts/${c1.body.id}/link`, { ...lookup, userId: customer.id, listingId: listing.id })).status, 409, 'vínculo repetido');
  assert.equal((await call(brokerA, 'PATCH', `/external-contacts/${c1.body.id}`, { nextStep: 'x' })).status, 409, 'vinculado segue pela ficha');
  assert.deepEqual(ids((await call(brokerA, 'GET', '/external-contacts?status=LINKED')).body), [c1.body.id]);

  // ── Arquivar e reativar ──────────────────────────────────────────────────────────────────
  const archived = await call(owner, 'PATCH', `/external-contacts/${c2.body.id}`, { status: 'ARCHIVED' });
  assert.equal(archived.status, 200);
  assert.ok(archived.body.archivedAt);
  assert.equal((await call(owner, 'POST', `/external-contacts/${c2.body.id}/link-preview`, {})).status, 409, 'arquivado não vincula');
  assert.equal((await call(owner, 'GET', '/external-contacts')).body.totals.ARCHIVED, 1);
  const reopened = await call(owner, 'PATCH', `/external-contacts/${c2.body.id}`, { status: 'OPEN' });
  assert.equal(reopened.body.archivedAt, null);

  console.log('external-contacts.db: ok');
} finally {
  const leads = await prisma.lead.findMany({ where: { organizationId: org.id }, select: { id: true } });
  const leadIds = leads.map((l) => l.id);
  await prisma.externalContact.deleteMany({ where: { organizationId: { in: [org.id, otherOrg.id] } } });
  await prisma.leadTask.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.leadInteraction.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.leadAssignment.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.leadEntry.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
  await prisma.listing.deleteMany({ where: { id: { in: [listing.id, foreignListing.id] } } });
  await prisma.organizationAuditLog.deleteMany({ where: { organizationId: { in: [org.id, otherOrg.id] } } });
  await prisma.organizationMember.deleteMany({ where: { organizationId: { in: [org.id, otherOrg.id] } } });
  await prisma.organization.deleteMany({ where: { id: { in: [org.id, otherOrg.id] } } });
  await prisma.notification.deleteMany({ where: { user: { email: { endsWith: `${tag}@test.local` } } } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `${tag}@test.local` } } });
  await app.close();
  await prisma.$disconnect();
}
