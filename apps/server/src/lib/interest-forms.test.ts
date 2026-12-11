import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeVisitPreference,
  interestFormExpiry,
  interestFormState,
  isAcceptableVisitDate,
  isInterestFormToken,
  isPhoneWithAreaCode,
  newInterestFormToken,
} from './interest-forms.js';

const now = new Date('2026-12-10T15:00:00Z'); // 12h em Brasília

test('situação: vencida deriva da validade; recebida e cancelada valem mesmo vencidas', () => {
  const past = new Date(now.getTime() - 1);
  const future = new Date(now.getTime() + 1000);
  assert.equal(interestFormState({ status: 'PENDING', expiresAt: future }, now), 'PENDING');
  assert.equal(interestFormState({ status: 'PENDING', expiresAt: past }, now), 'EXPIRED');
  assert.equal(interestFormState({ status: 'RECEIVED', expiresAt: past }, now), 'RECEIVED');
  assert.equal(interestFormState({ status: 'CANCELED', expiresAt: future }, now), 'CANCELED');
});

test('token: 32 caracteres base64url, diferentes a cada geração', () => {
  const a = newInterestFormToken();
  const b = newInterestFormToken();
  assert.equal(a.length, 32);
  assert.ok(isInterestFormToken(a));
  assert.notEqual(a, b);
  assert.equal(isInterestFormToken('curto'), false);
  assert.equal(isInterestFormToken(`${a.slice(0, 31)}/`), false);
});

test('validade de 30 dias', () => {
  assert.equal(interestFormExpiry(now).getTime() - now.getTime(), 30 * 86_400_000);
});

test('dia de visita: hoje até 90 dias, data real', () => {
  assert.ok(isAcceptableVisitDate('2026-12-10', now));
  assert.ok(isAcceptableVisitDate('2027-03-10', now));
  assert.equal(isAcceptableVisitDate('2026-12-09', now), false, 'passado');
  assert.equal(isAcceptableVisitDate('2027-03-11', now), false, 'mais de 90 dias');
  assert.equal(isAcceptableVisitDate('2027-02-30', now), false, 'data inexistente');
  assert.equal(isAcceptableVisitDate('10/12/2026', now), false, 'formato');
});

test('preferência de visita em texto', () => {
  assert.equal(describeVisitPreference('2026-12-14', 'AFTERNOON'), '14/12 (segunda-feira), à tarde');
  assert.equal(describeVisitPreference(null, 'ANY'), 'qualquer horário');
  assert.equal(describeVisitPreference('2026-12-14', 'MORNING'), '14/12 (segunda-feira), de manhã');
  assert.equal(describeVisitPreference(null, null), null);
});

test('telefone com DDD', () => {
  assert.ok(isPhoneWithAreaCode('(31) 99999-0000'));
  assert.ok(isPhoneWithAreaCode('+55 31 99999-0000'));
  assert.equal(isPhoneWithAreaCode('99999-0000'), false);
});
