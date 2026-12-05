import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkBookingChange, discountProblem } from './booking-policy.js';

test('desconto: remover sempre pode', () => {
  assert.equal(discountProblem({ total: 100, price: 100 }, null), null);
});

test('desconto: precisa ficar abaixo do total', () => {
  assert.equal(discountProblem({ total: 8888, price: 8888 }, 8000), null);
  assert.equal(discountProblem({ total: 8888, price: 8888 }, 8888)?.status, 400);
  assert.equal(discountProblem({ total: 8888, price: 8888 }, 500000)?.status, 400);
});

test('desconto: reserva antiga usa price; sem total registrado recusa', () => {
  assert.equal(discountProblem({ total: null, price: 300 }, 250), null);
  assert.equal(discountProblem({ total: null, price: 300 }, 301)?.status, 400);
  assert.equal(discountProblem({ total: null, price: null }, 10)?.status, 409);
});

// ─── Alteração de reserva confirmada ─────────────────────────────────────────────────────────
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const NOW = new Date('2027-01-05T15:00:00.000Z'); // 05/01/2027, meio-dia em Brasília
const listing = { operationType: 'DAILY_RENT', minimumNights: 2, price: 999 };
const confirmed = {
  status: 'CONFIRMED', startDate: d('2027-01-10'), endDate: d('2027-01-13'),
  total: 650, price: 650, discountedPrice: null, nightlyRateSnapshot: 200, cleaningFeeSnapshot: 50,
};
const change = (c: { toStartDate: Date; toEndDate: Date; toTotal?: number }, b: Partial<typeof confirmed> = {}) =>
  checkBookingChange({ ...confirmed, ...b } as typeof confirmed & { discountedPrice: number | null }, listing, c, NOW);

test('alteração: novas datas recalculam pelo valor gravado na reserva (não o preço atual do anúncio)', () => {
  const r = change({ toStartDate: d('2027-01-10'), toEndDate: d('2027-01-15') });
  assert.deepEqual(r, { nights: 5, total: 1050, recalculated: 1050 });
});

test('alteração: valor proposto prevalece; só valor (mesmas datas) também vale', () => {
  assert.equal((change({ toStartDate: d('2027-01-10'), toEndDate: d('2027-01-15'), toTotal: 900 }) as { total: number }).total, 900);
  assert.equal((change({ toStartDate: d('2027-01-10'), toEndDate: d('2027-01-13'), toTotal: 600 }) as { total: number }).total, 600);
});

test('alteração: sem mudança, sem valor nas mesmas datas, ou valor absurdo → 400', () => {
  assert.equal((change({ toStartDate: d('2027-01-10'), toEndDate: d('2027-01-13') }) as { status: number }).status, 400);
  assert.equal((change({ toStartDate: d('2027-01-10'), toEndDate: d('2027-01-13'), toTotal: 650 }) as { status: number }).status, 400);
  assert.equal((change({ toStartDate: d('2027-01-10'), toEndDate: d('2027-01-13'), toTotal: 500000 }) as { status: number }).status, 400);
  assert.equal((change({ toStartDate: d('2027-01-10'), toEndDate: d('2027-01-13'), toTotal: 0 }) as { status: number }).status, 400);
});

test('alteração: estadia mínima, entrada no passado e reserva não confirmada', () => {
  assert.equal((change({ toStartDate: d('2027-01-10'), toEndDate: d('2027-01-11') }) as { status: number }).status, 400);
  assert.equal((change({ toStartDate: d('2027-01-03'), toEndDate: d('2027-01-13') }) as { status: number }).status, 400);
  assert.equal((change({ toStartDate: d('2027-01-10'), toEndDate: d('2027-01-15') }, { status: 'PENDING' }) as { status: number }).status, 409);
});

test('alteração: estadia em andamento só muda a saída; finalizada não muda', () => {
  const ongoing = { startDate: d('2027-01-03'), endDate: d('2027-01-07') };
  assert.equal((change({ toStartDate: d('2027-01-03'), toEndDate: d('2027-01-09') }, ongoing) as { nights: number }).nights, 6);
  assert.equal((change({ toStartDate: d('2027-01-04'), toEndDate: d('2027-01-09') }, ongoing) as { status: number }).status, 400);
  assert.equal((change({ toStartDate: d('2027-01-01'), toEndDate: d('2027-01-09') }, { startDate: d('2027-01-01'), endDate: d('2027-01-04') }) as { status: number }).status, 409);
});
