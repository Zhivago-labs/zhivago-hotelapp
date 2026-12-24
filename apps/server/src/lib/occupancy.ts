/**
 * Taxa de ocupação da temporada: noites reservadas ÷ noites em que os imóveis estiveram anunciados,
 * na janela dos últimos `OCCUPANCY_WINDOW_DAYS` dias (sem contar a noite de hoje, que ainda não terminou).
 * Datas de estadia são dias de calendário guardados em meia-noite UTC; a noite da saída não conta.
 */
export const OCCUPANCY_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;

const dayIndex = (date: Date) => Math.floor(date.getTime() / DAY_MS);
const brazilDay = (date: Date) => dayIndex(new Date(`${date.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })}T00:00:00Z`));

export interface Occupancy { rate: number; bookedNights: number; availableNights: number; windowDays: number }

/** `null` quando não há noite nenhuma para medir (sem imóvel de temporada no ar, ou publicado hoje). */
export function occupancyOf(
  listings: { id: string; createdAt: Date }[],
  bookings: { listingId: string; startDate: Date; endDate: Date }[],
  now = new Date()
): Occupancy | null {
  const end = brazilDay(now);
  const start = end - OCCUPANCY_WINDOW_DAYS;
  let bookedNights = 0;
  let availableNights = 0;
  for (const listing of listings) {
    // Imóvel recente só conta a partir do dia em que foi cadastrado.
    const from = Math.max(start, brazilDay(listing.createdAt));
    availableNights += Math.max(0, end - from);
    const nights = new Set<number>();
    for (const booking of bookings) {
      if (booking.listingId !== listing.id) continue;
      for (let night = Math.max(from, dayIndex(booking.startDate)); night < Math.min(end, dayIndex(booking.endDate)); night++) nights.add(night);
    }
    bookedNights += nights.size;
  }
  if (availableNights === 0) return null;
  return { rate: Math.round((bookedNights / availableNights) * 100), bookedNights, availableNights, windowDays: OCCUPANCY_WINDOW_DAYS };
}
