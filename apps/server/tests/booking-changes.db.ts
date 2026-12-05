// Alteração de reserva confirmada (P0.4), contra o banco LOCAL: propor (hóspede e anfitrião), uma
// proposta por vez, quem pode responder, aceite atualiza datas/valor, recusa e retirada não mexem
// na reserva, período ocupado, reserva cancelada encerra a proposta, aceites simultâneos.
// Cria dados e apaga tudo no fim. Rodar: npx tsx tests/booking-changes.db.ts
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { prisma } from '../src/lib/prisma.js';
import { bookingsRoutes } from '../src/routes/bookings.routes.js';
import { usersRoutes } from '../src/routes/users.routes.js';

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
for (const routes of [bookingsRoutes, usersRoutes]) await app.register(routes);

const tag = `bkchg${Date.now()}`;
const userIds: string[] = [];
type U = { id: string; h: Record<string, string> };
async function mkUser(name: string): Promise<U> {
  const u = await prisma.user.create({ data: { name, email: `${tag}-${name}@x.com`, passwordHash: 'x', status: 'ACTIVE' } as any });
  userIds.push(u.id);
  return { id: u.id, h: { authorization: 'Bearer ' + app.jwt.sign({ id: u.id, role: 'USER', tokenVersion: u.tokenVersion }) } };
}
const call = async (method: string, url: string, h: Record<string, string>, payload?: unknown) => {
  const r = await app.inject({ method: method as any, url, headers: h, ...(payload !== undefined ? { payload: payload as any } : {}) });
  let body: any = null; try { body = r.json(); } catch { /* vazio */ }
  return { status: r.statusCode, body };
};
const day = (offset: number) => {
  const t = new Date(); t.setUTCHours(0, 0, 0, 0); t.setUTCDate(t.getUTCDate() + offset);
  return t.toISOString().slice(0, 10);
};
const iso = (s: string) => `${s}T00:00:00.000Z`;

try {
  const host = await mkUser('anfitriao');
  const guest = await mkUser('hospede');
  const other = await mkUser('outro');
  const stranger = await mkUser('estranho');
  const listing = await prisma.listing.create({ data: {
    name: `${tag} Chalé`, price: 200, cleaningFee: 50, minimumNights: 1, location: 'Centro', type: 'casa', category: 'aluguel',
    operationType: 'DAILY_RENT', status: 'APPROVED', ownerId: host.id,
  } as any });

  // Reserva confirmada: 3 noites × 200 + 50 = 650.
  const created = await call('POST', `/listings/${listing.id}/bookings`, guest.h, { startDate: iso(day(30)), endDate: iso(day(33)) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const bookingId = created.body.booking.id as string;
  assert.equal((await call('PATCH', `/bookings/${bookingId}/approve`, host.h)).status, 200);

  // Pendente não aceita proposta; estranho não propõe nem vê histórico.
  assert.equal((await call('POST', `/bookings/${bookingId}/changes`, stranger.h, { endDate: day(35) })).status, 403);
  assert.equal((await call('GET', `/bookings/${bookingId}/changes`, stranger.h)).status, 403);

  // 1) Hóspede estende 2 noites sem informar valor → recalcula 5 × 200 + 50 = 1050.
  const p1 = await call('POST', `/bookings/${bookingId}/changes`, guest.h, { endDate: day(35), reason: 'Vou ficar mais' });
  assert.equal(p1.status, 201, JSON.stringify(p1.body));
  assert.equal(p1.body.toTotal, 1050);
  assert.equal(p1.body.fromTotal, 650);
  // Uma proposta por vez; quem propôs não aceita a própria.
  assert.equal((await call('POST', `/bookings/${bookingId}/changes`, host.h, { total: 600 })).status, 409);
  assert.equal((await call('PATCH', `/booking-changes/${p1.body.id}/accept`, guest.h)).status, 403);
  assert.equal((await call('PATCH', `/booking-changes/${p1.body.id}/withdraw`, host.h)).status, 403);
  // A lista do hóspede e a do anfitrião mostram a proposta em aberto.
  const mine = (await call('GET', '/users/me/bookings', guest.h)).body.find((b: any) => b.id === bookingId);
  assert.equal(mine.pendingChange?.id, p1.body.id);
  const received = (await call('GET', '/users/me/received-bookings', host.h)).body.bookings.find((b: any) => b.id === bookingId);
  assert.equal(received.pendingChange?.id, p1.body.id);

  const a1 = await call('PATCH', `/booking-changes/${p1.body.id}/accept`, host.h);
  assert.equal(a1.status, 200, JSON.stringify(a1.body));
  let b = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
  assert.equal(b.endDate.toISOString(), iso(day(35)));
  assert.equal(b.total, 1050); assert.equal(b.price, 1050); assert.equal(b.nights, 5); assert.equal(b.subtotal, 1000); assert.equal(b.discountedPrice, null);
  assert.equal((await call('PATCH', `/booking-changes/${p1.body.id}/accept`, host.h)).status, 409, 'aceite repetido');

  // 2) Anfitrião propõe só valor; hóspede recusa → reserva igual.
  const p2 = await call('POST', `/bookings/${bookingId}/changes`, host.h, { total: 900 });
  assert.equal(p2.status, 201, JSON.stringify(p2.body));
  assert.equal((await call('PATCH', `/booking-changes/${p2.body.id}/reject`, guest.h)).status, 200);
  b = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
  assert.equal(b.total, 1050);

  // 3) Anfitrião propõe e retira.
  const p3 = await call('POST', `/bookings/${bookingId}/changes`, host.h, { total: 1000 });
  assert.equal((await call('PATCH', `/booking-changes/${p3.body.id}/withdraw`, host.h)).status, 200);

  // 4) Período ocupado: outra reserva confirmada logo depois; estender por cima é recusado ao propor
  //    e, se ocupar depois da proposta, no aceite.
  const later = await prisma.booking.create({ data: { listingId: listing.id, userId: other.id, startDate: new Date(iso(day(37))), endDate: new Date(iso(day(40))), status: 'CONFIRMED', price: 650, total: 650 } });
  assert.equal((await call('POST', `/bookings/${bookingId}/changes`, guest.h, { endDate: day(38) })).status, 409);
  const p4 = await call('POST', `/bookings/${bookingId}/changes`, guest.h, { endDate: day(36) });
  assert.equal(p4.status, 201);
  await prisma.booking.update({ where: { id: later.id }, data: { startDate: new Date(iso(day(35))) } });
  assert.equal((await call('PATCH', `/booking-changes/${p4.body.id}/accept`, host.h)).status, 409);
  assert.equal((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).endDate.toISOString(), iso(day(35)));
  await call('PATCH', `/booking-changes/${p4.body.id}/withdraw`, guest.h);
  await prisma.booking.delete({ where: { id: later.id } });

  // 5) Aceites simultâneos: um aplica, o outro recebe 409; a reserva muda uma vez só.
  const p5 = await call('POST', `/bookings/${bookingId}/changes`, guest.h, { startDate: day(31), endDate: day(36) });
  assert.equal(p5.status, 201, JSON.stringify(p5.body));
  const both = await Promise.all([1, 2].map(() => call('PATCH', `/booking-changes/${p5.body.id}/accept`, host.h)));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], JSON.stringify(both.map((r) => r.body)));
  b = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
  assert.equal(b.startDate.toISOString(), iso(day(31))); assert.equal(b.total, 1050);

  // 6) Cancelar a reserva encerra a proposta em aberto; aceitar depois → 409.
  const p6 = await call('POST', `/bookings/${bookingId}/changes`, host.h, { total: 800 });
  assert.equal((await call('PATCH', `/bookings/${bookingId}/cancel`, guest.h, {})).status, 200);
  assert.equal((await prisma.bookingChange.findUniqueOrThrow({ where: { id: p6.body.id } })).status, 'CANCELLED');
  assert.equal((await call('PATCH', `/booking-changes/${p6.body.id}/accept`, guest.h)).status, 409);

  // Histórico completo, mais recente primeiro; mensagens no chat.
  const history = await call('GET', `/bookings/${bookingId}/changes`, guest.h);
  assert.deepEqual(history.body.map((c: any) => c.status), ['CANCELLED', 'ACCEPTED', 'WITHDRAWN', 'WITHDRAWN', 'REJECTED', 'ACCEPTED']);
  const chat = await prisma.message.count({ where: { conversation: { propertyId: listing.id }, content: { contains: 'alteração' } } });
  assert.ok(chat >= 10, `mensagens no chat: ${chat}`);

  console.log('PASS: alteração de reserva confirmada (propor, uma por vez, quem responde, aceitar/recusar/retirar, período ocupado, aceites simultâneos, cancelamento encerra proposta, histórico e chat).');
} finally {
  const listings = await prisma.listing.findMany({ where: { name: { startsWith: tag } }, select: { id: true } });
  const listingIds = listings.map((l) => l.id);
  await prisma.outboxEvent.deleteMany({ where: { createdAt: { gte: new Date(Date.now() - 10 * 60 * 1000) }, OR: userIds.map((id) => ({ payload: { string_contains: id } })) } }).catch(() => {});
  await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.conversation.deleteMany({ where: { propertyId: { in: listingIds } } });
  await prisma.booking.deleteMany({ where: { listingId: { in: listingIds } } });
  await prisma.listing.deleteMany({ where: { id: { in: listingIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
  await app.close();
}
