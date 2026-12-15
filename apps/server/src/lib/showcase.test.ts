import test from 'node:test';
import assert from 'node:assert/strict';
import { ownsStoredCover, uploadBaseUrl } from './storage.js';
import {
  accentTextColor,
  contrastRatio,
  defaultShowcaseConfig,
  normalizeSlug,
  readShowcaseConfig,
  showcaseConfigSchema,
  slugIssue,
  whatsappDigits,
} from './showcase.js';

const ORG = '11111111-2222-3333-4444-555555555555';

test('endereço curto: normaliza acentos, espaços e símbolos sem depender do nome mudar', () => {
  assert.equal(normalizeSlug('Santa Rosa Imóveis!'), 'santa-rosa-imoveis');
  assert.equal(normalizeSlug('  --Ação  & Cia--  '), 'acao-cia');
  assert.equal(normalizeSlug('a'.repeat(60)).length, 40);
  assert.equal(normalizeSlug('abc-' + 'd'.repeat(36) + '-zzz'), 'abc-' + 'd'.repeat(36));
});

test('endereço curto: tamanho, formato, só números e nomes reservados', () => {
  assert.equal(slugIssue('santa-rosa'), null);
  assert.match(slugIssue('ab') ?? '', /pelo menos 3/);
  assert.match(slugIssue('12345') ?? '', /letra/);
  assert.match(slugIssue('admin') ?? '', /reservado/);
  assert.match(slugIssue('imoveis') ?? '', /reservado/);
  assert.match(slugIssue('zhivago-oficial') ?? '', /reservado/);
  assert.match(slugIssue('santa--rosa') ?? '', /letras/);
});

test('configuração padrão é válida e mantém a equipe ativa', () => {
  const config = defaultShowcaseConfig({ coverUrl: 'https://cdn.test/capa.webp', activeMemberIds: ['m1', 'm2'] });
  assert.deepEqual(readShowcaseConfig(config), config);
  assert.deepEqual(config.teamMemberIds, ['m1', 'm2']);
  assert.equal(config.sections[0]?.type, 'hero');
});

test('conteúdo não aceita marcação, destinos arbitrários nem blocos fora do lugar', () => {
  const base = defaultShowcaseConfig();
  const withTitle = (title: string) => showcaseConfigSchema.safeParse({ ...base, appearance: { ...base.appearance, title } });
  assert.equal(withTitle('<script>alert(1)</script>').success, false);
  assert.equal(withTitle('Imóveis em Ipatinga').success, true);
  assert.equal(showcaseConfigSchema.safeParse({ ...base, appearance: { ...base.appearance, coverUrl: 'javascript:alert(1)' } }).success, false);
  assert.equal(showcaseConfigSchema.safeParse({ ...base, appearance: { ...base.appearance, accentColor: 'red; background:url(x)' } }).success, false);
  assert.equal(showcaseConfigSchema.safeParse({ ...base, appearance: { ...base.appearance, primaryAction: 'https://evil.test' } }).success, false);
  assert.equal(showcaseConfigSchema.safeParse({ ...base, extra: 1 }).success, false, 'campo desconhecido');
  const moved = [...base.sections.slice(1), base.sections[0]!];
  assert.equal(showcaseConfigSchema.safeParse({ ...base, sections: moved }).success, false, 'apresentação no topo');
  const dup = [...base.sections.slice(0, 5), { type: 'about', visible: true }];
  assert.equal(showcaseConfigSchema.safeParse({ ...base, sections: dup }).success, false, 'bloco repetido');
  assert.equal(showcaseConfigSchema.safeParse({ ...base, featuredListingIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }).success, false, 'até 6 destaques');
  assert.equal(showcaseConfigSchema.safeParse({ ...base, schemaVersion: 2 }).success, false, 'versão desconhecida');
  const spaced = showcaseConfigSchema.parse({ ...base, appearance: { ...base.appearance, subtitle: '  Venda   e aluguel ' }, areas: ['Centro', 'Centro', 'Bela Vista'] });
  assert.equal(spaced.appearance.subtitle, 'Venda e aluguel');
  assert.deepEqual(spaced.areas, ['Centro', 'Bela Vista']);
});

test('uma referência de capa precisa pertencer ao diretório de uploads da empresa', async () => {
  const file = `showcase-cover-${ORG}-1.webp`;
  assert.equal(await ownsStoredCover(`https://outra-origem.invalid/${file}`, ORG), false);
  assert.equal(await ownsStoredCover(`${uploadBaseUrl}/outro/${file}`, ORG), false);
  assert.equal(await ownsStoredCover(`${uploadBaseUrl}/${file}?x=1`, ORG), false);
  assert.equal(await ownsStoredCover(`${uploadBaseUrl}/${file}`, 'outra-empresa'), false);
});

test('WhatsApp e contraste da cor de destaque', () => {
  assert.equal(whatsappDigits('(31) 98888-7777'), '5531988887777');
  assert.equal(whatsappDigits('+55 31 98888-7777'), '5531988887777');
  assert.equal(whatsappDigits('9999'), null);
  assert.equal(whatsappDigits(null), null);
  for (const color of ['#ff385c', '#e61e4d', '#ffd400', '#0f172a', '#22c55e', '#777777']) {
    assert.ok(contrastRatio(color, accentTextColor(color)) >= 4.5, color);
  }
  assert.equal(accentTextColor('#ffd400'), '#000000');
  assert.equal(accentTextColor('#0f172a'), '#ffffff');
});
