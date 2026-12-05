import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkModality, operationFromLegacy, resolveModality } from './listing-modality.js';
import { availabilityOf, listingStates, publicationOf } from './listing-states.js';

test('operationType é a fonte: categoria e ciclo antigos saem derivados dele', () => {
  assert.deepEqual(resolveModality({ operationType: 'MONTHLY_RENT', category: 'venda', billingCycle: 'noite' }), { operationType: 'MONTHLY_RENT', category: 'aluguel', billingCycle: 'mês' });
  assert.deepEqual(resolveModality({ operationType: 'SALE' }), { operationType: 'SALE', category: 'venda', billingCycle: null });
  // Cliente antigo (só campos antigos): tradução controlada.
  assert.deepEqual(resolveModality({ category: 'aluguel', billingCycle: 'mês' }), { operationType: 'MONTHLY_RENT', category: 'aluguel', billingCycle: 'mês' });
  assert.equal(operationFromLegacy('aluguel', null), 'DAILY_RENT');
  // Edição que só troca o ciclo usa a categoria atual do anúncio.
  const current = { operationType: 'DAILY_RENT', category: 'aluguel', billingCycle: 'noite' };
  assert.equal(resolveModality({ billingCycle: 'mês' }, current).operationType, 'MONTHLY_RENT');
  // Edição sem nenhum campo de modalidade mantém a atual (e corrige os antigos se estiverem tortos).
  assert.deepEqual(resolveModality({}, { operationType: 'SALE', category: 'venda', billingCycle: 'mês' }), { operationType: 'SALE', category: 'venda', billingCycle: null });
});

test('conferência separa o que dá para completar do que precisa de uma pessoa', () => {
  assert.equal(checkModality({ operationType: 'SALE', category: 'venda', billingCycle: null }).kind, 'OK');
  assert.equal(checkModality({ operationType: 'SALE', category: 'venda', billingCycle: 'mês' }).kind, 'FILLABLE');
  assert.equal(checkModality({ operationType: 'MONTHLY_RENT', category: 'aluguel', billingCycle: null }).kind, 'FILLABLE');
  const saleVsRent = checkModality({ operationType: 'DAILY_RENT', category: 'venda', billingCycle: null });
  assert.equal(saleVsRent.kind, 'CONFLICT');
  assert.equal(saleVsRent.kind === 'CONFLICT' && saleVsRent.legacySays, 'SALE');
  // Mês × noite muda a unidade do preço: conflito, não completa sozinho.
  assert.equal(checkModality({ operationType: 'MONTHLY_RENT', category: 'aluguel', billingCycle: 'noite' }).kind, 'CONFLICT');
});

test('publicação, disponibilidade e verificação têm respostas próprias', () => {
  assert.equal(publicationOf('PENDING'), 'IN_REVIEW');
  assert.equal(publicationOf('SOLD'), 'PUBLISHED');
  assert.equal(publicationOf('REMOVED'), 'ARCHIVED');
  assert.equal(availabilityOf('APPROVED'), 'AVAILABLE');
  assert.equal(availabilityOf('RENTED'), 'RENTED');
  assert.equal(availabilityOf('DRAFT'), null);
  // Pessoa física publica direto e não é "verificada" por isso.
  assert.deepEqual(listingStates({ status: 'APPROVED', organizationId: null, owner: { accountType: 'INDIVIDUAL', verified: true } }), { publication: 'PUBLISHED', availability: 'AVAILABLE', review: 'DIRECT', advertiserVerified: false });
  // Anúncio da imobiliária aprovado pela equipe ≠ imobiliária verificada pela Zhivago.
  assert.deepEqual(listingStates({ status: 'APPROVED', organizationId: 'o', organization: { verified: false } }), { publication: 'PUBLISHED', availability: 'AVAILABLE', review: 'TEAM', advertiserVerified: false });
  assert.equal(listingStates({ status: 'SOLD', organizationId: 'o', organization: { verified: true } }).advertiserVerified, true);
});
