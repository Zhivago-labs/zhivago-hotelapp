import { isRequestExpired } from './bookings.js';

/**
 * Política única de reserva (diária): as mesmas regras valem na criação, aprovação, aceite de
 * valor no chat, ajuste de preço e cancelamento — HTTP, comandos do chat e painel admin chamam
 * daqui. Pagamento e eventual estorno são tratados entre as partes: a plataforma não calcula nem
 * executa reembolso.
 */

/** Versão das condições que o hóspede aceita ao pedir a reserva (gravada em Booking.termsVersion). */
export const BOOKING_TERMS_VERSION = '2026-12-05';

export type PolicyError = { status: number; error: string };

type ListingForBooking = {
  status: string;
  operationType: string;
  minimumNights: number | null;
  customMaxGuests: number | null;
};

/** Anúncio pode receber/confirmar reservas agora (mesmo critério do catálogo público). */
export function listingAcceptsBookings(listing: { status: string; operationType: string }): PolicyError | null {
  if (listing.operationType !== 'DAILY_RENT') {
    return { status: 400, error: 'Reservas só estão disponíveis para aluguel por diária.' };
  }
  if (listing.status !== 'APPROVED') {
    return { status: 409, error: 'Este anúncio não está disponível para reservas no momento.' };
  }
  return null;
}

/**
 * Pedido novo: anúncio disponível, período válido (checkout não conta como noite — entrar no dia
 * da saída de outra estadia é permitido), estadia mínima e capacidade.
 * `guests` é opcional só por compatibilidade com o app antigo, que ainda não envia o campo.
 */
export function checkNewBookingRequest(
  listing: ListingForBooking,
  { startDate, endDate, guests }: { startDate: Date; endDate: Date; guests?: number | undefined }
): (PolicyError & { nights?: undefined }) | { nights: number; status?: undefined } {
  const unavailable = listingAcceptsBookings(listing);
  if (unavailable) return unavailable;

  const nights = (endDate.getTime() - startDate.getTime()) / 86_400_000;
  const minimumNights = Math.max(1, listing.minimumNights ?? 1);
  if (!Number.isInteger(nights) || nights < minimumNights) {
    return { status: 400, error: `A estadia mínima é de ${minimumNights} noite(s). Escolha uma saída posterior à entrada.` };
  }
  if (isRequestExpired({ status: 'PENDING', startDate, endDate })) {
    return { status: 400, error: 'A data de entrada já passou.' };
  }
  if (guests !== undefined && listing.customMaxGuests != null && guests > listing.customMaxGuests) {
    const max = listing.customMaxGuests;
    return {
      status: 400,
      error: `Este imóvel recebe até ${max} hóspede${max === 1 ? '' : 's'}. Para um grupo maior, converse com o anfitrião antes de reservar.`,
    };
  }
  return { nights };
}

/** Ajuste avulso de preço só antes da confirmação; depois, só por negociação registrada. */
export function priceAdjustmentAllowed(booking: { status: string }): PolicyError | null {
  if (booking.status !== 'PENDING') {
    return {
      status: 409,
      error: 'Depois da confirmação, o valor só muda por uma proposta de alteração aceita pelas duas partes.',
    };
  }
  return null;
}

/**
 * Desconto pontual: `discountedPrice` é o NOVO total da reserva, então precisa ficar abaixo do total
 * gravado no pedido (`total`, ou `price` nas reservas antigas). Sem total conhecido, não há como conferir.
 */
export function discountProblem(
  booking: { total: number | null; price: number | null },
  discountedPrice: number | null
): PolicyError | null {
  if (discountedPrice === null) return null;
  const base = booking.total ?? booking.price;
  if (base == null || base <= 0) {
    return { status: 409, error: 'Esta reserva não tem um total registrado; não é possível aplicar desconto.' };
  }
  if (discountedPrice >= base) {
    return { status: 400, error: `O valor com desconto precisa ser menor que o total da reserva (R$ ${base.toFixed(2).replace('.', ',')}).` };
  }
  return null;
}

// ─── ALTERAÇÃO DE RESERVA CONFIRMADA ─────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const BRT_OFFSET_MS = 3 * 60 * 60 * 1000;
const cents = (value: number) => Math.round(value * 100) / 100;

/** Total vigente da reserva (mesma regra do financeiro: desconto/negociado › total › preço). */
export function currentBookingTotal(booking: { discountedPrice: number | null; total: number | null; price: number | null }): number | null {
  return booking.discountedPrice ?? booking.total ?? booking.price ?? null;
}

type BookingForChange = {
  status: string;
  startDate: Date;
  endDate: Date;
  total: number | null;
  price: number | null;
  discountedPrice: number | null;
  nightlyRateSnapshot: number | null;
  cleaningFeeSnapshot: number | null;
};

/**
 * Proposta de alteração de reserva confirmada (datas e/ou valor). Vale para quem propõe e é
 * reconferida no aceite. Regras: só confirmada e não finalizada; estadia já iniciada só muda a
 * saída; novo período respeita a estadia mínima e não começa nem termina no passado; sem valor
 * informado, o total é recalculado pela diária e taxa gravadas na reserva; valor informado precisa
 * ser positivo e até 5× o de referência (protege contra erro de digitação — o outro lado ainda
 * confere antes de aceitar). Sobreposição com outras reservas é checada na transação.
 */
export function checkBookingChange(
  booking: BookingForChange,
  listing: { operationType: string; minimumNights: number | null; price: number },
  change: { toStartDate: Date; toEndDate: Date; toTotal?: number | undefined },
  now: Date = new Date()
): PolicyError | { nights: number; total: number; recalculated: number } {
  if (listing.operationType !== 'DAILY_RENT') return { status: 400, error: 'Só reservas de diária podem ser alteradas.' };
  if (booking.status !== 'CONFIRMED') return { status: 409, error: 'Só reservas confirmadas podem ser alteradas por proposta.' };
  if (now.getTime() >= booking.endDate.getTime() + BRT_OFFSET_MS) {
    return { status: 409, error: 'Esta estadia já foi finalizada e não pode mais ser alterada.' };
  }

  const { toStartDate, toEndDate } = change;
  const nights = (toEndDate.getTime() - toStartDate.getTime()) / DAY_MS;
  const minimumNights = Math.max(1, listing.minimumNights ?? 1);
  if (!Number.isInteger(nights) || nights < minimumNights) {
    return { status: 400, error: `A estadia mínima é de ${minimumNights} noite(s). Escolha uma saída posterior à entrada.` };
  }
  const startChanged = toStartDate.getTime() !== booking.startDate.getTime();
  const started = now.getTime() >= booking.startDate.getTime() + BRT_OFFSET_MS;
  if (started && startChanged) {
    return { status: 400, error: 'A estadia já começou: só a data de saída pode ser alterada.' };
  }
  if (startChanged && now.getTime() >= toStartDate.getTime() + DAY_MS + BRT_OFFSET_MS) {
    return { status: 400, error: 'A nova data de entrada já passou.' };
  }
  if (now.getTime() >= toEndDate.getTime() + BRT_OFFSET_MS) {
    return { status: 400, error: 'A nova data de saída já passou.' };
  }

  const rate = booking.nightlyRateSnapshot ?? listing.price;
  const recalculated = cents(rate * nights + (booking.cleaningFeeSnapshot ?? 0));
  const datesChanged = startChanged || toEndDate.getTime() !== booking.endDate.getTime();
  const current = currentBookingTotal(booking);

  let total: number;
  if (change.toTotal === undefined) {
    if (!datesChanged) return { status: 400, error: 'Informe as novas datas ou o novo valor da reserva.' };
    total = recalculated;
  } else {
    total = cents(change.toTotal);
    const reference = Math.max(recalculated, current ?? 0);
    if (!(total > 0)) return { status: 400, error: 'O novo valor precisa ser maior que zero.' };
    if (total > reference * 5) {
      return { status: 400, error: `O novo valor parece errado: é mais de 5 vezes o valor de referência (R$ ${reference.toFixed(2).replace('.', ',')}).` };
    }
  }
  if (!datesChanged && current !== null && total === cents(current)) {
    return { status: 400, error: 'A proposta é igual à reserva atual. Mude as datas ou o valor.' };
  }
  return { nights, total, recalculated };
}
