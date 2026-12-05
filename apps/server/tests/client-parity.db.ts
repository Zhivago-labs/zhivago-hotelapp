// Site e app nos mesmos cenários (P1 · Web como referência para o app), contra o banco LOCAL.
// O site usa `/catalog/search`; o app usa `/listings`, `/listings/:id` e `/listings/:id/bookings`.
// Para cada cenário (modalidade, preço, datas, sessão) as duas portas precisam dar a mesma
// resposta e seguir `GET /contract`. Cria dados com um tag único e apaga tudo no fim.
// Rodar: npx tsx tests/client-parity.db.ts
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import bcrypt from 'bcryptjs';
import { prisma } from '../src/lib/prisma.js';
import { authRoutes } from '../src/routes/auth.routes.js';
import { listingsRoutes } from '../src/routes/listings.routes.js';
import { bookingsRoutes } from '../src/routes/bookings.routes.js';
import { registerContract } from '../src/routes/contract.routes.js';
import { API_CONTRACT, API_CONTRACT_VERSION } from '../src/lib/api-contract.js';

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
for (const routes of [authRoutes, listingsRoutes, bookingsRoutes]) await app.register(routes);
registerContract(app);

const tag = `cp${Date.now()}`;
const city = `Paridade ${tag}`;
const password = 'Teste@12345';
const host = await prisma.user.create({ data: { name: `Anfitrião ${tag}`, email: `host.${tag}@test.local` } });
const guest = await prisma.user.create({ data: { name: `Hóspede ${tag}`, email: `guest.${tag}@test.local`, passwordHash: await bcrypt.hash(password, 10), status: 'ACTIVE' } as any });
const base = { type: 'apartamento', location: city, cidade: city, uf: 'MG', bairro: 'Centro', status: 'APPROVED', ownerId: host.id } as const;
const mk = (data: Record<string, unknown>) => prisma.listing.create({ data: { ...base, ...data } as any });
const sale = await mk({ name: `Venda ${tag}`, price: 2_800, operationType: 'SALE', category: 'venda' });
const rent = await mk({ name: `Aluguel ${tag}`, price: 2_500, operationType: 'MONTHLY_RENT', category: 'aluguel', billingCycle: 'mês' });
const daily = await mk({ name: `Diária ${tag}`, price: 250, cleaningFee: 80, minimumNights: 2, operationType: 'DAILY_RENT', category: 'aluguel', billingCycle: 'noite' });
const ids = [sale.id, rent.id, daily.id];
for (const id of ids) await prisma.listingImage.create({ data: { listingId: id, url: 'http://localhost/x.webp', order: 0 } });

const day = (offset: number) => { const d = new Date(); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
const checkIn = day(60);
const checkOut = day(63);

const get = async (url: string, headers: Record<string, string> = {}) => {
  const r = await app.inject({ method: 'GET', url, headers });
  return { status: r.statusCode, body: r.statusCode < 500 ? r.json() : r.body, headers: r.headers };
};
const web = (qs: string) => get(`/catalog/search?q=${encodeURIComponent(city)}&porPagina=48&${qs}`);
const appList = async () => ((await get('/listings')).body as any[]).filter((l) => ids.includes(l.id));
const hasFields = (obj: Record<string, unknown>, shape: keyof typeof API_CONTRACT.shapes, where: string) => {
  for (const field of API_CONTRACT.shapes[shape]) assert.ok(field in obj, `${where}: falta "${field}" (contrato ${shape})`);
};
const byOp = (op: string) => API_CONTRACT.modalities.find((m) => m.operationType === op)!;

try {
  // ── Contrato publicado e versão em toda resposta ────────────────────────────────────────────
  const contract = await get('/contract');
  assert.equal(contract.status, 200);
  assert.equal(contract.body.version, API_CONTRACT_VERSION);
  assert.equal(contract.headers['x-zhivago-contract'], String(API_CONTRACT_VERSION));
  assert.equal((await get('/listings')).headers['x-zhivago-contract'], String(API_CONTRACT_VERSION));

  // ── Modalidade: mesma leitura pelas duas portas (e pelo detalhe que o app abre) ─────────────
  const webAll = await web('');
  hasFields(webAll.body, 'catalogSearch', 'site /catalog/search');
  const appAll = await appList();
  assert.equal(webAll.body.total, 3);
  assert.equal(appAll.length, 3);
  for (const id of ids) {
    const w = webAll.body.listings.find((l: any) => l.id === id);
    const a = appAll.find((l) => l.id === id);
    const d = (await get(`/listings/${id}`)).body;
    hasFields(w, 'catalogCard', 'site card');
    hasFields(a, 'catalogCard', 'app /listings');
    hasFields(d, 'listingDetail', 'app /listings/:id');
    const m = byOp(w.operationType);
    for (const view of [w, a, d]) {
      assert.deepEqual(
        { op: view.operationType, category: view.category, cycle: view.billingCycle ?? null, unit: view.priceUnit, price: view.price, states: view.states },
        { op: w.operationType, category: m.legacy.category, cycle: m.legacy.billingCycle, unit: m.priceUnit, price: w.price, states: w.states },
        `modalidade divergente em ${view.name}`,
      );
    }
  }

  // ── Preço: só com modalidade. Sem ela o site ignora a faixa e diz por quê ──────────────────
  // (venda de R$ 2.800 e aluguel de R$ 2.500/mês não podem cair na mesma faixa "até R$ 3.000").
  const noModality = await web('precoMax=3000');
  assert.equal(noModality.body.total, 3, 'faixa sem modalidade não filtra');
  assert.ok(noModality.body.ignored.some((i: any) => /preço|preco|precoMax/i.test(JSON.stringify(i))), 'resposta explica o filtro ignorado');
  for (const m of API_CONTRACT.modalities) {
    const site = (await web(`modalidade=${m.search}&precoMax=3000`)).body;
    assert.equal(site.priceUnit, m.priceUnit);
    // O app aplica a mesma regra do contrato sobre a lista dele: modalidade primeiro, depois preço.
    const appSide = appAll.filter((l) => l.operationType === m.operationType && l.price <= 3000).map((l) => l.id).sort();
    assert.deepEqual(site.listings.map((l: any) => l.id).sort(), appSide, `preço/modalidade ${m.search}`);
  }

  // ── Datas: mesma conta de total no site (orçamento) e no app (reserva) ─────────────────────
  const quote = (await web(`modalidade=temporada&entrada=${checkIn}&saida=${checkOut}`)).body;
  const card = quote.listings.find((l: any) => l.id === daily.id);
  hasFields(card.stay, 'stayQuote', 'site card.stay');
  assert.equal(card.stay.nights, 3);
  assert.equal(card.stay.total, 250 * 3 + 80);

  // Sessão do app (mesmo login do site).
  const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: guest.email, password } });
  assert.equal(login.statusCode, 200, login.body);
  hasFields(login.json(), 'session', 'POST /auth/login');
  const auth = { authorization: `Bearer ${login.json().token}` };
  const me = await get('/auth/me', auth);
  assert.equal(me.status, 200);
  hasFields(me.body, 'me', 'GET /auth/me');

  const book = (listingId: string, startDate: string, endDate: string) =>
    app.inject({ method: 'POST', url: `/listings/${listingId}/bookings`, headers: auth, payload: { startDate, endDate, guests: 2 } });
  // Regras do contrato valem no servidor, não dependem do app: calendário só para diária…
  for (const id of [sale.id, rent.id]) {
    const r = await book(id, checkIn, checkOut);
    assert.equal(r.statusCode, 400, `reserva em ${id} deveria ser recusada`);
    hasFields(r.json(), 'error', 'erro de reserva');
    assert.match(r.json().error, /diária/, 'recusada pela regra, não pelo formato');
  }
  // …saída depois da entrada (mesmo dia ou invertida = recusa) e estadia mínima.
  for (const [start, end] of [[checkIn, checkIn], [checkOut, checkIn], [checkIn, day(61)]] as const) {
    const r = await book(daily.id, start, end);
    assert.equal(r.statusCode, 400);
    assert.match(r.json().error, /estadia mínima/, `${start}→${end} recusada pela regra`);
  }
  // O formato que o app sempre mandou (data com hora) continua aceito: só o dia conta.
  const legacyFormat = await app.inject({ method: 'POST', url: `/listings/${daily.id}/bookings`, headers: auth, payload: { startDate: `${day(90)}T15:00:00.000Z`, endDate: `${day(92)}T03:00:00.000Z` } });
  assert.equal(legacyFormat.statusCode, 201, legacyFormat.body);
  assert.equal(legacyFormat.json().booking.nights, 2);
  // O site também não oferece datas inválidas: mesma data ou 1 noite num mínimo de 2.
  const sameDay = (await web(`modalidade=temporada&entrada=${checkIn}&saida=${checkIn}`)).body;
  assert.equal(sameDay.stay, null);
  assert.ok(sameDay.ignored.length > 0, 'datas inválidas são ignoradas com motivo');
  const oneNight = (await web(`modalidade=temporada&entrada=${checkIn}&saida=${day(61)}`)).body;
  assert.ok(!oneNight.listings.some((l: any) => l.id === daily.id), 'site esconde quem exige mais noites');

  const created = await book(daily.id, checkIn, checkOut);
  assert.equal(created.statusCode, 201, created.body);
  hasFields(created.json(), 'booking', 'POST /listings/:id/bookings');
  const booking = created.json().booking;
  hasFields(booking, 'bookingRecord', 'reserva criada');
  assert.equal(booking.nights, card.stay.nights);
  assert.equal(booking.total, card.stay.total, 'total da reserva = total mostrado no site');

  // Ocupação confirmada some do site para as mesmas datas (o app vê pela agenda do anúncio).
  await prisma.booking.update({ where: { id: booking.id }, data: { status: 'CONFIRMED', confirmedAt: new Date() } });
  const after = (await web(`modalidade=temporada&entrada=${checkIn}&saida=${checkOut}`)).body;
  assert.ok(!after.listings.some((l: any) => l.id === daily.id));
  const agenda = (await get(`/listings/${daily.id}/bookings`)).body as any[];
  assert.ok(agenda.some((b) => b.startDate.slice(0, 10) === checkIn && b.endDate.slice(0, 10) === checkOut));
  // Entrar no dia da saída de outra estadia é permitido nas duas portas.
  const nextIn = (await web(`modalidade=temporada&entrada=${checkOut}&saida=${day(65)}`)).body;
  assert.ok(nextIn.listings.some((l: any) => l.id === daily.id), 'dia da saída fica livre');

  // ── Sessão: revogada (tokenVersion) cai com 401 em qualquer rota autenticada ────────────────
  assert.equal((await get('/auth/me')).status, API_CONTRACT.session.expiredStatus);
  await prisma.user.update({ where: { id: guest.id }, data: { tokenVersion: { increment: 1 } } });
  assert.equal((await get('/auth/me', auth)).status, API_CONTRACT.session.expiredStatus);
  assert.equal((await book(daily.id, day(70), day(73))).statusCode, API_CONTRACT.session.expiredStatus);

  console.log('client-parity.db: ok');
} finally {
  await prisma.outboxEvent.deleteMany({ where: { createdAt: { gte: new Date(Date.now() - 10 * 60 * 1000) }, OR: [host.id, guest.id].map((id) => ({ payload: { string_contains: id } })) } }).catch(() => {});
  await prisma.notification.deleteMany({ where: { userId: { in: [host.id, guest.id] } } });
  for (const id of ids) {
    await prisma.booking.deleteMany({ where: { listingId: id } });
    await prisma.conversation.deleteMany({ where: { propertyId: id } });
    await prisma.leadAssignment.deleteMany({ where: { lead: { listingId: id } } });
    await prisma.leadEntry.deleteMany({ where: { lead: { listingId: id } } });
    await prisma.lead.deleteMany({ where: { listingId: id } });
    await prisma.listingImage.deleteMany({ where: { listingId: id } });
  }
  await prisma.listing.deleteMany({ where: { id: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: [host.id, guest.id] } } });
  await app.close();
  await prisma.$disconnect();
}
