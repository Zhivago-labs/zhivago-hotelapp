import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discountProblem } from './booking-policy.js';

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
