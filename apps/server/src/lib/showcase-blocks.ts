import { z } from 'zod';

/**
 * Blocos que a imobiliária adiciona à vitrine (“+ Adicionar seção”). Cada tipo tem um esquema fechado:
 * só texto puro, imagens da própria empresa, códigos do YouTube e links https conferidos — nunca HTML,
 * script ou incorporação livre. Os textos podem ficar vazios no rascunho; item vazio não vai à página.
 */

const noMarkup = (value: string) => !/[<>]/.test(value);
const noControl = (value: string) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value);
/** Texto de conteúdo: sem marcação nem caracteres de controle (o site sempre exibe como texto puro). */
export const plain = (max: number) =>
  z.string().trim().max(max)
    .refine(noMarkup, 'Use apenas texto, sem marcação.')
    .refine(noControl, 'Texto com caracteres inválidos.')
    .transform((value) => value.replace(/\s+/g, ' '));
/** Igual, preservando as quebras de linha. */
const paragraph = (max: number) =>
  z.string().trim().max(max)
    .refine(noMarkup, 'Use apenas texto, sem marcação.')
    .refine(noControl, 'Texto com caracteres inválidos.')
    .transform((value) => value.replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').replace(/\n{3,}/g, '\n\n'));
export const optionalText = (max: number) => plain(max).nullable().transform((value) => (value ? value : null));
export const imageUrl = z.string().trim().max(2048).url().refine((value) => /^https?:\/\//i.test(value)).nullable();
export const id = z.string().trim().min(1).max(64).regex(/^[\w-]+$/);
export const youtubeCode = z.string().regex(/^[\w-]{11}$/, 'Link do YouTube inválido.');
export const LISTING_LAYOUTS = ['grid', 'list', 'carousel'] as const;

/** Link externo: só https, sem usuário/senha embutidos nem endereço de rede interna. */
export function safeExternalUrl(value: string, hosts?: readonly string[]): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  const host = url.hostname.toLowerCase().replace(/^(www|m)\./, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !/\.[a-z]{2,}$/.test(host)) return false;
  return !hosts || hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}
const externalUrl = (message: string, hosts?: readonly string[]) =>
  z.string().trim().max(500).refine((value) => safeExternalUrl(value, hosts), message).nullable();

export const SOCIAL_HOSTS = {
  instagram: ['instagram.com'],
  facebook: ['facebook.com', 'fb.com'],
  youtube: ['youtube.com', 'youtu.be'],
  tiktok: ['tiktok.com'],
  linkedin: ['linkedin.com'],
} as const;

const title = plain(80);
export const MAX_COLLECTION = 12;

/** Conteúdo de cada bloco. O tipo é a chave; `data` do bloco segue o esquema correspondente. */
export const BLOCK_DATA = {
  banner: z.object({
    title, text: paragraph(300), imageUrl, ctaLabel: plain(40),
    ctaTarget: z.enum(['none', 'catalog', 'whatsapp', 'contact', 'form', 'url']),
    ctaUrl: externalUrl('Use um link completo, começando com https://.'),
  }).strict(),
  collection: z.object({
    title,
    source: z.enum(['filter', 'manual']),
    modality: z.enum(['venda', 'aluguel', 'temporada']).nullable(),
    propertyType: z.enum(['casa', 'apartamento']).nullable(),
    city: optionalText(80), district: optionalText(80),
    listingIds: z.array(id).max(MAX_COLLECTION).refine((list) => new Set(list).size === list.length, 'Imóvel repetido na coleção.'),
    layout: z.enum(LISTING_LAYOUTS),
  }).strict(),
  gallery: z.object({
    title,
    items: z.array(z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('image'), url: imageUrl.unwrap(), caption: plain(120) }).strict(),
      z.object({ kind: z.literal('youtube'), youtubeId: youtubeCode, caption: plain(120) }).strict(),
    ])).max(12),
  }).strict(),
  differentials: z.object({ title, text: paragraph(1500), items: z.array(z.object({ title: plain(60), text: plain(200) }).strict()).max(8) }).strict(),
  testimonials: z.object({ title, showReviews: z.boolean(), items: z.array(z.object({ author: plain(60), text: paragraph(400) }).strict()).max(8) }).strict(),
  faq: z.object({ title, items: z.array(z.object({ question: plain(160), answer: paragraph(1000) }).strict()).max(12) }).strict(),
  map: z.object({ title, address: optionalText(200) }).strict(),
  social: z.object({
    title,
    links: z.object({
      instagram: externalUrl('Cole o link completo do Instagram.', SOCIAL_HOSTS.instagram),
      facebook: externalUrl('Cole o link completo do Facebook.', SOCIAL_HOSTS.facebook),
      youtube: externalUrl('Cole o link completo do YouTube.', SOCIAL_HOSTS.youtube),
      tiktok: externalUrl('Cole o link completo do TikTok.', SOCIAL_HOSTS.tiktok),
      linkedin: externalUrl('Cole o link completo do LinkedIn.', SOCIAL_HOSTS.linkedin),
    }).strict(),
  }).strict(),
  form: z.object({ title, text: paragraph(300) }).strict(),
} as const;
export type BlockType = keyof typeof BLOCK_DATA;
export const BLOCK_TYPES = Object.keys(BLOCK_DATA) as BlockType[];
export type BlockData<T extends BlockType> = z.infer<(typeof BLOCK_DATA)[T]>;

const blockSchema = <T extends BlockType>(type: T) => z.object({ id, type: z.literal(type), visible: z.boolean(), data: BLOCK_DATA[type] }).strict();
export const contentBlockSchemas = [
  blockSchema('banner'), blockSchema('collection'), blockSchema('gallery'), blockSchema('differentials'),
  blockSchema('testimonials'), blockSchema('faq'), blockSchema('map'), blockSchema('social'), blockSchema('form'),
] as const;

/** Minúsculas e sem acento, para “Centro” e “centro ” serem o mesmo bairro. */
export const foldPlace = (value: string | null | undefined) => (value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();

// ─── Campanhas ───────────────────────────────────────────────────────────────────────────────────
export const MAX_CAMPAIGNS = 30;
export const CAMPAIGN_CODE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
