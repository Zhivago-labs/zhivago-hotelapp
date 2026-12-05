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
      error: 'Depois da confirmação, o valor da reserva só muda por uma nova negociação aceita pelas duas partes no chat.',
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
