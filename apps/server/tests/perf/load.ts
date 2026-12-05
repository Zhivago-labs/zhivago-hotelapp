// Carga representativa + medição de p50/p95 (P1 · Resposta previsível com bases maiores).
// Cria, no banco LOCAL (nunca rode apontando para produção), uma imobiliária grande e um catálogo
// grande, mede as rotas mais usadas pelo site e pelo app em processo (sem rede) e apaga tudo no fim.
//
//   npx tsx tests/perf/load.ts                 # escala 1: ~2.400 imóveis, 4.000 clientes,
//                                              # 8.000 oportunidades, ~120.000 mensagens
//   LOAD_SCALE=2 npx tsx tests/perf/load.ts    # o dobro
//   LOAD_RUNS=40 ... / --keep (não apaga) / --budget (falha se algum p95 passar do orçamento)
//   LOAD_ONLY=contatos ...                     # só as rotas cujo nome contém o texto
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { prisma } from '../../src/lib/prisma.js';
import { listingsRoutes } from '../../src/routes/listings.routes.js';
import { chatRoutes } from '../../src/routes/chat.routes.js';
import { organizationsRoutes } from '../../src/routes/organizations.routes.js';
import { leadsRoutes } from '../../src/routes/leads.routes.js';
import { bookingsRoutes } from '../../src/routes/bookings.routes.js';

const url = process.env.DATABASE_URL ?? '';
if (!/localhost|127\.0\.0\.1/.test(url)) {
  console.error('load.ts só roda contra banco local (DATABASE_URL precisa apontar para localhost).');
  process.exit(1);
}

const SCALE = Number(process.env.LOAD_SCALE ?? 1);
const RUNS = Number(process.env.LOAD_RUNS ?? 25);
const KEEP = process.argv.includes('--keep');
const BUDGET = process.argv.includes('--budget');
const cleanupIndex = process.argv.indexOf('--cleanup');
if (cleanupIndex > 0) {
  await cleanup(process.argv[cleanupIndex + 1] ?? '');
  await prisma.$disconnect();
  process.exit(0);
}
const n = (v: number) => Math.round(v * SCALE);
const tag = `load${Date.now()}`;
const rand = (k: number) => Math.floor(Math.random() * k);
const pick = <T>(arr: readonly T[]) => arr[rand(arr.length)]!;
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000);
const chunked = async <T>(rows: T[], size: number, fn: (part: T[]) => Promise<unknown>) => {
  for (let i = 0; i < rows.length; i += size) await fn(rows.slice(i, i + size));
};

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
for (const routes of [listingsRoutes, chatRoutes, organizationsRoutes, leadsRoutes, bookingsRoutes]) await app.register(routes);

const t0 = Date.now();
console.log(`Criando carga (escala ${SCALE}, tag ${tag})...`);

// ── Pessoas ─────────────────────────────────────────────────────────────────────────────────
const mkUsers = (count: number, prefix: string, extra: object = {}) =>
  Array.from({ length: count }, (_, i) => ({ id: randomUUID(), name: `${prefix} ${i} ${tag}`, email: `${prefix.toLowerCase()}${i}.${tag}@load.local`, ...extra }));
const owner = mkUsers(1, 'Dona', { accountType: 'AGENCY' })[0]!;
const manager = mkUsers(1, 'Gerente', { accountType: 'AGENCY' })[0]!;
const brokers = mkUsers(15, 'Corretor', { accountType: 'AGENCY' });
const hosts = mkUsers(n(200), 'Anfitriao');
const customers = mkUsers(n(4000), 'Cliente');
await chunked([owner, manager, ...brokers, ...hosts, ...customers], 2000, (part) => prisma.user.createMany({ data: part as any }));

const org = await prisma.organization.create({ data: { name: `Carga ${tag}`, document: tag } });
const members = [
  { id: randomUUID(), userId: owner.id, role: 'OWNER', receiveLeads: false },
  { id: randomUUID(), userId: manager.id, role: 'MANAGER' },
  ...brokers.map((b) => ({ id: randomUUID(), userId: b.id, role: 'BROKER' })),
];
await prisma.organizationMember.createMany({ data: members.map((m) => ({ ...m, organizationId: org.id })) as any });
const brokerMembers = members.filter((m) => m.role === 'BROKER');

// ── Imóveis ─────────────────────────────────────────────────────────────────────────────────
const OPS = [
  { operationType: 'SALE', category: 'venda', billingCycle: null, price: () => 150_000 + rand(1_500_000) },
  { operationType: 'MONTHLY_RENT', category: 'aluguel', billingCycle: 'mês', price: () => 800 + rand(8_000) },
  { operationType: 'DAILY_RENT', category: 'aluguel', billingCycle: 'noite', price: () => 120 + rand(900) },
] as const;
const CITIES = [['Ipatinga', 'MG'], ['Belo Horizonte', 'MG'], ['São Paulo', 'SP'], ['Santos', 'SP'], ['Guarujá', 'SP'], ['Vitória', 'ES'], ['Curitiba', 'PR'], ['Florianópolis', 'SC']] as const;
const BAIRROS = ['Centro', 'Praia', 'Jardim', 'Vila Nova', 'Bela Vista', 'Horto', 'Cidade Nobre', 'Iguaçu'];
const TYPES = ['apartamento', 'casa', 'kitnet', 'cobertura', 'terreno'];
const mkListing = (i: number, extra: object) => {
  const op = pick(OPS);
  const [cidade, uf] = pick(CITIES);
  return {
    id: randomUUID(), name: `Imóvel ${i} ${tag}`, type: pick(TYPES), status: i % 25 === 0 ? 'PENDING' : 'APPROVED',
    operationType: op.operationType, category: op.category, billingCycle: op.billingCycle, price: op.price(),
    cleaningFee: op.operationType === 'DAILY_RENT' ? 50 + rand(150) : null, minimumNights: op.operationType === 'DAILY_RENT' ? 1 + rand(3) : null,
    cidade, uf, bairro: pick(BAIRROS), location: `${cidade} ${tag}`, bedrooms: 1 + rand(4), bathrooms: 1 + rand(3), parking: rand(3),
    amenities: JSON.stringify(['piscina', 'wifi', 'elevador', 'churrasqueira'].filter(() => Math.random() < 0.4).map((id) => ({ id }))),
    viewCount: rand(500), createdAt: daysAgo(rand(365)), ...extra,
  };
};
const orgListings = Array.from({ length: n(400) }, (_, i) => mkListing(i, { organizationId: org.id, agentId: pick(brokers).id }));
const publicListings = Array.from({ length: n(2000) }, (_, i) => mkListing(n(400) + i, { ownerId: pick(hosts).id }));
const listings = [...orgListings, ...publicListings];
await chunked(listings, 1000, (part) => prisma.listing.createMany({ data: part as any }));
await chunked(listings.flatMap((l) => [0, 1, 2].map((order) => ({ id: randomUUID(), listingId: l.id, url: `http://localhost/${l.id}/${order}.webp`, order }))), 3000,
  (part) => prisma.listingImage.createMany({ data: part }));
const dailyListings = listings.filter((l) => l.operationType === 'DAILY_RENT' && l.status === 'APPROVED');
const bookings = Array.from({ length: n(1500) }, () => {
  const start = daysAgo(-rand(200));
  const nights = 1 + rand(6);
  const l = pick(dailyListings);
  return { id: randomUUID(), listingId: l.id, userId: pick(customers).id, status: pick(['CONFIRMED', 'CONFIRMED', 'PENDING', 'CANCELLED']), startDate: start, endDate: new Date(start.getTime() + nights * 86_400_000), price: l.price * nights, total: l.price * nights, nights, subtotal: l.price * nights };
});
await chunked(bookings, 2000, (part) => prisma.booking.createMany({ data: part as any }));

// ── CRM: oportunidades, atribuições, tarefas ────────────────────────────────────────────────
const STATUSES = ['NEW', 'NEW', 'CONTACTED', 'CONTACTED', 'QUALIFIED', 'VISIT_SCHEDULED', 'PROPOSAL', 'NEGOTIATION', 'WON', 'LOST'];
const pairs = new Set<string>();
const leads: any[] = [];
while (leads.length < n(8000)) {
  const user = pick(customers);
  const listing = pick(orgListings);
  const key = `${user.id}:${listing.id}`;
  if (pairs.has(key)) continue;
  pairs.add(key);
  const created = daysAgo(rand(180));
  leads.push({ id: randomUUID(), userId: user.id, listingId: listing.id, organizationId: org.id, status: pick(STATUSES), source: pick(['CHAT', 'BOOKING', 'WHATSAPP', 'FORM']), createdAt: created, lastActivityAt: new Date(created.getTime() + rand(20) * 86_400_000) });
}
await chunked(leads, 2000, (part) => prisma.lead.createMany({ data: part }));
const assigned = leads.filter(() => Math.random() < 0.85);
const assignments = assigned.map((l) => ({ id: randomUUID(), leadId: l.id, brokerId: pick(brokerMembers).id, assignedAt: l.createdAt, firstContactAt: Math.random() < 0.6 ? new Date(l.createdAt.getTime() + rand(48) * 3_600_000) : null }));
await chunked(assignments, 2000, (part) => prisma.leadAssignment.createMany({ data: part }));
await chunked(leads.map((l) => ({ id: randomUUID(), leadId: l.id, source: l.source, kind: 'FIRST', createdAt: l.createdAt })), 2000, (part) => prisma.leadEntry.createMany({ data: part }));
const tasks = Array.from({ length: n(2500) }, () => {
  const a = pick(assignments);
  return { id: randomUUID(), leadId: a.leadId, memberId: a.brokerId, assigneeId: a.brokerId, title: 'Retornar', dueAt: daysAgo(rand(20) - 10), completedAt: Math.random() < 0.4 ? new Date() : null };
});
await chunked(tasks, 2000, (part) => prisma.leadTask.createMany({ data: part }));

// ── Conversas e mensagens ───────────────────────────────────────────────────────────────────
const brokerUserOf = new Map(brokerMembers.map((m) => [m.id, m.userId]));
const leadById = new Map(leads.map((l) => [l.id, l]));
const conversations = assignments.slice(0, n(3000)).map((a) => {
  const lead = leadById.get(a.leadId)!;
  return { id: randomUUID(), propertyId: lead.listingId, leadId: lead.id, customer: lead.userId, broker: brokerUserOf.get(a.brokerId)!, createdAt: lead.createdAt };
});
await chunked(conversations, 2000, (part) => prisma.conversation.createMany({ data: part.map(({ customer: _c, broker: _b, ...c }) => ({ ...c, updatedAt: c.createdAt })) }));
await chunked(conversations.flatMap((c) => [[c.id, c.customer], [c.id, c.broker]]), 5000, (part) =>
  prisma.$executeRawUnsafe(`INSERT INTO "_ConversationParticipants" ("A","B") SELECT * FROM unnest($1::text[], $2::text[]) ON CONFLICT DO NOTHING`, part.map((p) => p[0]), part.map((p) => p[1])));
const longConversation = conversations[0]!;
const messages: any[] = [];
for (const c of conversations) {
  const count = c === longConversation ? n(3000) : 20 + rand(40);
  for (let i = 0; i < count; i++) {
    messages.push({ id: randomUUID(), conversationId: c.id, senderId: i % 2 ? c.broker : c.customer, content: `Mensagem ${i} sobre o imóvel`, type: 'TEXT', isRead: Math.random() < 0.8, createdAt: new Date(c.createdAt.getTime() + i * 600_000) });
  }
}
await chunked(messages, 5000, (part) => prisma.message.createMany({ data: part }));
console.log(`Carga criada em ${((Date.now() - t0) / 1000).toFixed(0)} s: ${listings.length} imóveis, ${customers.length} clientes, ${leads.length} oportunidades, ${conversations.length} conversas, ${messages.length} mensagens.`);

// ── Medição ─────────────────────────────────────────────────────────────────────────────────
const token = (id: string) => `Bearer ${app.jwt.sign({ id, role: 'USER', tokenVersion: 0 })}`;
const asManager = { authorization: token(manager.id) };
const asBroker = { authorization: token(brokerMembers[0]!.userId) };
const asCustomer = { authorization: token(longConversation.customer) };
const checkIn = daysAgo(-40).toISOString().slice(0, 10);
const checkOut = daysAgo(-43).toISOString().slice(0, 10);
const oldestId = (await prisma.message.findFirst({ where: { conversationId: longConversation.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: 500, select: { id: true } }))!.id;

// Orçamento de p95 (ms) por rota, medido em processo no banco local. Passar disso = investigar.
const SCENARIOS: { name: string; url: string; headers?: Record<string, string>; budget: number }[] = [
  { name: 'catálogo · início', url: '/catalog/home', budget: 250 },
  { name: 'catálogo · busca sem filtro', url: '/catalog/search', budget: 200 },
  { name: 'catálogo · aluguel até 3 mil, menor preço', url: '/catalog/search?modalidade=aluguel&precoMax=3000&ordem=price_asc', budget: 200 },
  { name: 'catálogo · texto "vila nova"', url: '/catalog/search?q=vila%20nova', budget: 250 },
  { name: 'catálogo · temporada com datas', url: `/catalog/search?modalidade=temporada&entrada=${checkIn}&saida=${checkOut}`, budget: 250 },
  { name: 'catálogo · página 50', url: '/catalog/search?pagina=50', budget: 200 },
  { name: 'catálogo · regiões', url: '/catalog/regions', budget: 200 },
  { name: 'app · /listings (lista inteira)', url: '/listings', budget: 1500 },
  { name: 'gestão · início', url: '/organizations/workspace', headers: asManager, budget: 600 },
  { name: 'gestão · precisa de mim (equipe)', url: '/organizations/action-queue?scope=team', headers: asManager, budget: 600 },
  { name: 'contatos · pessoas (atividade)', url: '/organizations/contacts', headers: asManager, budget: 400 },
  { name: 'contatos · pessoas (nome)', url: '/organizations/contacts?sort=name', headers: asManager, budget: 400 },
  { name: 'contatos · pessoas página 40', url: '/organizations/contacts?page=40', headers: asManager, budget: 400 },
  { name: 'contatos · oportunidades (esperando)', url: '/organizations/contacts?view=opportunities&sort=waiting', headers: asManager, budget: 400 },
  { name: 'contatos · oportunidades (próxima ação)', url: '/organizations/contacts?view=opportunities&sort=nextAction', headers: asManager, budget: 400 },
  { name: 'funil · /leads/workspace', url: '/leads/workspace', headers: asManager, budget: 800 },
  { name: 'conversas · lista do gestor', url: '/conversations', headers: asManager, budget: 800 },
  { name: 'conversas · lista do corretor', url: '/conversations', headers: asBroker, budget: 400 },
  { name: 'chat · histórico inteiro (app)', url: `/conversations/${longConversation.id}/messages`, headers: asCustomer, budget: 2000 },
  { name: 'chat · últimas 50 (site)', url: `/conversations/${longConversation.id}/messages?limit=50`, headers: asCustomer, budget: 100 },
  { name: 'chat · 50 anteriores (cursor)', url: `/conversations/${longConversation.id}/messages?limit=50&before=${oldestId}`, headers: asCustomer, budget: 100 },
];

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
const results: { name: string; p50: number; p95: number; max: number; budget: number; status: number; size: number }[] = [];
try {
  const only = process.env.LOAD_ONLY?.toLowerCase();
  for (const s of SCENARIOS.filter((x) => !only || x.name.toLowerCase().includes(only))) {
    const first = await app.inject({ method: 'GET', url: s.url, headers: s.headers ?? {} }); // aquece
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const start = performance.now();
      await app.inject({ method: 'GET', url: s.url, headers: s.headers ?? {} });
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    results.push({ name: s.name, p50: pct(times, 50), p95: pct(times, 95), max: times.at(-1)!, budget: s.budget, status: first.statusCode, size: first.body.length });
  }
  console.log(`\n${RUNS} execuções por rota (em processo, banco local):`);
  console.table(results.map((r) => ({ rota: r.name, status: r.status, 'p50 ms': Math.round(r.p50), 'p95 ms': Math.round(r.p95), 'máx ms': Math.round(r.max), 'orçamento p95': r.budget, kB: Math.round(r.size / 1024), ok: r.p95 <= r.budget && r.status === 200 ? 'sim' : 'NÃO' })));
  const over = results.filter((r) => r.p95 > r.budget || r.status !== 200);
  if (BUDGET && over.length) { console.error(`Fora do orçamento: ${over.map((r) => r.name).join(', ')}`); process.exitCode = 1; }
} finally {
  if (KEEP) {
    console.log(`--keep: carga mantida (tag ${tag}). Para apagar: npx tsx tests/perf/load.ts --cleanup ${tag}`);
  } else {
    await cleanup(tag);
  }
  await app.close();
  await prisma.$disconnect();
}

async function cleanup(t: string) {
  const s = Date.now();
  const orgs = await prisma.organization.findMany({ where: { document: t }, select: { id: true } });
  const users = (await prisma.user.findMany({ where: { email: { endsWith: `.${t}@load.local` } }, select: { id: true } })).map((u) => u.id);
  const listingIds = (await prisma.listing.findMany({ where: { name: { endsWith: ` ${t}` } }, select: { id: true } })).map((l) => l.id);
  const leadIds = (await prisma.lead.findMany({ where: { organizationId: { in: orgs.map((o) => o.id) } }, select: { id: true } })).map((l) => l.id);
  await chunked(listingIds, 1000, async (ids) => {
    await prisma.message.deleteMany({ where: { conversation: { propertyId: { in: ids } } } });
    await prisma.conversation.deleteMany({ where: { propertyId: { in: ids } } });
  });
  await chunked(leadIds, 2000, async (ids) => {
    for (const m of ['leadTask', 'leadInteraction', 'leadAssignment', 'leadEntry', 'visit'] as const) await (prisma[m] as any).deleteMany({ where: { leadId: { in: ids } } });
    await prisma.lead.deleteMany({ where: { id: { in: ids } } });
  });
  await chunked(listingIds, 1000, async (ids) => {
    await prisma.booking.deleteMany({ where: { listingId: { in: ids } } });
    await prisma.listingImage.deleteMany({ where: { listingId: { in: ids } } });
    await prisma.listing.deleteMany({ where: { id: { in: ids } } });
  });
  await prisma.organizationMember.deleteMany({ where: { organizationId: { in: orgs.map((o) => o.id) } } });
  await prisma.organizationAuditLog.deleteMany({ where: { organizationId: { in: orgs.map((o) => o.id) } } });
  await prisma.organization.deleteMany({ where: { id: { in: orgs.map((o) => o.id) } } });
  await chunked(users, 2000, async (ids) => {
    await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  });
  console.log(`Carga ${t} apagada em ${((Date.now() - s) / 1000).toFixed(0)} s.`);
}
