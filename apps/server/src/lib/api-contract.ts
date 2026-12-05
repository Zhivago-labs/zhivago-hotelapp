import { createHash } from 'node:crypto';

/**
 * Contrato da API entre o servidor e os clientes (site e app) — P1 · Web como referência para o
 * app. As regras que os dois precisam aplicar igual (modalidade, preço, datas, sessão) ficam aqui,
 * num só lugar, e são publicadas em `GET /contract`. Toda resposta leva o cabeçalho
 * `X-Zhivago-Contract` com a versão.
 *
 * Mudou alguma regra ou tirou/renomeou um campo listado em `shapes`? Suba `API_CONTRACT_VERSION` e
 * registre a impressão digital nova em `CONTRACT_FINGERPRINTS` (o teste `api-contract.test.ts`
 * falha enquanto isso não for feito — é o aviso de que o app publicado pode quebrar). Acrescentar
 * campo novo numa resposta não muda o contrato.
 *
 * Os testes `tests/client-parity.db.ts` exercitam os mesmos cenários pelas rotas que o site usa e
 * pelas que o app usa, contra o banco, e conferem que dão o mesmo resultado.
 */
export const API_CONTRACT_VERSION = 2;
export const API_CONTRACT_HEADER = 'X-Zhivago-Contract';

export const API_CONTRACT = {
  version: API_CONTRACT_VERSION,
  /** A modalidade vem de `operationType`; `category`/`billingCycle` são derivados (legado). */
  modalities: [
    { operationType: 'SALE', search: 'venda', label: 'Venda', priceUnit: 'total', bookable: false, legacy: { category: 'venda', billingCycle: null } },
    { operationType: 'MONTHLY_RENT', search: 'aluguel', label: 'Aluguel mensal', priceUnit: 'mês', bookable: false, legacy: { category: 'aluguel', billingCycle: 'mês' } },
    { operationType: 'DAILY_RENT', search: 'temporada', label: 'Temporada', priceUnit: 'noite', bookable: true, legacy: { category: 'aluguel', billingCycle: 'noite' } },
  ],
  price: {
    /** Faixa e ordem por preço só valem com modalidade escolhida (R$ 2.000/mês ≠ R$ 2.000 de venda). */
    requiresModality: true,
    currency: 'BRL',
  },
  stay: {
    /** Calendário e reserva só para diária. */
    onlyFor: 'DAILY_RENT',
    dateFormat: 'YYYY-MM-DD',
    /** A saída é sempre depois da entrada; o dia da saída não conta como noite. */
    checkoutAfterCheckin: true,
    checkoutDayIsFree: true,
    /** Estadia mínima do anúncio (`minimumNights`), nunca menos que 1. */
    minimumNights: 1,
    /** Busca por datas aceita de 1 a 365 noites. */
    searchMaxNights: 365,
    /** total = diária × noites + taxa de limpeza (uma vez por estadia). */
    total: 'price * nights + cleaningFee',
    pastCheckinRejected: true,
  },
  session: {
    scheme: 'Bearer',
    login: 'POST /auth/login',
    me: 'GET /auth/me',
    ttlDays: 7,
    /** Suspensão, banimento ou troca de papel derrubam as sessões abertas. */
    revocation: 'tokenVersion',
    expiredStatus: 401,
  },
  /** Campos que os clientes leem em cada resposta. Podem vir outros; estes não podem faltar. */
  shapes: {
    catalogCard: ['id', 'name', 'price', 'operationType', 'category', 'billingCycle', 'priceUnit', 'states', 'location', 'cidade', 'uf', 'bairro', 'bedrooms', 'bathrooms', 'parking', 'images', 'cleaningFee', 'minimumNights', 'organization', 'owner'],
    catalogSearch: ['listings', 'total', 'page', 'pageSize', 'totalPages', 'modality', 'priceUnit', 'stay', 'ignored'],
    stayQuote: ['nights', 'checkIn', 'checkOut', 'subtotal', 'cleaningFee', 'total'],
    listingDetail: ['id', 'name', 'price', 'operationType', 'category', 'billingCycle', 'priceUnit', 'states', 'status', 'images', 'minimumNights', 'cleaningFee'],
    booking: ['booking', 'conversationId'],
    bookingRecord: ['id', 'listingId', 'startDate', 'endDate', 'status', 'nights', 'subtotal', 'total'],
    session: ['token', 'user'],
    me: ['id', 'name', 'email', 'role', 'accountType'],
    error: ['error'],
    /** `GET /conversations/:id/messages?limit=N[&before=id]` (site). Sem `limit`: array inteiro (app). */
    messagePage: ['messages', 'hasMore', 'nextBefore'],
  },
} as const;

export type ApiContract = typeof API_CONTRACT;

/** Impressão digital do contrato: muda sempre que uma regra ou um campo obrigatório muda. */
export function contractFingerprint(contract: unknown = API_CONTRACT): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value as object).sort().map((k) => [k, stable((value as Record<string, unknown>)[k])]));
    }
    return value;
  };
  return createHash('sha256').update(JSON.stringify(stable(contract))).digest('hex').slice(0, 16);
}

/** Uma entrada por versão publicada. A 1 é o contrato implícito de antes (sem `/contract`). */
export const CONTRACT_FINGERPRINTS: Record<number, string> = {
  2: 'e5cfc8b789790c78',
};

/** Unidade do preço a partir da modalidade (mesma regra do catálogo, do detalhe e do app). */
export function priceUnitOf(operationType: string | null | undefined): 'total' | 'mês' | 'noite' {
  return API_CONTRACT.modalities.find((m) => m.operationType === operationType)?.priceUnit ?? 'total';
}
