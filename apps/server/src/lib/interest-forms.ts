import { randomBytes } from 'node:crypto';

/**
 * Ficha de interesse — regras puras (sem banco), usadas pelo controller e testadas à parte.
 *
 * A equipe gera um link de uso único para um imóvel e o envia ao cliente (WhatsApp, por exemplo).
 * O cliente confere o imóvel e informa os dados; o envio vira um Contato de fora do site.
 */

/** Por quanto tempo o link aceita resposta. */
export const INTEREST_FORM_TTL_DAYS = 30;

/** Situação mostrada para a equipe e para o cliente. "Vencida" não é gravada: deriva da validade. */
export type InterestFormState = 'PENDING' | 'RECEIVED' | 'CANCELED' | 'EXPIRED';

export function interestFormState(form: { status: string; expiresAt: Date }, now = new Date()): InterestFormState {
  if (form.status === 'RECEIVED') return 'RECEIVED';
  if (form.status === 'CANCELED') return 'CANCELED';
  return form.expiresAt.getTime() <= now.getTime() ? 'EXPIRED' : 'PENDING';
}

/** 24 bytes aleatórios em base64url (32 caracteres): impossível de adivinhar. */
export function newInterestFormToken(): string {
  return randomBytes(24).toString('base64url');
}

/** Formato do token antes de ir ao banco (barra lixo e tentativas óbvias). */
export function isInterestFormToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{32}$/.test(value);
}

export function interestFormExpiry(now = new Date()): Date {
  return new Date(now.getTime() + INTEREST_FORM_TTL_DAYS * 86_400_000);
}

export const VISIT_PERIODS = { MORNING: 'de manhã', AFTERNOON: 'à tarde', EVENING: 'à noite', ANY: 'qualquer horário' } as const;
export type VisitPeriod = keyof typeof VISIT_PERIODS;

/** "2026-12-15" + "AFTERNOON" → "15/12 (segunda), à tarde". */
export function describeVisitPreference(date: string | null | undefined, period: VisitPeriod | null | undefined): string | null {
  if (!date && !period) return null;
  const parts: string[] = [];
  if (date) {
    const d = new Date(`${date}T12:00:00-03:00`);
    const day = d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' });
    const weekday = d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'long' });
    parts.push(`${day} (${weekday})`);
  }
  if (period) parts.push(VISIT_PERIODS[period]);
  return parts.join(', ');
}

/** Dia de visita aceito: de hoje até 90 dias à frente (dia em Brasília, formato AAAA-MM-DD). */
export function isAcceptableVisitDate(date: string, now = new Date()): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const day = new Date(`${date}T12:00:00-03:00`);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) return false;
  const today = now.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const limit = new Date(now.getTime() + 90 * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  return date >= today && date <= limit;
}

/** Telefone com DDD: 10 a 13 dígitos (com ou sem 55). */
export function isPhoneWithAreaCode(value: string): boolean {
  const digits = value.replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 13;
}
