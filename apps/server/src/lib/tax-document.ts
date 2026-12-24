/**
 * CPF e CNPJ: só a conferência matemática (tamanho, repetição e dígitos verificadores). Não prova
 * titularidade nem substitui a verificação oficial da imobiliária (`verified`).
 *
 * O CNPJ alfanumérico (Receita Federal, desde julho de 2026) tem letras nas 12 primeiras posições; o
 * cálculo é o mesmo, com cada caractere valendo `código ASCII - 48`, o que mantém os numéricos iguais.
 * Cópia no site: `apps/web/src/lib/tax-document.ts` (zhivago-web) — mudou aqui, mude lá.
 */
export const INVALID_DOCUMENT_MESSAGE = 'CNPJ ou CPF inválido. Confira os números digitados.';

/** Tira pontuação e espaços: `11.222.333/0001-81` → `11222333000181`. */
export function normalizeTaxDocument(value: string): string {
  return value.replace(/[\s./-]/g, '').toUpperCase();
}

const checkDigit = (chars: string, weights: number[]): number => {
  const rest = weights.reduce((sum, weight, i) => sum + (chars.charCodeAt(i) - 48) * weight, 0) % 11;
  return rest < 2 ? 0 : 11 - rest;
};

const CNPJ_WEIGHTS = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
const CPF_WEIGHTS = [11, 10, 9, 8, 7, 6, 5, 4, 3, 2];

export function isValidTaxDocument(value: string): boolean {
  const doc = normalizeTaxDocument(value);
  if (/^(.)\1+$/.test(doc)) return false;
  const weights = /^\d{11}$/.test(doc) ? CPF_WEIGHTS : /^[0-9A-Z]{12}\d{2}$/.test(doc) ? CNPJ_WEIGHTS : null;
  if (!weights) return false;
  const first = checkDigit(doc, weights.slice(1));
  const second = checkDigit(doc, weights);
  return doc.endsWith(`${first}${second}`);
}
