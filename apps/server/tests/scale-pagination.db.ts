// Paginação estável com bases maiores (P1 · Resposta previsível), contra o banco LOCAL:
// - Contatos: as ordenações calculadas no banco (esperando, próxima ação, atividade, entrada) batem
//   com a regra de referência, e percorrer as páginas traz todo mundo uma vez só;
// - histórico do chat: páginas de trás para a frente pelo cursor trazem todas as mensagens, sem
//   repetir nem pular — inclusive empatadas no mesmo instante e com mensagem nova chegando no meio;
// - sem `limit`, o histórico continua vindo inteiro (contrato do app).
// Cria dados com um tag único e apaga tudo no fim. Rodar: npx tsx tests/scale-pagination.db.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { prisma } from '../src/lib/prisma.js';
import { organizationsRoutes } from '../src/routes/organizations.routes.js';
import { chatRoutes } from '../src/routes/chat.routes.js';

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
await app.register(organizationsRoutes);
await app.register(chatRoutes);

const tag = `sp${Date.now()}`;
const PAGE = 50; // CONTACTS_PAGE
const day = (d: number) => new Date(Date.UTC(2026, 0, 1) + d * 86_400_000);
const users = Array.from({ length: 130 }, (_, i) => ({ id: randomUUID(), name: `Cliente ${String(i).padStart(3, '0')} ${tag}`, email: `c${i}.${tag}@test.local` }));
const [manager, broker] = [{ id: randomUUID(), name: `Gerente ${tag}`, email: `ger.${tag}@test.local` }, { id: randomUUID(), name: `Corretor ${tag}`, email: `cor.${tag}@test.local` }];
await prisma.user.createMany({ data: [...users, manager, broker] });
const org = await prisma.organization.create({ data: { name: `Imob ${tag}`, document: tag } });
await prisma.organizationMember.create({ data: { userId: manager.id, organizationId: org.id, role: 'MANAGER' } });
const mBroker = await prisma.organizationMember.create({ data: { userId: broker.id, organizationId: org.id, role: 'BROKER' } });
const listings = await Promise.all([0, 1].map((i) => prisma.listing.create({ data: { name: `Imóvel ${i} ${tag}`, price: 1000, type: 'casa', location: 'X', operationType: 'MONTHLY_RENT', category: 'aluguel', billingCycle: 'mês', status: 'APPROVED', organizationId: org.id } as any })));

// 130 clientes, alguns com duas oportunidades (dois imóveis) → 130 pessoas, ~170 oportunidades.
// Datas com empates de propósito (vários no mesmo dia) para exercitar o desempate por id.
const leads = users.flatMap((u, i) => (i % 3 === 0 ? [0, 1] : [i % 2]).map((li) => ({
  id: randomUUID(), userId: u.id, listingId: listings[li]!.id, organizationId: org.id, status: 'NEW',
  createdAt: day(i % 17), lastActivityAt: day(30 + (i % 11)), queuedAt: i % 7 === 0 ? day(i % 5) : null,
})));
await prisma.lead.createMany({ data: leads });
const assignments = leads.filter((_, i) => i % 4 !== 0).map((l, i) => ({
  id: randomUUID(), leadId: l.id, brokerId: mBroker.id, assignedAt: day(i % 9), firstContactAt: i % 3 === 0 ? day(20) : null,
}));
await prisma.leadAssignment.createMany({ data: assignments });
const future = (d: number) => new Date(Date.now() + d * 86_400_000);
await prisma.leadTask.createMany({ data: leads.filter((_, i) => i % 5 === 0).map((l, i) => ({ leadId: l.id, memberId: mBroker.id, title: 't', dueAt: future(1 + (i % 6)) })) });
await prisma.leadTask.createMany({ data: leads.filter((_, i) => i % 5 === 1).map((l) => ({ leadId: l.id, memberId: mBroker.id, title: 'feita', dueAt: future(-3), completedAt: new Date() })) });
await prisma.visit.createMany({ data: leads.filter((_, i) => i % 6 === 0).map((l, i) => ({ leadId: l.id, brokerId: mBroker.id, scheduledAt: future(2 + (i % 4)), status: 'SCHEDULED' })) });
await prisma.visit.createMany({ data: leads.filter((_, i) => i % 6 === 1).map((l) => ({ leadId: l.id, brokerId: mBroker.id, scheduledAt: future(1), status: 'CANCELLED' })) });

const auth = (u: { id: string }) => ({ authorization: `Bearer ${app.jwt.sign({ id: u.id, role: 'USER', tokenVersion: 0 })}` });
const contacts = async (qs: string) => {
  const r = await app.inject({ url: `/organizations/contacts?${qs}`, headers: auth(manager) });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
const walk = async (qs: string, key: (item: any) => string) => {
  const first = await contacts(qs);
  const all: string[] = first.items.map(key);
  for (let page = 2; page <= Math.ceil(first.total / PAGE); page++) all.push(...(await contacts(`${qs}&page=${page}`)).items.map(key));
  return { total: first.total, all };
};

let conversationId = '';
try {
  // ── Contatos · oportunidades nas ordenações derivadas: referência = a regra antiga, em JS ──
  const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const reference = async (sort: 'waiting' | 'nextAction') => {
    const keys = await prisma.lead.findMany({
      where: { organizationId: org.id },
      select: {
        id: true, createdAt: true, queuedAt: true,
        assignments: { where: { unassignedAt: null }, select: { assignedAt: true, firstContactAt: true } },
        tasks: { where: { completedAt: null, dueAt: { not: null } }, orderBy: { dueAt: 'asc' }, take: 1, select: { dueAt: true } },
        visits: { where: { scheduledAt: { gte: new Date() }, status: { in: ['SCHEDULED', 'CONFIRMED'] } }, orderBy: { scheduledAt: 'asc' }, take: 1, select: { scheduledAt: true } },
      },
    });
    const keyOf = (k: (typeof keys)[number]): [number, number] => {
      if (sort === 'nextAction') {
        const times = [k.tasks[0]?.dueAt?.getTime(), k.visits[0]?.scheduledAt.getTime()].filter((t): t is number => t !== undefined);
        return [0, times.length ? Math.min(...times) : Number.POSITIVE_INFINITY];
      }
      const a = k.assignments[0];
      return [a?.firstContactAt ? 1 : 0, (a?.assignedAt ?? k.queuedAt ?? k.createdAt).getTime()];
    };
    return keys.map((k) => ({ id: k.id, key: keyOf(k) }))
      .sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || byId(a.id, b.id)).map((k) => k.id);
  };
  for (const sort of ['waiting', 'nextAction'] as const) {
    const { total, all } = await walk(`view=opportunities&sort=${sort}`, (item) => item.id);
    assert.equal(total, leads.length);
    assert.equal(new Set(all).size, leads.length, `${sort}: cada oportunidade aparece uma vez`);
    assert.deepEqual(all, await reference(sort), `${sort}: mesma ordem da regra de referência`);
  }

  // ── Contatos · pessoas: ordem por atividade/entrada no banco, páginas sem repetir nem pular ──
  for (const sort of ['activity', 'created', 'name'] as const) {
    const { total, all } = await walk(`view=people&sort=${sort}`, (item) => item.id);
    assert.equal(total, users.length);
    assert.equal(new Set(all).size, users.length, `pessoas/${sort}: todo mundo uma vez`);
  }
  const people = (await walk('view=people&sort=activity', (item) => `${item.lastActivityAt}|${item.id}`)).all;
  const expected = users.map((u) => {
    const mine = leads.filter((l) => l.userId === u.id);
    return `${new Date(Math.max(...mine.map((l) => l.lastActivityAt.getTime()))).toISOString()}|${u.id}`;
  }).sort((a, b) => (a.split('|')[0]! < b.split('|')[0]! ? 1 : a.split('|')[0]! > b.split('|')[0]! ? -1 : byId(a.split('|')[1]!, b.split('|')[1]!)));
  assert.deepEqual(people, expected, 'pessoas: mais recente primeiro, desempate por id');
  const firstPage = await contacts('view=people&sort=activity');
  assert.equal(firstPage.items[0].matchedOpportunities, leads.filter((l) => l.userId === firstPage.items[0].id).length, 'agregados da pessoa vêm certos');

  // ── Histórico do chat em páginas ────────────────────────────────────────────────────────────
  const customer = users[0]!;
  const conv = await prisma.conversation.create({ data: { propertyId: listings[0]!.id, participants: { connect: [{ id: customer.id }, { id: broker.id }] } } });
  conversationId = conv.id;
  const base = Date.UTC(2026, 5, 1);
  // 137 mensagens; a cada 10, três no mesmo milissegundo (empate de createdAt).
  await prisma.message.createMany({ data: Array.from({ length: 137 }, (_, i) => ({
    id: randomUUID(), conversationId: conv.id, senderId: i % 2 ? broker.id : customer.id, content: `m${i}`, createdAt: new Date(base + Math.floor(i / 3) * 1000 * (i % 10 < 3 ? 0 : 1) + i * 10),
  })) });
  const msgs = (qs: string) => app.inject({ url: `/conversations/${conv.id}/messages${qs}`, headers: auth(customer) });
  const full = (await msgs('')).json() as any[];
  assert.ok(Array.isArray(full), 'sem limit: array inteiro (app)');
  assert.equal(full.length, 137);

  let page = (await msgs('?limit=40')).json();
  assert.equal(page.messages.length, 40);
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.messages.map((m: any) => m.id), full.slice(-40).map((m) => m.id), 'primeira página = as 40 mais recentes, em ordem de envio');
  const walked: string[] = page.messages.map((m: any) => m.id);
  // Mensagem nova chegando enquanto a pessoa sobe no histórico não desloca as páginas antigas.
  await prisma.message.create({ data: { conversationId: conv.id, senderId: broker.id, content: 'nova' } });
  while (page.hasMore) {
    page = (await msgs(`?limit=40&before=${page.nextBefore}`)).json();
    walked.unshift(...page.messages.map((m: any) => m.id));
  }
  assert.deepEqual(walked, full.map((m) => m.id), 'todas as mensagens, uma vez, na ordem');
  assert.equal(page.nextBefore, null);
  assert.equal((await msgs('?limit=0')).statusCode, 400);
  assert.equal((await msgs('?limit=10&before=nao-existe')).statusCode, 400);
  // Quem não participa não pagina a conversa dos outros.
  assert.equal((await app.inject({ url: `/conversations/${conv.id}/messages?limit=10`, headers: auth(users[5]!) })).statusCode, 403);

  console.log('scale-pagination.db: ok');
} finally {
  if (conversationId) {
    await prisma.message.deleteMany({ where: { conversationId } });
    await prisma.conversation.delete({ where: { id: conversationId } });
  }
  const leadIds = leads.map((l) => l.id);
  for (const m of ['leadTask', 'visit', 'leadAssignment', 'leadEntry', 'leadInteraction'] as const) await (prisma[m] as any).deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
  await prisma.listing.deleteMany({ where: { id: { in: listings.map((l) => l.id) } } });
  await prisma.organizationMember.deleteMany({ where: { organizationId: org.id } });
  await prisma.organization.delete({ where: { id: org.id } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `.${tag}@test.local` } } });
  await app.close();
  await prisma.$disconnect();
}
