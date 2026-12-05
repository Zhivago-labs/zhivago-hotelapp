import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeCommercialMetrics, type BookingRow, type NegotiationRow } from '../src/lib/commercial-metrics.js';

// Critérios de aceite do P0.1 (docs/avaliacao-produto-arquitetura-zhivago.md).
const from = new Date('2026-06-01T00:00:00Z');
const to = new Date('2026-12-31T23:59:59Z');
const booking = (over: Partial<BookingRow>): BookingRow => ({
  status: 'CONFIRMED', createdAt: new Date('2026-11-10T12:00:00Z'), confirmedAt: new Date('2026-11-11T12:00:00Z'),
  price: 700, total: 700, discountedPrice: null, nights: 3, ...over,
});
const deal = (over: Partial<NegotiationRow>): NegotiationRow => ({
  operationType: 'SALE', status: 'AGREED', agreedValue: 500000, agreedAt: new Date('2026-12-02T12:00:00Z'),
  dealClosedAt: null, updatedAt: new Date('2026-12-02T12:00:00Z'), ...over,
});

test('reserva de R$ 700 (3 × R$ 200 + R$ 100 de limpeza) soma R$ 700, não R$ 2.100', () => {
  const m = computeCommercialMetrics([booking({})], [], from, to);
  assert.equal(m.totals.dailyRentCents, 70000);
  assert.equal(m.monthly['2026-11']?.dailyRentCents, 70000);
});

test('reserva renegociada para R$ 650 soma R$ 650', () => {
  const m = computeCommercialMetrics([booking({ discountedPrice: 650 })], [], from, to);
  assert.equal(m.totals.dailyRentCents, 65000);
});

test('proposta criada em novembro e aceita em dezembro aparece em dezembro como valor acordado', () => {
  const m = computeCommercialMetrics([], [deal({ updatedAt: new Date('2026-12-02T12:00:00Z') })], from, to);
  assert.equal(m.monthly['2026-12']?.saleAgreedCents, 50000000);
  assert.equal(m.monthly['2026-11'], undefined);
});

test('valor acordado e fechamento registrado são medidos separadamente; mensal tem unidade própria', () => {
  const m = computeCommercialMetrics([], [
    deal({ status: 'DEAL_CLOSED', dealClosedAt: new Date('2026-12-20T12:00:00Z') }),
    deal({ operationType: 'MONTHLY_RENT', agreedValue: 2500 }),
    deal({ status: 'CLOSED' }), // acordo desfeito: não conta
  ], from, to);
  assert.equal(m.totals.saleAgreedCents, 50000000);
  assert.equal(m.totals.saleClosedCents, 50000000);
  assert.equal(m.totals.saleClosings, 1);
  assert.equal(m.totals.monthlyRentAgreedCents, 250000);
  assert.equal(m.totals.saleAgreements, 1);
});

test('diária negociada conta pela reserva (não duplica pela negociação) e cancelada não conta', () => {
  const m = computeCommercialMetrics(
    [booking({}), booking({ status: 'CANCELLED' })],
    [deal({ operationType: 'DAILY_RENT', agreedValue: 700 })],
    from, to);
  assert.equal(m.totals.dailyRentCents, 70000);
  assert.equal(m.totals.confirmedBookings, 1);
});

test('registros anteriores seguem regra explícita e ficam contados como legado', () => {
  const m = computeCommercialMetrics(
    [booking({ confirmedAt: null }), booking({ total: null, price: 200, nights: 3 })],
    [deal({ agreedAt: null })],
    from, to);
  assert.equal(m.legacy.bookingsWithoutConfirmationDate, 1);
  assert.equal(m.legacy.bookingsWithoutLockedTotal, 1);
  assert.equal(m.legacy.agreementsWithoutDate, 1);
  assert.equal(m.totals.dailyRentCents, 70000 + 60000);
});
