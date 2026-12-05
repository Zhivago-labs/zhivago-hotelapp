// Busca por modalidade (P1), contra o banco LOCAL: modalidade antes do preço, unidade do valor,
// total da temporada com datas (e sem quem está ocupado ou exige mais noites), texto sem acento,
// comodidades, anunciante, paginação estável e projeção dos campos. Cria dados com um tag único e
// apaga tudo no fim. Rodar: npx tsx tests/catalog-search.db.ts
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { prisma } from '../src/lib/prisma.js';
import { listingsRoutes } from '../src/routes/listings.routes.js';

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
await app.register(listingsRoutes);

const tag = `cs${Date.now()}`;
// Cidade com acento e única deste teste: a busca "sao joao <tag>" precisa achar "São João <tag>".
const city = `São João ${tag}`;
const owner = await prisma.user.create({ data: { name: `Dono ${tag}`, email: `dono.${tag}@test.local` } });
const agency = await prisma.user.create({ data: { name: `Imob ${tag}`, email: `imob.${tag}@test.local`, accountType: 'AGENCY' } });
const guest = await prisma.user.create({ data: { name: `Hosp ${tag}`, email: `hosp.${tag}@test.local` } });

const base = { type: 'apartamento', location: city, cidade: city, uf: 'MG', status: 'APPROVED', ownerId: owner.id } as const;
const mk = (data: Record<string, unknown>) => prisma.listing.create({ data: { ...base, ...data } as any });
const sale = await mk({ name: `Venda ${tag}`, price: 450_000, category: 'venda', operationType: 'SALE', bairro: 'Centro', viewCount: 50, amenities: '["piscina","elevador"]' });
const rent = await mk({ name: `Aluguel ${tag}`, price: 2_000, category: 'aluguel', billingCycle: 'mês', operationType: 'MONTHLY_RENT', bairro: 'Centro', viewCount: 40, ownerId: agency.id });
const daily = await mk({ name: `Diária ${tag}`, price: 300, cleaningFee: 100, minimumNights: 2, category: 'aluguel', billingCycle: 'noite', operationType: 'DAILY_RENT', bairro: 'Praia', viewCount: 30, amenities: 'wifi, tv' });
const busy = await mk({ name: `Ocupada ${tag}`, price: 200, category: 'aluguel', billingCycle: 'noite', operationType: 'DAILY_RENT', bairro: 'Praia', viewCount: 20 });
const longStay = await mk({ name: `Mínimo 7 ${tag}`, price: 150, minimumNights: 7, category: 'aluguel', billingCycle: 'noite', operationType: 'DAILY_RENT', bairro: 'Praia', viewCount: 10 });
await mk({ name: `Pendente ${tag}`, price: 100, category: 'venda', operationType: 'SALE', status: 'PENDING' });
await mk({ name: `Vendida ${tag}`, price: 100, category: 'venda', operationType: 'SALE', status: 'SOLD' });
await prisma.listingImage.create({ data: { listingId: sale.id, url: 'http://localhost/x.webp', order: 0 } });
await prisma.booking.create({ data: { listingId: busy.id, userId: guest.id, status: 'CONFIRMED', startDate: new Date('2027-03-10'), endDate: new Date('2027-03-13') } });

const search = async (qs: string) => {
  const r = await app.inject({ method: 'GET', url: `/catalog/search?q=${encodeURIComponent(`sao joao ${tag}`)}&${qs}` });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
const names = (res: any) => res.listings.map((l: any) => l.name.replace(` ${tag}`, ''));

try {
  // Texto sem acento acha a cidade com acento; só publicados e disponíveis.
  const all = await search('');
  assert.equal(all.total, 5);
  assert.deepEqual(names(all), ['Venda', 'Aluguel', 'Diária', 'Ocupada', 'Mínimo 7'], 'relevância = visualizações');

  // Sem modalidade, faixa e ordem por preço são ignoradas (e a resposta avisa).
  const mixed = await search('precoMin=1000&ordem=price_asc');
  assert.equal(mixed.total, 5);
  assert.deepEqual(mixed.ignored.map((i: any) => i.field).sort(), ['ordem', 'preco']);
  assert.equal(mixed.priceUnit, null);

  // Com modalidade: preço e ordem valem, e a unidade é a da modalidade.
  const rents = await search('modalidade=temporada&precoMax=250&ordem=price_asc');
  assert.deepEqual(names(rents), ['Mínimo 7', 'Ocupada']);
  assert.equal(rents.priceUnit, 'noite');
  assert.equal(rents.listings[0].priceUnit, 'noite');
  assert.deepEqual(rents.ignored, []);
  const monthly = await search('categoria=aluguel');
  assert.deepEqual(names(monthly), ['Aluguel'], 'nome antigo do filtro (categoria) = aluguel mensal');
  assert.equal(monthly.listings[0].priceUnit, 'mês');

  // Temporada com datas: total do período; sai quem está ocupado e quem exige mais noites.
  const stay = await search('modalidade=temporada&entrada=2027-03-11&saida=2027-03-14');
  assert.deepEqual(names(stay), ['Diária']);
  assert.deepEqual(stay.listings[0].stay, { nights: 3, checkIn: '2027-03-11', checkOut: '2027-03-14', subtotal: 900, cleaningFee: 100, total: 1000 });
  // A saída de uma estadia pode ser a entrada da próxima.
  const after = await search('modalidade=temporada&entrada=2027-03-13&saida=2027-03-15');
  assert.deepEqual(names(after), ['Diária', 'Ocupada']);
  // Datas sem temporada, ou invertidas, são ignoradas com motivo.
  assert.equal((await search('entrada=2027-03-11&saida=2027-03-14')).ignored[0].field, 'datas');
  assert.equal((await search('modalidade=temporada&entrada=2027-03-14&saida=2027-03-11')).total, 3);

  // Comodidades nos dois formatos, anunciante e características.
  assert.deepEqual(names(await search('comodidades=piscina')), ['Venda']);
  assert.deepEqual(names(await search('comodidades=wifi,tv')), ['Diária']);
  assert.deepEqual(names(await search('anunciante=imobiliaria')), ['Aluguel']);
  assert.equal((await search('anunciante=proprietario')).total, 4);
  assert.equal((await search('quartos=1')).total, 0);
  // Bairro também é buscável (sem acento).
  const praia = await app.inject({ method: 'GET', url: `/catalog/search?q=${encodeURIComponent(`praia, sao joao ${tag}`)}` });
  assert.equal(praia.json().total, 3);

  // Paginação no banco, estável, com total.
  const p1 = await search('porPagina=2&pagina=1');
  const p3 = await search('porPagina=2&pagina=3');
  assert.equal(p1.totalPages, 3);
  assert.deepEqual(names(p1), ['Venda', 'Aluguel']);
  assert.deepEqual(names(p3), ['Mínimo 7']);

  // Projeção: endereço reduzido à região e nada de campos internos.
  const card = all.listings[0];
  assert.equal(card.location, `Centro, ${city} - MG`);
  assert.equal(card.logradouro, null);
  assert.equal('minNegotiablePrice' in card, false);
  assert.equal('description' in card, false);
  assert.ok(Array.isArray(card.images));

  // Por id (vistos recentemente, favoritos): na ordem pedida, só os públicos.
  const pending = await prisma.listing.findFirstOrThrow({ where: { name: `Pendente ${tag}` } });
  const byIds = await app.inject({ method: 'GET', url: `/catalog/search?ids=${daily.id},${pending.id},${sale.id}` });
  assert.deepEqual(byIds.json().listings.map((l: any) => l.id), [daily.id, sale.id]);

  // Valores inválidos não derrubam a busca.
  const junk = await search('modalidade=xyz&precoMin=abc&pagina=-3&ordem=foo');
  assert.equal(junk.total, 5);

  // Regiões e home sem baixar o catálogo.
  const regions = (await app.inject({ method: 'GET', url: '/catalog/regions' })).json();
  assert.ok(regions.regions.some((r: any) => r.label === `Praia, ${city} - MG` && r.count === 3));
  const home = (await app.inject({ method: 'GET', url: '/catalog/home' })).json();
  assert.equal(home.modalities.length, 3);
  assert.ok(home.cities.some((c: any) => c.query === city && c.count === 5));
  assert.ok(home.suggestions.includes(city));
  // Estados com significados próprios no cartão.
  assert.deepEqual(card.states, { publication: 'PUBLISHED', availability: 'AVAILABLE', review: 'DIRECT', advertiserVerified: false });

  // Edição: operationType é a fonte; categoria/ciclo antigos saem derivados (nunca à parte).
  const auth = { authorization: `Bearer ${app.jwt.sign({ id: owner.id, role: 'USER', tokenVersion: 0 })}` };
  const toMonthly = await app.inject({ method: 'PUT', url: `/listings/${sale.id}`, headers: auth, payload: { operationType: 'MONTHLY_RENT', category: 'venda' } });
  assert.equal(toMonthly.statusCode, 200, toMonthly.body);
  assert.deepEqual([toMonthly.json().operationType, toMonthly.json().category, toMonthly.json().billingCycle], ['MONTHLY_RENT', 'aluguel', 'mês']);
  // Cliente antigo que só manda categoria: tradução controlada.
  const toSale = await app.inject({ method: 'PUT', url: `/listings/${sale.id}`, headers: auth, payload: { category: 'venda' } });
  assert.deepEqual([toSale.json().operationType, toSale.json().category, toSale.json().billingCycle], ['SALE', 'venda', null]);
  const detail = (await app.inject({ method: 'GET', url: `/listings/${sale.id}` })).json();
  assert.equal(detail.states.publication, 'PUBLISHED');
  void rent; void longStay;
  console.log('catalog-search.db: ok');
} finally {
  const ids = (await prisma.listing.findMany({ where: { name: { endsWith: tag } }, select: { id: true } })).map((l) => l.id);
  await prisma.booking.deleteMany({ where: { listingId: { in: ids } } });
  await prisma.listing.deleteMany({ where: { id: { in: ids } } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `${tag}@test.local` } } });
  await app.close();
  await prisma.$disconnect();
}
