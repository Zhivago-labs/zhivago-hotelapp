import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';

const property = { id: 'property', name: 'Casa comprada', location: 'Campinas, SP', type: 'casa', bedrooms: 2, bathrooms: 1, parking: 1,
  minNegotiablePrice: 100, ownerId: 'seller', images: [{ url: '/cover.jpg', order: 0 }, { url: '/second.jpg', order: 1 }] };
const accepted = { buyerId: 'buyer', proposedById: 'seller', status: 'ACCEPTED', value: 450000, paymentMethod: 'À vista', createdAt: new Date('2026-11-01') };
const fixtures = [
  { id: 'purchase', customerId: 'buyer', operationType: 'SALE', status: 'AGREED', agreedAt: null, dealClosedAt: null, events: [], conversationId: 'chat', updatedAt: new Date('2026-11-02'), listing: property, offers: [{ ...accepted, status: 'COUNTERED', value: 500000 }, accepted] },
  { id: 'someone-else', customerId: 'other', operationType: 'SALE', status: 'AGREED', agreedAt: null, dealClosedAt: null, events: [], conversationId: null, updatedAt: new Date(), listing: property, offers: [{ ...accepted, buyerId: 'other' }] },
  { id: 'pending', customerId: 'buyer', operationType: 'SALE', status: 'OPEN', agreedAt: null, dealClosedAt: null, events: [], conversationId: 'chat', updatedAt: new Date(), listing: property, offers: [{ ...accepted, status: 'PENDING' }] },
  { id: 'rental', customerId: 'buyer', operationType: 'MONTHLY_RENT', status: 'DEAL_CLOSED', agreedAt: new Date('2026-12-01'), dealClosedAt: new Date('2026-12-03'), events: [], conversationId: 'chat', updatedAt: new Date('2026-12-03'), listing: property, offers: [{ ...accepted, value: 2500 }] },
  { id: 'undone', customerId: 'buyer', operationType: 'SALE', status: 'CLOSED', agreedAt: new Date('2026-11-20'), dealClosedAt: null, events: [{ type: 'UNDONE', reason: 'Financiamento negado', createdAt: new Date('2026-11-25') }], conversationId: 'chat', updatedAt: new Date('2026-11-25'), listing: property, offers: [accepted] },
  { id: 'rejected', customerId: 'buyer', operationType: 'SALE', status: 'CLOSED', agreedAt: null, dealClosedAt: null, events: [], conversationId: 'chat', updatedAt: new Date(), listing: property, offers: [{ ...accepted, status: 'REJECTED' }] },
];
function matches(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([key, value]: [string, any]) => value?.some
    ? row[key].some((item: any) => matches(item, value.some)) : value?.in ? value.in.includes(row[key]) : row[key] === value);
}
function project(row: any, select: any): any {
  return Object.fromEntries(Object.entries(select).map(([key, value]: [string, any]) => {
    if (value === true) return [key, row[key]];
    if (Array.isArray(row[key])) {
      let items = row[key].filter((item: any) => matches(item, value.where));
      if (value.orderBy) { const [field, order] = Object.entries(value.orderBy)[0]!; items = [...items].sort((a: any, b: any) => (a[field] > b[field] ? 1 : -1) * (order === 'desc' ? -1 : 1)); }
      if (value.take) items = items.slice(0, value.take);
      return [key, items.map((item: any) => project(item, value.select))];
    }
    return [key, project(row[key], value.select)];
  }));
}
let fail = false;
(globalThis as unknown as { prisma: unknown }).prisma = {
  user: { findUnique: async ({ where }: any) => ({ id: where.id, email: 'test@example.com', role: 'USER', status: 'ACTIVE', tokenVersion: 0 }) },
  negotiation: { findMany: async ({ where, select }: any) => {
    if (fail) throw new Error('Database unavailable');
    return fixtures.filter((row) => matches(row, where)).sort((a, b) => +b.updatedAt - +a.updatedAt).map((row) => project(row, select));
  } },
};
const { usersRoutes } = await import('../routes/users.routes.js');

test('propostas e acordos: privado, com estágio (acordado, fechado, desfeito, legado) — aceite não é compra', async (t) => {
  const app = Fastify();
  await app.register(jwt, { secret: 'purchases-test-secret' });
  await app.register(usersRoutes);
  await app.ready();
  const headers = { authorization: `Bearer ${app.jwt.sign({ id: 'buyer' })}` };
  try {
    await t.test('requires authentication', async () => {
      assert.equal((await app.inject('/users/me/purchases')).statusCode, 401);
    });
    await t.test('returns stage, accepted amount and dates without private listing fields', async () => {
      const response = await app.inject({ url: '/users/me/purchases?customerId=other', headers });
      assert.equal(response.statusCode, 200);
      const listing = { id: 'property', name: 'Casa comprada', location: 'Campinas, SP', type: 'casa', bedrooms: 2, bathrooms: 1, parking: 1, image: '/cover.jpg' };
      const body = response.json();
      assert.deepEqual(body.map((d: any) => [d.id, d.stage]), [['rental', 'DEAL_CLOSED'], ['undone', 'UNDONE'], ['purchase', 'LEGACY']]);
      assert.deepEqual(body.find((d: any) => d.id === 'purchase'), { id: 'purchase', conversationId: 'chat', operationType: 'SALE', stage: 'LEGACY',
        confirmedAt: '2026-11-02T00:00:00.000Z', agreedAt: '2026-11-02T00:00:00.000Z', dealClosedAt: null, undoneAt: null, undoneReason: null,
        value: 450000, paymentMethod: 'À vista', listing });
      assert.equal(body.find((d: any) => d.id === 'undone').undoneReason, 'Financiamento negado');
      assert.equal(body.find((d: any) => d.id === 'rental').value, 2500);
    });
    await t.test('a seller or an account with no purchases does not see someone else’s purchases', async () => {
      for (const id of ['seller', 'empty']) {
        const response = await app.inject({ url: '/users/me/purchases', headers: { authorization: `Bearer ${app.jwt.sign({ id })}` } });
        assert.deepEqual(response.json(), []);
      }
    });
    await t.test('database errors are distinct from an empty purchase history', async () => {
      fail = true;
      assert.equal((await app.inject({ url: '/users/me/purchases', headers })).statusCode, 500);
    });
  } finally { await app.close(); }
});
