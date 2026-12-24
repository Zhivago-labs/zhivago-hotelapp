import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isValidTaxDocument, normalizeTaxDocument } from './tax-document.js';

test('documento: CNPJ e CPF válidos passam, com ou sem pontuação', () => {
  for (const doc of ['11.222.333/0001-81', '11222333000181', ' 11 222 333/0001-81 ', '529.982.247-25', '52998224725']) {
    assert.equal(isValidTaxDocument(doc), true, doc);
  }
});

test('documento: CNPJ alfanumérico (exemplo oficial da Receita) passa', () => {
  assert.equal(isValidTaxDocument('12.ABC.345/01DE-35'), true);
  assert.equal(isValidTaxDocument('12.abc.345/01de-35'), true);
  assert.equal(isValidTaxDocument('12.ABC.345/01DE-36'), false);
});

test('documento: repetidos, dígito errado, tamanho errado e texto são recusados', () => {
  for (const doc of ['00000000000000', '00.000.000/0000-00', '11111111111111', '00000000000', '11111111111', '11222333000182', '11222333000191', '52998224724', '52998224735', '1122233300018', '112223330001811', '', '123', 'abc', 'AAAAAAAAAAAAAA', '5299822472A']) {
    assert.equal(isValidTaxDocument(doc), false, doc);
  }
});

test('documento: normalização guarda só os caracteres que contam', () => {
  assert.equal(normalizeTaxDocument('12.abc.345/01de-35'), '12ABC34501DE35');
});
