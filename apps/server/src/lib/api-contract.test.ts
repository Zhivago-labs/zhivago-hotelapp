import assert from 'node:assert/strict';
import { test } from 'node:test';
import { API_CONTRACT, API_CONTRACT_VERSION, CONTRACT_FINGERPRINTS, contractFingerprint, priceUnitOf } from './api-contract.js';
import { legacyModalityFields, OPERATION_TYPES } from './listing-modality.js';
import { MODALITIES } from './catalog-search.js';

test('contrato mudou → versão nova registrada (senão o app publicado pode quebrar sem aviso)', () => {
  assert.equal(API_CONTRACT.version, API_CONTRACT_VERSION);
  assert.equal(
    contractFingerprint(),
    CONTRACT_FINGERPRINTS[API_CONTRACT_VERSION],
    `O contrato mudou. Suba API_CONTRACT_VERSION e registre a impressão digital ${contractFingerprint()} em CONTRACT_FINGERPRINTS.`,
  );
});

test('modalidades do contrato batem com as regras que o servidor aplica', () => {
  assert.deepEqual(API_CONTRACT.modalities.map((m) => m.operationType).sort(), [...OPERATION_TYPES].sort());
  for (const m of API_CONTRACT.modalities) {
    // Campos antigos derivados (app antigo) e chave de busca do site.
    assert.deepEqual(legacyModalityFields(m.operationType), m.legacy);
    assert.equal(MODALITIES[m.search], m.operationType);
    assert.equal(priceUnitOf(m.operationType), m.priceUnit);
    assert.equal(m.bookable, m.operationType === API_CONTRACT.stay.onlyFor);
  }
  assert.equal(priceUnitOf(null), 'total');
});
