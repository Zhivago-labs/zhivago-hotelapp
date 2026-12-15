import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from './prisma.js';
import { catalogListing } from './catalog-listing.js';
import { overlappingStay } from './bookings.js';
import { listingStates } from './listing-states.js';
import { priceUnitOf } from './api-contract.js';

/**
 * Busca do catálogo no PostgreSQL (P1 · Busca por modalidade). Antes o catálogo inteiro ia ao
 * navegador e era filtrado e paginado lá; com "Todos", a faixa e a ordenação por preço comparavam
 * valor de venda, mês e noite como se fossem a mesma coisa.
 *
 * Regras:
 * - A modalidade vem de `operationType` (venda = SALE, aluguel = MONTHLY_RENT, temporada = DAILY_RENT).
 * - Faixa de preço e ordenação por preço só valem com uma modalidade escolhida; sem ela são
 *   ignoradas (e a resposta diz quais foram ignoradas, para a tela explicar).
 * - Cada resultado diz a unidade do valor (`priceUnit`). Na temporada com datas, traz o total do
 *   período (noites × diária + limpeza) e deixa de fora quem tem estadia confirmada nas datas ou
 *   exige mais noites.
 * - Só os campos que o cartão usa saem da API (projeção), e a paginação é no banco.
 */

export const MODALITIES = { venda: 'SALE', aluguel: 'MONTHLY_RENT', temporada: 'DAILY_RENT' } as const;
export type Modality = keyof typeof MODALITIES;
export const SORTS = ['relevance', 'newest', 'price_asc', 'price_desc'] as const;
export const DEFAULT_PAGE_SIZE = 24;
const MAX_PAGE_SIZE = 48;
const MAX_IDS = 60;
const MAX_STAY_NIGHTS = 365;

const int = (max: number) => z.coerce.number().int().min(0).max(max).optional().catch(undefined);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().catch(undefined);

export const searchQuerySchema = z.object({
  q: z.string().trim().max(100).optional().catch(undefined),
  tipo: z.enum(['casa', 'apartamento']).optional().catch(undefined),
  modalidade: z.enum(['venda', 'aluguel', 'temporada']).optional().catch(undefined),
  // Nome antigo do mesmo filtro (links da home e buscas salvas).
  categoria: z.enum(['venda', 'aluguel', 'temporada']).optional().catch(undefined),
  precoMin: int(9_999_999_999),
  precoMax: int(9_999_999_999),
  quartos: int(20),
  banheiros: int(20),
  vagas: int(20),
  comodidades: z.string().max(400).optional().catch(undefined),
  anunciante: z.enum(['proprietario', 'imobiliaria']).optional().catch(undefined),
  // Vitrine da imobiliária: só os anúncios públicos dessa organização (o id é público, como no anúncio).
  imobiliaria: z.string().uuid().optional().catch(undefined),
  ordem: z.enum(SORTS).optional().catch(undefined),
  pagina: z.coerce.number().int().min(1).max(10_000).optional().catch(undefined),
  porPagina: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).optional().catch(undefined),
  entrada: day,
  saida: day,
  ids: z.string().max(MAX_IDS * 40).optional().catch(undefined),
});

export type SearchParams = {
  q?: string | undefined;
  type?: 'casa' | 'apartamento' | undefined;
  modality?: Modality | undefined;
  minPrice?: number | undefined;
  maxPrice?: number | undefined;
  minBedrooms?: number | undefined;
  minBathrooms?: number | undefined;
  minParking?: number | undefined;
  amenities: string[];
  advertiser?: 'proprietario' | 'imobiliaria' | undefined;
  organizationId?: string | undefined;
  sort: (typeof SORTS)[number];
  page: number;
  pageSize: number;
  stay?: { start: Date; end: Date; nights: number } | undefined;
  ids?: string[] | undefined;
  /** Filtros recebidos e não aplicados, com o motivo em português para a tela. */
  ignored: { field: string; reason: string }[];
};

function parseDay(value: string | undefined): Date | null {
  if (!value) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date;
}

/** Valida e normaliza a query (valores inválidos são descartados, nunca derrubam a busca). */
export function parseSearchParams(raw: unknown): SearchParams {
  const query = searchQuerySchema.parse(raw ?? {});
  const ignored: SearchParams['ignored'] = [];
  const modality = query.modalidade ?? query.categoria;
  let minPrice = query.precoMin;
  let maxPrice = query.precoMax;
  let sort = query.ordem ?? 'relevance';

  if (!modality) {
    if (minPrice !== undefined || maxPrice !== undefined) {
      ignored.push({ field: 'preco', reason: 'Escolha Comprar, Alugar ou Temporada para filtrar por preço.' });
      minPrice = maxPrice = undefined;
    }
    if (sort === 'price_asc' || sort === 'price_desc') {
      ignored.push({ field: 'ordem', reason: 'Escolha Comprar, Alugar ou Temporada para ordenar por preço.' });
      sort = 'relevance';
    }
  }
  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) [minPrice, maxPrice] = [maxPrice, minPrice];

  let stay: SearchParams['stay'];
  const start = parseDay(query.entrada);
  const end = parseDay(query.saida);
  if (start || end) {
    const nights = start && end ? Math.round((end.getTime() - start.getTime()) / 86_400_000) : 0;
    if (modality !== 'temporada') ignored.push({ field: 'datas', reason: 'Datas só valem para Temporada.' });
    else if (!start || !end || nights < 1) ignored.push({ field: 'datas', reason: 'A saída precisa ser depois da entrada.' });
    else if (nights > MAX_STAY_NIGHTS) ignored.push({ field: 'datas', reason: `O período pode ter até ${MAX_STAY_NIGHTS} noites.` });
    else stay = { start: start!, end: end!, nights };
  }

  const ids = query.ids?.split(',').map((s) => s.trim()).filter((s) => /^[\w-]{1,40}$/.test(s)).slice(0, MAX_IDS);
  return {
    q: query.q || undefined,
    type: query.tipo,
    modality,
    minPrice,
    maxPrice,
    minBedrooms: query.quartos || undefined,
    minBathrooms: query.banheiros || undefined,
    minParking: query.vagas || undefined,
    amenities: (query.comodidades ?? '').split(',').map((s) => s.trim()).filter((s) => /^[a-z_]{2,40}$/.test(s)).slice(0, 20),
    advertiser: query.anunciante,
    organizationId: query.imobiliaria,
    sort,
    page: query.pagina ?? 1,
    pageSize: query.porPagina ?? DEFAULT_PAGE_SIZE,
    stay,
    ids: ids?.length ? ids : undefined,
    ignored,
  };
}

/** Texto sem acento e em minúsculas — mesma normalização do lado SQL (`translate`). */
export function foldText(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}
const ACCENTED = 'áàâãäéèêëíìîïóòôõöúùûüçñ';
const PLAIN = 'aaaaaeeeeiiiiooooouuuucn';
const folded = (column: string) => Prisma.raw(`translate(lower(coalesce(${column}, '')), '${ACCENTED}', '${PLAIN}')`);

/** Anúncios públicos: publicados, disponíveis e não demonstrativos. */
export const PUBLIC_CATALOG: Prisma.ListingWhereInput = { status: 'APPROVED', isDemo: false };

/** Campos que o cartão do catálogo usa — nada de descrição, regras, piso de negociação etc. */
export const CATALOG_CARD_SELECT = {
  id: true,
  name: true,
  price: true,
  originalPrice: true,
  type: true,
  category: true,
  billingCycle: true,
  operationType: true,
  bairro: true,
  cidade: true,
  uf: true,
  bedrooms: true,
  bathrooms: true,
  parking: true,
  privateArea: true,
  totalArea: true,
  amenities: true,
  condoFee: true,
  iptuAnnual: true,
  iptuMonthly: true,
  cleaningFee: true,
  minimumNights: true,
  status: true,
  isDemo: true,
  viewCount: true,
  ownerId: true,
  organizationId: true,
  createdAt: true,
  updatedAt: true,
  owner: { select: { id: true, name: true, avatar: true, accountType: true, companyName: true, logoUrl: true, creci: true, verified: true } },
  organization: { select: { id: true, name: true, logo: true, verified: true } },
  images: { orderBy: { order: 'asc' }, select: { id: true, url: true, order: true } },
} satisfies Prisma.ListingSelect;

type CardRow = Prisma.ListingGetPayload<{ select: typeof CATALOG_CARD_SELECT }>;

/** Monta o `where` do Prisma (o texto livre vem à parte, como lista de ids casados no SQL). */
export function buildCatalogWhere(p: SearchParams, textIds?: string[]): Prisma.ListingWhereInput {
  const and: Prisma.ListingWhereInput[] = [PUBLIC_CATALOG];
  if (p.ids) and.push({ id: { in: p.ids } });
  if (p.organizationId) and.push({ organizationId: p.organizationId });
  if (textIds) and.push({ id: { in: textIds } });
  if (p.type) and.push({ type: p.type });
  if (p.modality) and.push({ operationType: MODALITIES[p.modality] });
  if (p.minPrice !== undefined) and.push({ price: { gte: p.minPrice } });
  if (p.maxPrice !== undefined) and.push({ price: { lte: p.maxPrice } });
  if (p.minBedrooms) and.push({ bedrooms: { gte: p.minBedrooms } });
  if (p.minBathrooms) and.push({ bathrooms: { gte: p.minBathrooms } });
  if (p.minParking) and.push({ parking: { gte: p.minParking } });
  for (const id of p.amenities) {
    // JSON (`["wifi","tv"]`) ou o formato antigo separado por vírgula.
    and.push({ OR: [{ amenities: { contains: `"${id}"` } }, { AND: [{ NOT: { amenities: { startsWith: '[' } } }, { amenities: { contains: id } }] }] });
  }
  // Mesma regra do cartão: imobiliária = organização vinculada ou conta de imobiliária.
  if (p.advertiser === 'imobiliaria') and.push({ OR: [{ organizationId: { not: null } }, { owner: { accountType: 'AGENCY' } }] });
  if (p.advertiser === 'proprietario') and.push({ organizationId: null, NOT: { owner: { accountType: 'AGENCY' } } });
  if (p.stay) {
    and.push({ OR: [{ minimumNights: null }, { minimumNights: { lte: p.stay.nights } }] });
    and.push({ bookings: { none: { status: 'CONFIRMED', ...overlappingStay(p.stay.start, p.stay.end) } } });
  }
  return { AND: and };
}

function orderFor(sort: SearchParams['sort']): Prisma.ListingOrderByWithRelationInput[] {
  if (sort === 'price_asc') return [{ price: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }];
  if (sort === 'price_desc') return [{ price: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }];
  if (sort === 'newest') return [{ createdAt: 'desc' }, { id: 'asc' }];
  // "Mais relevantes": visualizações, depois o mais recente (id desempata para a paginação ser estável).
  return [{ viewCount: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }];
}

/** Ids de anúncios públicos cujo nome, bairro ou cidade contém o texto (sem diferenciar acentos). */
async function matchText(q: string): Promise<string[]> {
  const term = `%${foldText(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Listing"
    WHERE "status" = 'APPROVED' AND "isDemo" = false
      AND (${folded('"name"')} LIKE ${term} OR ${folded('"bairro"')} LIKE ${term}
        OR ${folded('"cidade"')} LIKE ${term} OR ${folded('"uf"')} LIKE ${term}
        OR ${folded(`concat_ws(', ', "bairro", concat_ws(' - ', "cidade", "uf"))`)} LIKE ${term})`;
  return rows.map((r) => r.id);
}

/** Cartão do catálogo: endereço reduzido à região, unidade do preço e, com datas, total da estadia. */
export function catalogCard(row: CardRow, stay?: SearchParams['stay']) {
  const card = { ...catalogListing({ ...row, cep: null, logradouro: null, numero: null, complemento: null }), priceUnit: priceUnitOf(row.operationType), states: listingStates(row) };
  if (stay && row.operationType === 'DAILY_RENT') {
    const subtotal = row.price * stay.nights;
    const cleaningFee = row.cleaningFee ?? 0;
    return { ...card, stay: { nights: stay.nights, checkIn: stay.start.toISOString().slice(0, 10), checkOut: stay.end.toISOString().slice(0, 10), subtotal, cleaningFee, total: Math.round((subtotal + cleaningFee) * 100) / 100 } };
  }
  return card;
}

export async function searchCatalog(p: SearchParams) {
  const textIds = p.q ? await matchText(p.q) : undefined;
  const where = buildCatalogWhere(p, textIds);
  const [total, rows] = await Promise.all([
    prisma.listing.count({ where }),
    prisma.listing.findMany({ where, select: CATALOG_CARD_SELECT, orderBy: orderFor(p.sort), skip: (p.page - 1) * p.pageSize, take: p.pageSize }),
  ]);
  const totalPages = Math.max(1, Math.ceil(total / p.pageSize));
  return {
    listings: rows.map((row) => catalogCard(row, p.stay)),
    total,
    page: p.page,
    pageSize: p.pageSize,
    totalPages,
    modality: p.modality ?? null,
    priceUnit: p.modality ? priceUnitOf(MODALITIES[p.modality]) : null,
    stay: p.stay ? { nights: p.stay.nights, checkIn: p.stay.start.toISOString().slice(0, 10), checkOut: p.stay.end.toISOString().slice(0, 10) } : null,
    ignored: p.ignored,
  };
}

/** Anúncios pedidos por id (vistos recentemente, favoritos), na ordem pedida, só os públicos. */
export async function catalogByIds(ids: string[]) {
  const rows = await prisma.listing.findMany({ where: { AND: [PUBLIC_CATALOG, { id: { in: ids } }] }, select: CATALOG_CARD_SELECT });
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)).filter((r): r is CardRow => !!r).map((r) => catalogCard(r));
}

/** Regiões com anúncios publicados (bairro, cidade - UF), com contagem — sugestões da busca. */
export async function catalogRegions(limit = 300) {
  const groups = await prisma.listing.groupBy({
    by: ['bairro', 'cidade', 'uf'],
    where: PUBLIC_CATALOG,
    _count: { _all: true },
    orderBy: { _count: { id: 'desc' } },
    take: limit,
  });
  const regions = new Map<string, number>();
  const cities = new Map<string, { label: string; query: string; count: number }>();
  const neighborhoods = new Map<string, { label: string; count: number }>();
  for (const g of groups) {
    const city = [g.cidade?.trim(), g.uf?.trim()].filter(Boolean).join(' - ');
    const region = [g.bairro?.trim(), city].filter(Boolean).join(', ');
    if (region) regions.set(region, (regions.get(region) ?? 0) + g._count._all);
    const bairro = g.bairro?.trim();
    if (bairro) {
      const n = neighborhoods.get(bairro.toLowerCase());
      if (n) n.count += g._count._all; else neighborhoods.set(bairro.toLowerCase(), { label: bairro, count: g._count._all });
    }
    const name = g.cidade?.trim();
    if (name) {
      const key = `${name.toLowerCase()}|${g.uf?.trim().toLowerCase() ?? ''}`;
      const current = cities.get(key);
      if (current) current.count += g._count._all;
      else cities.set(key, { label: city, query: name, count: g._count._all });
    }
  }
  return {
    regions: [...regions].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    cities: [...cities.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    neighborhoods: [...neighborhoods.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
  };
}

/**
 * Resumo da home sem baixar o catálogo: destaques (com foto, por relevância), contagem e foto de
 * cada modalidade, cidades com contagem e foto, e sugestões do campo "Onde".
 */
export async function catalogHome(featuredLimit = 6) {
  const withPhoto: Prisma.ListingWhereInput = { AND: [PUBLIC_CATALOG, { images: { some: {} } }] };
  const relevance = orderFor('relevance');
  const [featured, counts, places] = await Promise.all([
    prisma.listing.findMany({ where: withPhoto, select: CATALOG_CARD_SELECT, orderBy: relevance, take: featuredLimit }),
    prisma.listing.groupBy({ by: ['operationType'], where: PUBLIC_CATALOG, _count: { _all: true } }),
    catalogRegions(),
  ]);
  const modalities = await Promise.all(
    Object.entries(MODALITIES).map(async ([key, operationType]) => {
      const top = await prisma.listing.findFirst({ where: { AND: [withPhoto, { operationType }] }, orderBy: relevance, select: { images: { orderBy: { order: 'asc' }, take: 1, select: { url: true } } } });
      return { modality: key as Modality, operationType, count: counts.find((c) => c.operationType === operationType)?._count._all ?? 0, image: top?.images[0]?.url ?? null };
    })
  );
  const topCities = places.cities.slice(0, 12);
  const cityImages = await Promise.all(
    topCities.map(async (c) => {
      const top = await prisma.listing.findFirst({ where: { AND: [withPhoto, { cidade: { equals: c.query, mode: 'insensitive' } }] }, orderBy: relevance, select: { images: { orderBy: { order: 'asc' }, take: 1, select: { url: true } } } });
      return { ...c, image: top?.images[0]?.url ?? null };
    })
  );
  const suggestions: string[] = [];
  const seen = new Set<string>();
  for (const text of [...places.cities.map((c) => c.query), ...places.neighborhoods.map((n) => n.label)]) {
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    suggestions.push(text);
    if (suggestions.length >= 20) break;
  }
  return { featured: featured.map((row) => catalogCard(row)), modalities, cities: cityImages, suggestions, total: counts.reduce((s, c) => s + c._count._all, 0) };
}
