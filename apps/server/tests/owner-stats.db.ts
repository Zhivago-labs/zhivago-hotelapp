// Números do painel do anunciante (GET /users/me/stats), contra o banco LOCAL: pedido pendente não é
// faturamento, estadia que atravessa o mês conta uma vez, venda acordada entra e acordo desfeito não.
// Cria dados e apaga tudo no fim. Rodar: npx tsx tests/owner-stats.db.ts
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { prisma } from '../src/lib/prisma.js';
import { usersRoutes } from '../src/routes/users.routes.js';

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
await app.register(usersRoutes);

const tag = `stats${Date.now()}`;
const mkUser = (n: string) => prisma.user.create({ data: { name: n, email: `${tag}-${n}@x.com`, passwordHash: 'x', status: 'ACTIVE' } as any });
const [host, guest] = await Promise.all([mkUser('host'), mkUser('guest')]);
try {
  const mk = (name: string, operationType: string, price: number) => prisma.listing.create({ data: { name, operationType, price, type: 'casa', category: operationType === 'SALE' ? 'venda' : 'aluguel', location: 'X', status: 'APPROVED', ownerId: host.id } as any });
  const daily = await mk('Diária', 'DAILY_RENT', 100);
  const sale = await mk('Venda', 'SALE', 300_000);
  const now = new Date();
  const month = (offset: number, day: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, day, 12));
  const key = (d: Date) => d.toISOString().slice(0, 7);
  const booking = (data: object) => prisma.booking.create({ data: { listingId: daily.id, userId: guest.id, nights: 5, ...data } as any });

  // Confirmada há 2 meses, estadia atravessa a virada do mês: R$ 500, uma vez, no mês da confirmação.
  await booking({ status: 'CONFIRMED', confirmedAt: month(-2, 10), startDate: month(-2, 27), endDate: month(-1, 2), price: 100, total: 500 });
  // Com desconto: vale o valor final.
  await booking({ status: 'CONFIRMED', confirmedAt: month(-1, 5), startDate: month(-1, 10), endDate: month(-1, 15), price: 100, total: 500, discountedPrice: 450 });
  await booking({ status: 'PENDING', startDate: month(1, 1), endDate: month(1, 6), price: 100, total: 500 });
  await booking({ status: 'CANCELLED', confirmedAt: month(-1, 5), startDate: month(-1, 20), endDate: month(-1, 25), price: 100, total: 500 });

  const deal = (status: string, value: number) => prisma.negotiation.create({ data: { operationType: 'SALE', status, referencePrice: 300_000, agreedValue: value, agreedAt: month(-1, 8), listingId: sale.id, customerId: guest.id } });
  await deal('AGREED', 290_000);
  await deal('CLOSED', 280_000); // desfeito

  const res = await app.inject({ method: 'GET', url: '/users/me/stats', headers: { authorization: 'Bearer ' + app.jwt.sign({ id: host.id, role: 'USER', tokenVersion: host.tokenVersion }) } });
  assert.equal(res.statusCode, 200);
  const s = res.json();
  assert.equal(s.rentalRevenue, 950);
  assert.equal(s.salesRevenue, 290_000);
  assert.equal(s.revenueByMonth[key(month(-2, 10))], 500);
  assert.equal(s.revenueByMonth[key(month(-1, 5))], 290_450);
  assert.equal(s.bookingsByMonth[key(month(-2, 10))], 1);
  assert.equal(s.bookingsByMonth[key(month(-1, 5))], 1, 'venda não conta como reserva');
  assert.equal(Object.keys(s.revenueByMonth).length, 6);
  assert.equal(Object.values(s.revenueByMonth as Record<string, number>).reduce((a, b) => a + b, 0), s.rentalRevenue + s.salesRevenue);
  console.log('owner-stats.db: ok');
} finally {
  await prisma.listing.deleteMany({ where: { ownerId: host.id } });
  await prisma.user.deleteMany({ where: { id: { in: [host.id, guest.id] } } });
  await app.close();
  await prisma.$disconnect();
}
