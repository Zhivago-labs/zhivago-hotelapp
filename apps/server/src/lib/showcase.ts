import { z } from 'zod';

/**
 * Vitrine personalizável (Minha vitrine) — regras puras, sem banco.
 *
 * O que segue o ciclo rascunho → publicação (fica em OrganizationShowcase.draft/published):
 *   título, subtítulo, cor de destaque, texto e ação do botão principal, capa (e capa de celular),
 *   ponto focal, texto sobre a capa, nome do responsável no topo, ordem/visibilidade dos blocos, imóveis em destaque, membros
 *   exibidos na equipe e áreas de atuação.
 * O que continua AO VIVO (Configurações › Imobiliária e o próprio sistema), sem esperar publicação:
 *   nome, logo, descrição, cidade, telefone, e-mail, WhatsApp, horário, estoque/disponibilidade dos
 *   imóveis, situação dos membros e permissões. Um canal removido some da página na hora.
 */

export const SHOWCASE_SCHEMA_VERSION = 1;
export const SECTION_TYPES = ['hero', 'featured', 'catalog', 'about', 'team', 'contact'] as const;
export type SectionType = (typeof SECTION_TYPES)[number];
export const PRIMARY_ACTIONS = ['listings', 'whatsapp'] as const;
export type PrimaryAction = (typeof PRIMARY_ACTIONS)[number];
export const MAX_FEATURED = 6;
export const MAX_TEAM = 30;
export const MAX_AREAS = 12;

/** Texto de conteúdo: sem marcação nem caracteres de controle (o site sempre exibe como texto puro). */
const plain = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((value) => !/[<>]/.test(value), 'Use apenas texto, sem marcação.')
    .refine((value) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value), 'Texto com caracteres inválidos.')
    .transform((value) => value.replace(/\s+/g, ' '));
const optionalText = (max: number) => plain(max).nullable().transform((value) => (value ? value : null));
const imageUrl = z.string().trim().max(2048).url().refine((value) => /^https?:\/\//i.test(value)).nullable();
const id = z.string().trim().min(1).max(64).regex(/^[\w-]+$/);
const percent = z.number().int().min(0).max(100);

export const showcaseConfigSchema = z
  .object({
    schemaVersion: z.literal(SHOWCASE_SCHEMA_VERSION),
    appearance: z
      .object({
        title: optionalText(120),
        subtitle: optionalText(200),
        accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).transform((value) => value.toLowerCase()).nullable(),
        ctaLabel: optionalText(40),
        primaryAction: z.enum(PRIMARY_ACTIONS),
        coverUrl: imageUrl,
        coverMobileUrl: imageUrl,
        coverFocusX: percent,
        coverFocusY: percent,
        /** false = a imagem já traz o texto: nada é escrito por cima dela. */
        coverText: z.boolean(),
        /** Nome do responsável no topo da página. Vitrines gravadas antes desta opção seguem mostrando. */
        showResponsible: z.boolean().default(true),
      })
      .strict(),
    sections: z
      .array(z.object({ type: z.enum(SECTION_TYPES), visible: z.boolean() }).strict())
      .length(SECTION_TYPES.length)
      .refine((list) => new Set(list.map((s) => s.type)).size === list.length, 'Cada bloco aparece uma vez.')
      .refine((list) => list[0]?.type === 'hero' && list[0].visible, 'A apresentação fica sempre no topo.'),
    featuredListingIds: z.array(id).max(MAX_FEATURED).refine((list) => new Set(list).size === list.length, 'Imóvel repetido nos destaques.'),
    teamMemberIds: z.array(id).max(MAX_TEAM).refine((list) => new Set(list).size === list.length, 'Membro repetido na equipe.'),
    areas: z
      .array(plain(60).refine((value) => value.length >= 2, 'Área de atuação muito curta.'))
      .max(MAX_AREAS)
      .transform((list) => [...new Set(list)]),
  })
  .strict();

export type ShowcaseConfig = z.infer<typeof showcaseConfigSchema>;

/** Apresentação padrão: o que a página já mostrava, sem exigir cadastro nem publicação. */
export function defaultShowcaseConfig(input: { coverUrl?: string | null; activeMemberIds?: string[] } = {}): ShowcaseConfig {
  return {
    schemaVersion: SHOWCASE_SCHEMA_VERSION,
    appearance: {
      title: null,
      subtitle: null,
      accentColor: null,
      ctaLabel: null,
      primaryAction: 'listings',
      coverUrl: input.coverUrl ?? null,
      coverMobileUrl: null,
      coverFocusX: 50,
      coverFocusY: 50,
      coverText: true,
      showResponsible: true,
    },
    sections: SECTION_TYPES.map((type) => ({ type, visible: true })),
    featuredListingIds: [],
    teamMemberIds: (input.activeMemberIds ?? []).slice(0, MAX_TEAM),
    areas: [],
  };
}

/** Lê uma configuração gravada (JSON do banco). Inválida ou de versão desconhecida → null. */
export function readShowcaseConfig(value: unknown): ShowcaseConfig | null {
  const parsed = showcaseConfigSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

// ─── Endereço curto ───────────────────────────────────────────────────────────────────────────

export const SLUG_MIN = 3;
export const SLUG_MAX = 40;
/** Nomes que não podem virar endereço (rotas do site, marcas e termos que confundem o visitante). */
export const RESERVED_SLUGS = new Set([
  'admin', 'administrador', 'api', 'app', 'ajuda', 'anuncios', 'auth', 'boas-vindas', 'cadastro', 'conta',
  'configuracoes', 'contato', 'dashboard', 'empresa', 'entrar', 'entrar-imobiliaria', 'equipe', 'esqueci-senha',
  'favoritos', 'ficha', 'i', 'imobiliaria', 'imobiliarias', 'imoveis', 'imoveis-comprados', 'imovel', 'inbox',
  'login', 'logout', 'meus-anuncios', 'minhas-reservas', 'novo', 'oficial', 'para-imobiliarias', 'privacidade',
  'redefinir-senha', 'sair', 'suporte', 'termos', 'teste', 'uploads', 'vitrine', 'www', 'zhivago',
]);

/** "Santa Rosa Imóveis!" → "santa-rosa-imoveis". Não garante tamanho nem disponibilidade. */
export function normalizeSlug(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
}

/** Problema do endereço já normalizado, em português, ou null se puder ser usado. */
export function slugIssue(slug: string): string | null {
  if (slug.length < SLUG_MIN) return `Use pelo menos ${SLUG_MIN} letras ou números.`;
  if (slug.length > SLUG_MAX) return `Use no máximo ${SLUG_MAX} caracteres.`;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return 'Use letras, números e hífens.';
  if (/^\d+$/.test(slug)) return 'Inclua ao menos uma letra.';
  if (RESERVED_SLUGS.has(slug) || slug.startsWith('zhivago')) return 'Este endereço é reservado. Escolha outro.';
  return null;
}


// ─── Contato e cor ────────────────────────────────────────────────────────────────────────────

/** WhatsApp em formato internacional (só dígitos), ou null se o número não é válido. */
export function whatsappDigits(value: string | null | undefined): string | null {
  const digits = value?.replace(/\D/g, '') ?? '';
  if (digits.length < 10 || digits.length > 15) return null;
  return digits.length <= 11 ? `55${digits}` : digits;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Cor do texto sobre a cor de destaque: a de maior contraste entre branco e preto (uma delas sempre passa de 4,5:1). */
export function accentTextColor(accent: string): '#ffffff' | '#000000' {
  return contrastRatio(accent, '#ffffff') >= contrastRatio(accent, '#000000') ? '#ffffff' : '#000000';
}

// ─── Métricas ─────────────────────────────────────────────────────────────────────────────────

export const SHOWCASE_EVENTS = { visualizacao: 'VIEW', whatsapp: 'WHATSAPP_CLICK' } as const;
export type ShowcaseEvent = (typeof SHOWCASE_EVENTS)[keyof typeof SHOWCASE_EVENTS];
export const STAT_PERIODS = [7, 30, 90] as const;

export const ROLE_LABELS: Record<string, string> = {
  OWNER: 'Diretoria',
  ADMIN: 'Administração',
  MANAGER: 'Gerente',
  BROKER: 'Corretor(a)',
  ASSISTANT: 'Atendimento',
};
