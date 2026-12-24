import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FastifyRequest } from 'fastify';
import { rateLimitKey, rateLimitMax } from './rate-limit-key.js';

const req = (authorization?: string) => ({ ip: '203.0.113.7', headers: authorization ? { authorization } : {} }) as unknown as FastifyRequest;
const verify = (token: string) => {
  if (token === 'ok') return { id: 'u1' };
  throw new Error('invalid');
};

test('limite: token válido conta por usuário', () => {
  assert.equal(rateLimitKey(req('Bearer ok'), verify), 'user:u1');
});

test('limite: sem token ou token inválido conta por IP', () => {
  assert.equal(rateLimitKey(req(), verify), 'ip:203.0.113.7');
  assert.equal(rateLimitKey(req('Bearer forjado'), verify), 'ip:203.0.113.7');
  assert.equal(rateLimitKey(req('Basic abc'), verify), 'ip:203.0.113.7');
});

test('limite: folga só para usuário identificado', () => {
  assert.equal(rateLimitMax(rateLimitKey(req('Bearer ok'), verify)), 300);
  assert.equal(rateLimitMax(rateLimitKey(req('Bearer forjado'), verify)), 100);
  assert.equal(rateLimitMax(rateLimitKey(req(), verify)), 100);
});
