/**
 * Métricas comerciais canônicas (financeiro do admin). Regras:
 *
 * - Tudo em CENTAVOS inteiros, por evento, com unidade e data do evento.
 * - Nada é multiplicado de novo: o valor de uma reserva já é o total da estadia (com limpeza);
 *   o valor de uma venda é o total acordado; o de uma locação mensal é o valor POR MÊS (unidade
 *   própria, nunca somado com total de venda).
 * - "Valor acordado" (aceite) e "fechamento registrado" são métricas separadas. Nenhuma delas é
 *   receita recebida: a plataforma não intermedia pagamento.
 * - Data do evento: confirmação da reserva (confirmedAt), acordo (agreedAt), fechamento
 *   (dealClosedAt). Um valor renegociado conta pelo valor final, uma vez.
 *
 * Regra para registros anteriores (legado): reserva confirmada sem confirmedAt usa a data de
 * criação; reserva sem total travado usa preço × noites; acordo sem agreedAt usa a última
 * atualização da negociação. Todos entram contados em `legacy` para revisão.
 */

export const toCents = (value: number): number => Math.round(value * 100);

export type BookingRow = {
  status: string;
  createdAt: Date;
  confirmedAt: Date | null;
  price: number | null;
  total: number | null;
  discountedPrice: number | null;
  nights: number | null;
};

export type NegotiationRow = {
  operationType: string;
  status: string;
  agreedValue: number | null;
  agreedAt: Date | null;
  dealClosedAt: Date | null;
  updatedAt: Date;
};

export type MonthBucket = {
  dailyRentCents: number;
  saleAgreedCents: number;
  monthlyRentAgreedCents: number;
  saleClosedCents: number;
  monthlyRentClosedCents: number;
};

export type CommercialMetrics = {
  unit: 'BRL_CENTS';
  from: string;
  to: string;
  totals: MonthBucket & { confirmedBookings: number; saleAgreements: number; monthlyAgreements: number; saleClosings: number; monthlyClosings: number };
  monthly: Record<string, MonthBucket>;
  legacy: { bookingsWithoutConfirmationDate: number; bookingsWithoutLockedTotal: number; agreementsWithoutDate: number };
};

const emptyBucket = (): MonthBucket => ({
  dailyRentCents: 0, saleAgreedCents: 0, monthlyRentAgreedCents: 0, saleClosedCents: 0, monthlyRentClosedCents: 0,
});

const monthKey = (date: Date) => date.toISOString().slice(0, 7);

/** Valor final de uma reserva (total da estadia). Legado sem total: preço × noites. */
export function bookingValue(b: BookingRow): { cents: number; legacyTotal: boolean } {
  if (b.discountedPrice != null) return { cents: toCents(b.discountedPrice), legacyTotal: false };
  if (b.total != null) return { cents: toCents(b.total), legacyTotal: false };
  return { cents: toCents((b.price ?? 0) * Math.max(1, b.nights ?? 1)), legacyTotal: true };
}

export function computeCommercialMetrics(
  bookings: BookingRow[],
  negotiations: NegotiationRow[],
  from: Date,
  to: Date = new Date()
): CommercialMetrics {
  const monthly: Record<string, MonthBucket> = {};
  const totals = { ...emptyBucket(), confirmedBookings: 0, saleAgreements: 0, monthlyAgreements: 0, saleClosings: 0, monthlyClosings: 0 };
  const legacy = { bookingsWithoutConfirmationDate: 0, bookingsWithoutLockedTotal: 0, agreementsWithoutDate: 0 };
  const inWindow = (d: Date) => d >= from && d <= to;
  const bucket = (d: Date) => (monthly[monthKey(d)] ??= emptyBucket());

  for (const b of bookings) {
    if (b.status !== 'CONFIRMED') continue;
    const date = b.confirmedAt ?? b.createdAt;
    if (!inWindow(date)) continue;
    const { cents, legacyTotal } = bookingValue(b);
    if (!b.confirmedAt) legacy.bookingsWithoutConfirmationDate++;
    if (legacyTotal) legacy.bookingsWithoutLockedTotal++;
    bucket(date).dailyRentCents += cents;
    totals.dailyRentCents += cents;
    totals.confirmedBookings++;
  }

  for (const n of negotiations) {
    if (n.operationType !== 'SALE' && n.operationType !== 'MONTHLY_RENT') continue; // diária conta pela reserva
    if ((n.status !== 'AGREED' && n.status !== 'DEAL_CLOSED') || n.agreedValue == null) continue;
    const cents = toCents(n.agreedValue);
    const isSale = n.operationType === 'SALE';

    const agreedDate = n.agreedAt ?? n.updatedAt;
    if (inWindow(agreedDate)) {
      if (!n.agreedAt) legacy.agreementsWithoutDate++;
      const target = bucket(agreedDate);
      if (isSale) { target.saleAgreedCents += cents; totals.saleAgreedCents += cents; totals.saleAgreements++; }
      else { target.monthlyRentAgreedCents += cents; totals.monthlyRentAgreedCents += cents; totals.monthlyAgreements++; }
    }

    if (n.status === 'DEAL_CLOSED' && n.dealClosedAt && inWindow(n.dealClosedAt)) {
      const target = bucket(n.dealClosedAt);
      if (isSale) { target.saleClosedCents += cents; totals.saleClosedCents += cents; totals.saleClosings++; }
      else { target.monthlyRentClosedCents += cents; totals.monthlyRentClosedCents += cents; totals.monthlyClosings++; }
    }
  }

  return { unit: 'BRL_CENTS', from: from.toISOString(), to: to.toISOString(), totals, monthly, legacy };
}
