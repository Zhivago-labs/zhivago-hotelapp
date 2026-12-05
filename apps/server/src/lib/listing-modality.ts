/**
 * Modalidade do anúncio (P1 · Aprovação e disponibilidade com significados próprios).
 *
 * `operationType` é a fonte: SALE (venda, valor total), MONTHLY_RENT (aluguel mensal, valor por
 * mês) e DAILY_RENT (temporada, valor por noite). Os campos antigos `category` ("venda" |
 * "aluguel") e `billingCycle` ("mês" | "noite") continuam gravados só por compatibilidade (app
 * nativo e telas antigas) e passam a ser sempre DERIVADOS de `operationType` — nunca editados à
 * parte. Clientes antigos que só mandam os campos antigos têm a modalidade traduzida uma vez,
 * aqui, pela mesma regra.
 */

export const OPERATION_TYPES = ['SALE', 'MONTHLY_RENT', 'DAILY_RENT'] as const;
export type OperationType = (typeof OPERATION_TYPES)[number];

export type LegacyModality = { category: 'venda' | 'aluguel'; billingCycle: 'mês' | 'noite' | null };

const LEGACY: Record<OperationType, LegacyModality> = {
  SALE: { category: 'venda', billingCycle: null },
  MONTHLY_RENT: { category: 'aluguel', billingCycle: 'mês' },
  DAILY_RENT: { category: 'aluguel', billingCycle: 'noite' },
};

export function isOperationType(value: unknown): value is OperationType {
  return typeof value === 'string' && (OPERATION_TYPES as readonly string[]).includes(value);
}

/** Campos antigos coerentes com a modalidade. */
export function legacyModalityFields(operationType: OperationType): LegacyModality {
  return { ...LEGACY[operationType] };
}

/**
 * Tradução controlada dos campos antigos (clientes que não mandam `operationType`). Aluguel sem
 * ciclo cai em temporada, como sempre foi (os anúncios antigos eram de diária).
 */
export function operationFromLegacy(category: string | null | undefined, billingCycle: string | null | undefined): OperationType {
  if (category === 'venda') return 'SALE';
  if (category === 'aluguel' && billingCycle === 'mês') return 'MONTHLY_RENT';
  return 'DAILY_RENT';
}

/**
 * Modalidade final de um cadastro ou edição: `operationType` explícito prevalece; senão os campos
 * antigos enviados (completados pelos atuais do anúncio); senão a modalidade atual. Devolve os três
 * campos já coerentes para gravar.
 */
export function resolveModality(
  input: { operationType?: string | null | undefined; category?: string | null | undefined; billingCycle?: string | null | undefined },
  current?: { operationType: string; category: string; billingCycle: string | null } | null
): { operationType: OperationType } & LegacyModality {
  let operationType: OperationType;
  if (isOperationType(input.operationType)) operationType = input.operationType;
  else if (input.category !== undefined || input.billingCycle !== undefined) {
    operationType = operationFromLegacy(input.category ?? current?.category, input.billingCycle !== undefined ? input.billingCycle : current?.billingCycle);
  } else if (current && isOperationType(current.operationType)) operationType = current.operationType;
  else operationType = 'DAILY_RENT';
  return { operationType, ...legacyModalityFields(operationType) };
}

export type ModalityCheck =
  | { kind: 'OK' }
  /** Só falta/sobra o ciclo antigo — completar a partir de `operationType` não muda o significado. */
  | { kind: 'FILLABLE'; expected: LegacyModality }
  /** Campos antigos dizem outra modalidade: alguém precisa conferir qual vale antes de alinhar. */
  | { kind: 'CONFLICT'; expected: LegacyModality; legacySays: OperationType };

/** Confere se os campos antigos dizem a mesma modalidade que `operationType`. */
export function checkModality(listing: { operationType: string; category: string; billingCycle: string | null }): ModalityCheck {
  if (!isOperationType(listing.operationType)) return { kind: 'CONFLICT', expected: LEGACY.DAILY_RENT, legacySays: operationFromLegacy(listing.category, listing.billingCycle) };
  const expected = legacyModalityFields(listing.operationType);
  if (listing.category === expected.category && (listing.billingCycle ?? null) === expected.billingCycle) return { kind: 'OK' };
  if (listing.category !== expected.category) return { kind: 'CONFLICT', expected, legacySays: operationFromLegacy(listing.category, listing.billingCycle) };
  // Mesma categoria. Venda com ciclo sobrando, ou aluguel sem ciclo, é só completar; aluguel com o
  // ciclo do outro tipo (mês × noite) muda a unidade do preço — conflito.
  if (expected.category === 'venda' || listing.billingCycle == null) return { kind: 'FILLABLE', expected };
  return { kind: 'CONFLICT', expected, legacySays: operationFromLegacy(listing.category, listing.billingCycle) };
}
