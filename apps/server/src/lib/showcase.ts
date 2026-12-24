import { z } from 'zod';
import { LISTING_LAYOUTS, contentBlockSchemas, id, imageUrl, optionalText, plain, youtubeCode } from './showcase-blocks.js';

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

/**
 * Versão 2: aparência ganhou `theme` (template, cores, fonte, logo, layouts) e capa em carrossel ou
 * vídeo; cada bloco ganhou `id`. Vitrines gravadas na versão 1 são convertidas na leitura
 * (`upgradeConfig`) e só passam a 2 no banco quando alguém salva. ATENÇÃO ao voltar o servidor: o
 * código anterior não lê a versão 2 e mostraria a página padrão dessas empresas.
 */
export const SHOWCASE_SCHEMA_VERSION = 2;
export const SECTION_TYPES = ['hero', 'featured', 'catalog', 'about', 'team', 'contact'] as const;
export type SectionType = (typeof SECTION_TYPES)[number];
export const PRIMARY_ACTIONS = ['listings', 'whatsapp'] as const;
export type PrimaryAction = (typeof PRIMARY_ACTIONS)[number];
export const MAX_FEATURED = 6;
export const MAX_TEAM = 30;
export const MAX_AREAS = 12;
export const MAX_SECTIONS = 24;
export const MAX_COLLECTIONS = 6;
/** Imagens do carrossel além da capa principal. */
export const MAX_COVER_SLIDES = 4;

// ─── Templates e tema ─────────────────────────────────────────────────────────────────────────

export const FONT_KEYS = ['padrao', 'elegante', 'classica', 'moderna'] as const;
export const COVER_KINDS = ['image', 'carousel', 'video'] as const;
export const TEMPLATE_KEYS = ['classico', 'alto-padrao', 'minimalista', 'lancamentos'] as const;
export type TemplateKey = (typeof TEMPLATE_KEYS)[number];

export type ShowcaseTheme = {
  template: TemplateKey;
  /** null = a cor do template. */
  primary: string | null;
  secondary: string | null;
  background: string | null;
  text: string | null;
  font: (typeof FONT_KEYS)[number];
  logoSize: 'small' | 'medium' | 'large';
  titleAlign: 'left' | 'center';
  coverHeight: 'low' | 'medium' | 'high';
  featuredLayout: (typeof LISTING_LAYOUTS)[number];
  catalogLayout: (typeof LISTING_LAYOUTS)[number];
};
type ThemeColors = { primary: string; secondary: string; background: string; text: string };

/** Fonte única dos templates: o painel recebe esta lista pela API. O Clássico é a página de sempre. */
export const SHOWCASE_TEMPLATES: { key: TemplateKey; name: string; description: string; colors: ThemeColors; layout: Omit<ShowcaseTheme, 'template' | keyof ThemeColors> }[] = [
  {
    key: 'classico', name: 'Clássico', description: 'Claro e direto, no estilo do Zhivago.',
    colors: { primary: '#e61e4d', secondary: '#64748b', background: '#f8fafc', text: '#0f172a' },
    layout: { font: 'padrao', logoSize: 'medium', titleAlign: 'left', coverHeight: 'medium', featuredLayout: 'grid', catalogLayout: 'grid' },
  },
  {
    key: 'alto-padrao', name: 'Alto Padrão', description: 'Fundo escuro, dourado e títulos elegantes.',
    colors: { primary: '#c9a45c', secondary: '#8f7a52', background: '#14120f', text: '#f5efe6' },
    layout: { font: 'elegante', logoSize: 'large', titleAlign: 'center', coverHeight: 'high', featuredLayout: 'list', catalogLayout: 'grid' },
  },
  {
    key: 'minimalista', name: 'Minimalista', description: 'Branco, preto e bastante respiro.',
    colors: { primary: '#111111', secondary: '#9ca3af', background: '#ffffff', text: '#111111' },
    layout: { font: 'moderna', logoSize: 'small', titleAlign: 'left', coverHeight: 'low', featuredLayout: 'grid', catalogLayout: 'list' },
  },
  {
    key: 'lancamentos', name: 'Lançamentos', description: 'Cores vivas e destaques em carrossel.',
    colors: { primary: '#1d4ed8', secondary: '#f59e0b', background: '#ffffff', text: '#101828' },
    layout: { font: 'moderna', logoSize: 'medium', titleAlign: 'center', coverHeight: 'high', featuredLayout: 'carousel', catalogLayout: 'grid' },
  },
];
const templateOf = (key: TemplateKey) => SHOWCASE_TEMPLATES.find((t) => t.key === key)!;

/** Tema de um template, sem cor própria: trocar de template não mexe em textos, imagens nem blocos. */
export function templateTheme(key: TemplateKey): ShowcaseTheme {
  return { template: key, primary: null, secondary: null, background: null, text: null, ...templateOf(key).layout };
}

/** Tema pronto para exibir: cor escolhida ou a do template. */
export function resolveTheme(theme: ShowcaseTheme) {
  const { colors } = templateOf(theme.template);
  return {
    ...theme,
    primary: theme.primary ?? colors.primary,
    secondary: theme.secondary ?? colors.secondary,
    background: theme.background ?? colors.background,
    text: theme.text ?? colors.text,
  };
}

/** Texto ilegível sobre o fundo escolhido impede a publicação (WCAG AA, 4,5:1). */
export function themeIssue(theme: ShowcaseTheme): string | null {
  const { background, text } = resolveTheme(theme);
  return contrastRatio(background, text) < 4.5 ? 'O texto fica difícil de ler sobre esse fundo. Escolha cores com mais contraste para publicar.' : null;
}

const color = z.string().regex(/^#[0-9a-fA-F]{6}$/).transform((value) => value.toLowerCase()).nullable();
const percent = z.number().int().min(0).max(100);

export const showcaseConfigSchema = z
  .object({
    schemaVersion: z.literal(SHOWCASE_SCHEMA_VERSION),
    appearance: z
      .object({
        title: optionalText(120),
        subtitle: optionalText(200),
        ctaLabel: optionalText(40),
        primaryAction: z.enum(PRIMARY_ACTIONS),
        coverKind: z.enum(COVER_KINDS),
        /** Capa principal: também é a primeira do carrossel e a imagem de espera do vídeo. */
        coverUrl: imageUrl,
        coverMobileUrl: imageUrl,
        coverSlides: z.array(imageUrl.unwrap()).max(MAX_COVER_SLIDES),
        /** Só o código do vídeo no YouTube: o site monta o endereço, nunca um link livre. */
        coverYoutubeId: youtubeCode.nullable(),
        coverFocusX: percent,
        coverFocusY: percent,
        /** false = a imagem já traz o texto: nada é escrito por cima dela. */
        coverText: z.boolean(),
        /** Nome do responsável no topo da página. Vitrines gravadas antes desta opção seguem mostrando. */
        showResponsible: z.boolean().default(true),
      })
      .strict(),
    theme: z
      .object({
        template: z.enum(TEMPLATE_KEYS),
        primary: color,
        secondary: color,
        background: color,
        text: color,
        font: z.enum(FONT_KEYS),
        logoSize: z.enum(['small', 'medium', 'large']),
        titleAlign: z.enum(['left', 'center']),
        coverHeight: z.enum(['low', 'medium', 'high']),
        featuredLayout: z.enum(LISTING_LAYOUTS),
        catalogLayout: z.enum(LISTING_LAYOUTS),
      })
      .strict(),
    /** Blocos de sempre (no máximo um de cada, conteúdo automático) e os adicionados pela empresa. */
    sections: z
      .array(z.discriminatedUnion('type', [z.object({ id, type: z.enum(SECTION_TYPES), visible: z.boolean() }).strict(), ...contentBlockSchemas]))
      .min(1)
      .max(MAX_SECTIONS, `Use até ${MAX_SECTIONS} seções.`)
      .refine((list) => new Set(list.map((s) => s.id)).size === list.length, 'Bloco repetido.')
      .refine((list) => SECTION_TYPES.every((type) => list.filter((s) => s.type === type).length <= 1), 'Este bloco só pode aparecer uma vez.')
      .refine((list) => list.filter((s) => s.type === 'form').length <= 1, 'Use um formulário por página.')
      .refine((list) => list.filter((s) => s.type === 'collection').length <= MAX_COLLECTIONS, `Use até ${MAX_COLLECTIONS} coleções.`)
      .refine((list) => list[0]?.type === 'hero' && list[0].visible, 'A apresentação fica sempre no topo.'),
    /** Google e prévia de links. Vazio = título, subtítulo e capa da página. */
    seo: z.object({ title: optionalText(70), description: optionalText(170), imageUrl }).strict(),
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
      ctaLabel: null,
      primaryAction: 'listings',
      coverKind: 'image',
      coverUrl: input.coverUrl ?? null,
      coverMobileUrl: null,
      coverSlides: [],
      coverYoutubeId: null,
      coverFocusX: 50,
      coverFocusY: 50,
      coverText: true,
      showResponsible: true,
    },
    theme: templateTheme('classico'),
    sections: SECTION_TYPES.map((type) => ({ id: type, type, visible: true })),
    seo: { title: null, description: null, imageUrl: null },
    featuredListingIds: [],
    teamMemberIds: (input.activeMemberIds ?? []).slice(0, MAX_TEAM),
    areas: [],
  };
}

/** Todas as imagens da configuração, com o campo de origem (o servidor confere se são da empresa). */
export function configImages(config: ShowcaseConfig): { field: string; url: string }[] {
  const { appearance, seo, sections } = config;
  const list: { field: string; url: string | null }[] = [
    { field: 'appearance.coverUrl', url: appearance.coverUrl },
    { field: 'appearance.coverMobileUrl', url: appearance.coverMobileUrl },
    ...appearance.coverSlides.map((url) => ({ field: 'appearance.coverSlides', url })),
    { field: 'seo.imageUrl', url: seo.imageUrl },
  ];
  sections.forEach((section, index) => {
    if (section.type === 'banner') list.push({ field: `sections.${index}`, url: section.data.imageUrl });
    if (section.type === 'gallery') for (const item of section.data.items) if (item.kind === 'image') list.push({ field: `sections.${index}`, url: item.url });
  });
  return list.filter((item): item is { field: string; url: string } => !!item.url);
}

/** Imóveis escolhidos à mão: destaques e coleções manuais. */
export function configListingIds(config: ShowcaseConfig): { field: string; id: string }[] {
  return [
    ...config.featuredListingIds.map((listingId) => ({ field: 'featuredListingIds', id: listingId })),
    ...config.sections.flatMap((section, index) => (section.type === 'collection' ? section.data.listingIds.map((listingId) => ({ field: `sections.${index}`, id: listingId })) : [])),
  ];
}

/** Versão 1 → 2, com a mesma aparência de antes. Outros valores seguem como vieram (o esquema decide). */
export function upgradeConfig(value: unknown): unknown {
  const old = value as { schemaVersion?: unknown; appearance?: Record<string, unknown>; sections?: unknown } | null;
  if (old?.schemaVersion !== 1 || !old.appearance || !Array.isArray(old.sections)) return value;
  const { accentColor = null, ...appearance } = old.appearance;
  return {
    ...old,
    schemaVersion: 2,
    appearance: { ...appearance, coverKind: 'image', coverSlides: [], coverYoutubeId: null },
    theme: { ...templateTheme('classico'), primary: accentColor },
    seo: { title: null, description: null, imageUrl: null },
    sections: old.sections.map((section: { type?: unknown }) => ({ ...section, id: section?.type })),
  };
}

/** Lê uma configuração gravada (JSON do banco). Inválida ou de versão desconhecida → null. */
export function readShowcaseConfig(value: unknown): ShowcaseConfig | null {
  const parsed = showcaseConfigSchema.safeParse(upgradeConfig(value));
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
