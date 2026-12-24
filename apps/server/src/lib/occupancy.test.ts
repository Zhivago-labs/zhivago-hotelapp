import assert from 'node:assert/strict';
import test from 'node:test';
import { occupancyOf } from './occupancy.js';

const now = new Date('2026-12-24T15:00:00Z');
const d = (day: string) => new Date(`${day}T00:00:00Z`);
const old = { id: 'a', createdAt: d('2026-01-01') };

test('uma reserva curta não vira 100%: conta noites, sem a da saída', () => {
  const r = occupancyOf([old], [{ listingId: 'a', startDate: d('2026-12-10'), endDate: d('2026-12-13') }], now);
  assert.deepEqual(r, { rate: 10, bookedNights: 3, availableNights: 30, windowDays: 30 });
});

test('recorta o que cai fora da janela e não conta estadia futura', () => {
  const r = occupancyOf([old], [
    { listingId: 'a', startDate: d('2026-11-20'), endDate: d('2026-11-26') },
    { listingId: 'a', startDate: d('2026-12-23'), endDate: d('2026-12-28') },
    { listingId: 'a', startDate: d('2027-01-02'), endDate: d('2027-01-09') },
  ], now);
  assert.equal(r?.bookedNights, 3); // 24 e 25/11 + 23/12
});

test('reservas sobrepostas não passam de 100% e as de outro imóvel não contam', () => {
  const full = { listingId: 'a', startDate: d('2026-11-01'), endDate: d('2027-01-10') };
  assert.equal(occupancyOf([old], [full, full], now)?.rate, 100);
  assert.equal(occupancyOf([old], [{ ...full, listingId: 'b' }], now)?.rate, 0);
});

test('imóvel recente mede só desde o cadastro; sem noites para medir devolve null', () => {
  assert.equal(occupancyOf([{ id: 'n', createdAt: new Date('2026-12-14T15:00:00Z') }], [], now)?.availableNights, 10);
  assert.equal(occupancyOf([{ id: 'n', createdAt: now }], [], now), null);
  assert.equal(occupancyOf([], [], now), null);
});

test('virada do dia segue o horário de Brasília', () => {
  // 01h UTC de 25/12 ainda é 24/12 no Brasil.
  const r = occupancyOf([old], [{ listingId: 'a', startDate: d('2026-12-24'), endDate: d('2026-12-25') }], new Date('2026-12-25T01:00:00Z'));
  assert.equal(r?.bookedNights, 0);
});
