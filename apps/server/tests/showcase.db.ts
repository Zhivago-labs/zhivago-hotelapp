// Vitrine personalizável, contra o banco LOCAL: permissões, rascunho invisível ao público, publicação
// atômica com proteção de versão, endereço curto único (inclusive em corrida), vínculos só da própria
// empresa, imóvel retirado do ar some de destaques/catálogo/recomendações, vitrine vazia, contadores
// agregados e nenhum lead criado por ver a página. Cria dados com um tag único e apaga tudo no fim.
// Rodar: npx tsx tests/showcase.db.ts
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { prisma } from '../src/lib/prisma.js';
import { showcaseRoutes } from '../src/routes/showcase.routes.js';
import { listingsRoutes } from '../src/routes/listings.routes.js';

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
await app.register(showcaseRoutes);
await app.register(listingsRoutes);

const tag = `vit${Date.now()}`;
const mk = (n: string) => prisma.user.create({ data: { name: `${n} ${tag}`, email: `${n}.${tag}@test.local` } });
const [ownerA, adminA, brokerA, ownerB, ownerEmpty, loner] = await Promise.all(['ownera', 'admina', 'brokera', 'ownerb', 'ownerempty', 'loner'].map(mk));
const orgA = await prisma.organization.create({ data: { name: `Santa ${tag}`, document: `${tag}a`, whatsapp: '(31) 98888-7777', email: `contato.${tag}@test.local`, description: 'Imobiliária de teste.', legalName: 'RAZAO INTERNA LTDA', address: 'Rua Interna, 1' } });
const orgB = await prisma.organization.create({ data: { name: `Outra ${tag}`, document: `${tag}b` } });
const orgEmpty = await prisma.organization.create({ data: { name: `Vazia ${tag}`, document: `${tag}c` } });
const mem = (u: { id: string }, role: string, organizationId: string) => prisma.organizationMember.create({ data: { userId: u.id, role, organizationId } });
await mem(ownerA, 'OWNER', orgA.id);
await mem(adminA, 'ADMIN', orgA.id);
const mBroker = await mem(brokerA, 'BROKER', orgA.id);
const mOwnerB = await mem(ownerB, 'OWNER', orgB.id);
await mem(ownerEmpty, 'OWNER', orgEmpty.id);
const mkListing = (name: string, organizationId: string, status = 'APPROVED') =>
  prisma.listing.create({ data: { name: `${name} ${tag}`, price: 350000, type: 'casa', category: 'venda', location: 'X', bairro: 'Centro', cidade: 'Ipatinga', uf: 'MG', organizationId, status, operationType: 'SALE' } as never });
const a1 = await mkListing('Casa A1', orgA.id);
const a2 = await mkListing('Casa A2', orgA.id);
const a3 = await mkListing('Casa A3', orgA.id);
const aDraft = await mkListing('Rascunho A', orgA.id, 'DRAFT');
const b1 = await mkListing('Casa B1', orgB.id);

const tok = (u: { id: string }) => app.jwt.sign({ id: u.id, role: 'USER', tokenVersion: 0 });
const call = async (u: { id: string } | null, method: string, url: string, payload?: object) => {
  const r = await app.inject({ method: method as never, url, payload, headers: u ? { authorization: `Bearer ${tok(u)}` } : {} });
  let body: any = null; try { body = r.json(); } catch { /* vazio */ }
  return { status: r.statusCode, body, raw: r.body };
};
const leadsOf = () => prisma.lead.count({ where: { organizationId: orgA.id } });
const slugA = `santa-${tag}`;

try {
  const leadsBefore = await leadsOf();

  // ── Empresa antiga, link por id de integrante: página padrão, sem cadastro novo ─────────────
  const legacy = await call(null, 'GET', `/public/showcases/by-user/${brokerA.id}`);
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.isDefault, true);
  assert.equal(legacy.body.appearance.title, orgA.name);
  assert.equal(legacy.body.inventory.total, 3);
  assert.deepEqual(legacy.body.sections, ['hero', 'catalog', 'about', 'team', 'contact']);
  assert.equal(legacy.body.team.length, 3, 'padrão mantém a equipe ativa');
  assert.equal(legacy.body.contact.whatsapp, '5531988887777');
  for (const leak of ['RAZAO INTERNA', 'Rua Interna', 'warnings', 'featuredUnavailableIds', '@test.local"', 'document']) {
    if (leak === '@test.local"') assert.ok(!legacy.raw.includes(`${brokerA.email}`), 'e-mail de integrante');
    else assert.ok(!legacy.raw.includes(leak), `não expõe ${leak}`);
  }
  assert.equal((await call(null, 'GET', `/public/showcases/by-user/${loner.id}`)).status, 404, 'sem imobiliária: perfil individual');

  // ── Permissões ───────────────────────────────────────────────────────────────────────────
  assert.equal((await call(null, 'GET', '/organizations/showcase')).status, 401);
  assert.equal((await call(loner, 'GET', '/organizations/showcase')).status, 404);
  assert.equal((await call(brokerA, 'GET', '/organizations/showcase')).status, 403, 'corretor não edita');
  assert.equal((await call(brokerA, 'POST', '/organizations/showcase/publish', { baseVersion: 1 })).status, 403, 'corretor não publica nem por chamada direta');
  assert.equal((await call(brokerA, 'GET', '/organizations/showcase/stats')).status, 403);

  const editor = await call(ownerA, 'GET', '/organizations/showcase');
  assert.equal(editor.status, 200);
  assert.equal(editor.body.state, 'NEVER_SAVED');
  assert.equal(editor.body.draftVersion, 0);
  assert.equal(editor.body.options.listings.length, 0, 'o editor carrega metadados apenas dos destaques salvos');
  const base = editor.body.draft;

  // ── Nome do responsável no topo ──────────────────────────────────────────────────────────
  assert.equal(legacy.body.organization.responsible.name, ownerA.name, 'padrão mostra o responsável');
  assert.equal(base.appearance.showResponsible, true);
  {
    const put = (config: object, baseVersion: number) => call(ownerEmpty, 'PUT', '/organizations/showcase/draft', { config, slug: null, baseVersion });
    const pub = (baseVersion: number) => call(ownerEmpty, 'POST', '/organizations/showcase/publish', { baseVersion });
    const page = () => call(null, 'GET', `/public/showcases/by-user/${ownerEmpty.id}`);
    const start = (await call(ownerEmpty, 'GET', '/organizations/showcase')).body.draft;
    const { showResponsible: _omitted, ...oldAppearance } = start.appearance;
    const old = await put({ ...start, appearance: oldAppearance, teamMemberIds: [] }, 0);
    assert.equal(old.status, 200, 'configuração sem a opção continua aceita');
    assert.equal(old.body.draft.appearance.showResponsible, true);
    const hidden = await put({ ...start, appearance: { ...start.appearance, showResponsible: false }, teamMemberIds: [] }, 1);
    assert.equal(hidden.status, 200, JSON.stringify(hidden.body));
    assert.equal(hidden.body.preview.organization.responsible, null);
    assert.equal(hidden.body.organization.responsible.name, ownerEmpty.name, 'painel ainda sabe o nome');
    assert.equal((await page()).body.organization.responsible.name, ownerEmpty.name, 'rascunho não muda a página');
    assert.equal((await pub(2)).status, 200);
    const after = await page();
    assert.equal(after.body.organization.responsible, null);
    assert.ok(!after.raw.includes(ownerEmpty.name), 'nome oculto não vai nem na resposta');
    await prisma.organizationShowcase.delete({ where: { organizationId: orgEmpty.id } });
  }

  // ── Vínculos só da própria empresa ───────────────────────────────────────────────────────
  const save = (u: { id: string }, config: object, slug: string | null, baseVersion: number) => call(u, 'PUT', '/organizations/showcase/draft', { config, slug, baseVersion });
  let r = await save(ownerA, { ...base, featuredListingIds: [b1.id] }, null, 0);
  assert.equal(r.status, 400, 'imóvel de outra empresa'); assert.equal(r.body.field, 'featuredListingIds');
  r = await save(ownerA, { ...base, teamMemberIds: [mOwnerB.id] }, null, 0);
  assert.equal(r.status, 400, 'membro de outra empresa'); assert.equal(r.body.field, 'teamMemberIds');
  r = await save(ownerA, { ...base, appearance: { ...base.appearance, coverUrl: `https://x.test/uploads/showcase-cover-${orgB.id}-1.webp` } }, null, 0);
  assert.equal(r.status, 400, 'arquivo de outra empresa'); assert.equal(r.body.field, 'appearance.coverUrl');
  r = await save(ownerA, { ...base, appearance: { ...base.appearance, coverMobileUrl: `https://x.test/uploads/showcase-cover-${orgA.id}-1.webp` } }, null, 0);
  assert.equal(r.status, 400); assert.equal(r.body.field, 'appearance.coverMobileUrl');
  r = await save(ownerA, { ...base, appearance: { ...base.appearance, title: '<b>oi</b>' } }, null, 0);
  assert.equal(r.status, 400, 'sem marcação');
  r = await save(ownerA, base, 'admin', 0);
  assert.equal(r.status, 400); assert.equal(r.body.field, 'slug');

  // ── Salvar rascunho: persiste para o editor, invisível ao público ─────────────────────────
  const cover = `https://x.test/uploads/showcase-cover-${orgA.id}-1765000000000.webp`;
  await prisma.organization.update({ where: { id: orgA.id }, data: { coverUrl: cover } }); // capa legada já cadastrada
  const draft1 = { ...base, appearance: { ...base.appearance, title: 'Santa Rosa em Ipatinga', coverUrl: cover }, theme: { ...base.theme, primary: '#0F766E' }, featuredListingIds: [a1.id, a2.id, aDraft.id], teamMemberIds: [mBroker.id], areas: ['Centro', 'Bom Retiro'] };
  r = await save(ownerA, draft1, `  Santa ${tag}  `, 0);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.state, 'DRAFT_NEVER_PUBLISHED');
  assert.equal(r.body.slug, slugA, 'normalizado');
  assert.equal(r.body.draft.theme.primary, '#0f766e');
  assert.equal(r.body.draftVersion, 1);
  assert.deepEqual(r.body.preview.featured.map((l: any) => l.id), [a1.id, a2.id], 'prévia sem o rascunho de anúncio');
  assert.ok(r.body.preview.warnings.some((w: any) => w.code === 'FEATURED_UNAVAILABLE'));
  const reopened = await call(adminA, 'GET', '/organizations/showcase');
  assert.equal(reopened.body.draft.appearance.title, 'Santa Rosa em Ipatinga', 'reabrir mostra o rascunho');
  assert.equal((await call(null, 'GET', `/public/showcases/${slugA}`)).status, 404, 'endereço só vale publicado');
  assert.equal((await call(null, 'GET', `/public/showcases/by-user/${ownerA.id}`)).body.appearance.title, orgA.name, 'público segue no padrão');

  // ── Segundo editor com versão antiga não sobrescreve ─────────────────────────────────────
  r = await save(adminA, { ...draft1, appearance: { ...draft1.appearance, title: 'Versão antiga' } }, slugA, 0);
  assert.equal(r.status, 409); assert.equal(r.body.code, 'VERSION_CONFLICT'); assert.equal(r.body.currentVersion, 1);
  assert.equal((await call(ownerA, 'GET', '/organizations/showcase')).body.draft.appearance.title, 'Santa Rosa em Ipatinga');
  // Dois salvamentos simultâneos na mesma versão: só um passa.
  const race = await Promise.all([save(ownerA, draft1, slugA, 1), save(adminA, draft1, slugA, 1)]);
  assert.deepEqual(race.map((x) => x.status).sort(), [200, 409]);

  // ── Publicar e ler como visitante ────────────────────────────────────────────────────────
  assert.equal((await call(ownerA, 'POST', '/organizations/showcase/publish', { baseVersion: 1 })).status, 409, 'publicar versão velha');
  r = await call(ownerA, 'POST', '/organizations/showcase/publish', { baseVersion: 2 });
  assert.equal(r.status, 200); assert.equal(r.body.state, 'PUBLISHED'); assert.equal(r.body.slugLocked, true);
  const pub = await call(null, 'GET', `/public/showcases/${slugA}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.body.isDefault, false);
  assert.equal(pub.body.appearance.title, 'Santa Rosa em Ipatinga');
  assert.equal(pub.body.canonicalPath, `/i/${slugA}`);
  assert.deepEqual(pub.body.featured.map((l: any) => l.id), [a1.id, a2.id]);
  assert.deepEqual(pub.body.team.map((m: any) => m.name), [brokerA.name], 'só quem foi selecionado');
  assert.equal(pub.body.team[0].role, 'Corretor(a)');
  assert.deepEqual(pub.body.areas, ['Centro', 'Bom Retiro']);
  for (const leak of ['warnings', 'featuredUnavailableIds', 'RAZAO INTERNA', 'Rua Interna', brokerA.email, aDraft.id]) assert.ok(!pub.raw.includes(leak), `não expõe ${leak}`);
  assert.deepEqual((await call(null, 'GET', `/public/showcases/by-user/${adminA.id}`)).body.appearance, pub.body.appearance, 'link antigo mostra a mesma página');
  assert.equal((await call(null, 'GET', `/public/showcases/${slugA.toUpperCase()}`)).status, 404, 'endereço canônico em minúsculas');

  // Rascunho depois de publicar não vaza.
  r = await save(ownerA, { ...draft1, appearance: { ...draft1.appearance, title: 'Ainda em edição' } }, slugA, 3);
  assert.equal(r.status, 200); assert.equal(r.body.state, 'DRAFT_SAVED');
  assert.equal((await call(null, 'GET', `/public/showcases/${slugA}`)).body.appearance.title, 'Santa Rosa em Ipatinga');
  // Endereço fica fixo depois de publicar.
  r = await save(ownerA, draft1, `outro-${tag}`, 4);
  assert.equal(r.status, 400); assert.equal(r.body.field, 'slug');
  // Descartar: rascunho volta ao publicado.
  r = await call(ownerA, 'POST', '/organizations/showcase/discard', { baseVersion: 4 });
  assert.equal(r.status, 200); assert.equal(r.body.state, 'PUBLISHED'); assert.equal(r.body.draft.appearance.title, 'Santa Rosa em Ipatinga');

  // ── Duas empresas com o mesmo endereço ───────────────────────────────────────────────────
  const baseB = (await call(ownerB, 'GET', '/organizations/showcase')).body.draft;
  r = await save(ownerB, { ...baseB, appearance: { ...baseB.appearance, title: 'Título da B' } }, slugA, 0);
  assert.equal(r.status, 409); assert.equal(r.body.code, 'SLUG_TAKEN'); assert.equal(r.body.field, 'slug');
  r = await save(ownerB, { ...baseB, appearance: { ...baseB.appearance, title: 'Título da B' } }, `outra-${tag}`, 0);
  assert.equal(r.status, 200, 'corrige o endereço e salva o mesmo rascunho');
  assert.equal(r.body.draft.appearance.title, 'Título da B');
  // Corrida pelo mesmo endereço livre: só uma leva.
  const baseE = (await call(ownerEmpty, 'GET', '/organizations/showcase')).body.draft;
  const fresh = `disputa-${tag}`;
  const slugRace = await Promise.all([save(ownerB, baseB, fresh, 1), save(ownerEmpty, baseE, fresh, 0)]);
  assert.deepEqual(slugRace.map((x) => x.status).sort(), [200, 409]);
  assert.equal(await prisma.organizationShowcase.count({ where: { slug: fresh } }), 1);

  let versionB = (await call(ownerB, 'GET', '/organizations/showcase')).body.draftVersion;
  r = await save(ownerB, baseB, null, versionB);
  assert.equal(r.status, 200);
  r = await call(ownerB, 'POST', '/organizations/showcase/publish', { baseVersion: r.body.draftVersion });
  assert.equal(r.status, 200);
  const laterSlug = `nova-${tag}`;
  r = await save(ownerB, baseB, laterSlug, r.body.draftVersion);
  assert.equal(r.status, 200); assert.equal(r.body.slugLocked, false);
  assert.equal((await call(null, 'GET', `/public/showcases/${laterSlug}`)).status, 404);
  assert.equal((await call(null, 'GET', `/public/showcases/by-user/${ownerB.id}`)).body.slug, null);
  r = await call(ownerB, 'POST', '/organizations/showcase/discard', { baseVersion: r.body.draftVersion });
  assert.equal(r.body.slug, null);
  r = await save(ownerB, { ...baseB, areas: ['Centro'] }, laterSlug, r.body.draftVersion);
  versionB = r.body.draftVersion;
  const competing = await Promise.all(['publish', 'discard'].map(action => call(ownerB, 'POST', `/organizations/showcase/${action}`, { baseVersion: versionB })));
  assert.deepEqual(competing.map(res => res.status).sort(), [200, 409]);
  const latest = (await call(ownerB, 'GET', '/organizations/showcase')).body;
  const visitor = (await call(null, 'GET', `/public/showcases/by-user/${ownerB.id}`)).body;
  assert.deepEqual(latest.draft.areas, visitor.areas);
  assert.equal(latest.state, 'PUBLISHED');
  if (!latest.slugLocked) {
    r = await save(ownerB, baseB, laterSlug, latest.draftVersion);
    assert.equal((await call(ownerB, 'POST', '/organizations/showcase/publish', { baseVersion: r.body.draftVersion })).status, 200);
  }
  assert.equal((await call(null, 'GET', `/public/showcases/${laterSlug}`)).status, 200);

  // ── Catálogo e recomendações restritos à empresa ─────────────────────────────────────────
  let search = await call(null, 'GET', `/catalog/search?imobiliaria=${orgA.id}&porPagina=48`);
  assert.deepEqual(search.body.listings.map((l: any) => l.id).sort(), [a1.id, a2.id, a3.id].sort());
  const similarScoped = await call(null, 'GET', `/listings/${a2.id}/similar?escopo=imobiliaria`);
  assert.ok(similarScoped.body.length > 0 && similarScoped.body.every((l: any) => l.organization?.id === orgA.id), 'só da mesma imobiliária');
  assert.ok((await call(null, 'GET', `/listings/${a2.id}/similar`)).status === 200, 'marketplace geral continua');

  // ── Imóvel retirado do ar depois da publicação ───────────────────────────────────────────
  await prisma.listing.update({ where: { id: a1.id }, data: { status: 'SOLD' } });
  const after = await call(null, 'GET', `/public/showcases/${slugA}`);
  assert.deepEqual(after.body.featured.map((l: any) => l.id), [a2.id], 'sai dos destaques');
  assert.equal(after.body.inventory.total, 2);
  search = await call(null, 'GET', `/catalog/search?imobiliaria=${orgA.id}`);
  assert.ok(!search.body.listings.some((l: any) => l.id === a1.id), 'sai do catálogo');
  assert.ok(!(await call(null, 'GET', `/listings/${a2.id}/similar?escopo=imobiliaria`)).body.some((l: any) => l.id === a1.id), 'sai das recomendações');
  assert.ok((await call(ownerA, 'GET', '/organizations/showcase')).body.preview.warnings.some((w: any) => w.code === 'FEATURED_UNAVAILABLE'), 'editor é avisado');
  // Integrante que sai da equipe some na hora.
  await prisma.organizationMember.update({ where: { id: mBroker.id }, data: { status: 'INACTIVE', leftAt: new Date() } });
  const noTeam = await call(null, 'GET', `/public/showcases/${slugA}`);
  assert.equal(noTeam.body.team.length, 0);
  assert.ok(!noTeam.body.sections.includes('team'), 'bloco e âncora somem');
  const afterDeparture = (await call(ownerA, 'GET', '/organizations/showcase')).body;
  r = await save(ownerA, { ...afterDeparture.draft, areas: ['Centro'] }, slugA, afterDeparture.draftVersion);
  assert.equal(r.status, 200, 'saída de integrante não bloqueia a edição');
  assert.deepEqual(r.body.draft.teamMemberIds, []);
  await prisma.organizationMember.update({ where: { id: mBroker.id }, data: { status: 'ACTIVE', leftAt: null } });

  // ── Vitrine vazia ────────────────────────────────────────────────────────────────────────
  const empty = await call(null, 'GET', `/public/showcases/by-user/${ownerEmpty.id}`);
  assert.equal(empty.body.inventory.total, 0);
  assert.ok(!empty.body.sections.includes('catalog') && !empty.body.sections.includes('featured') && !empty.body.sections.includes('contact') && !empty.body.sections.includes('about'));
  assert.equal(empty.body.appearance.primaryAction, null, 'sem imóveis e sem contato: sem botão');
  await prisma.organization.update({ where: { id: orgEmpty.id }, data: { whatsapp: '31 3333-4444' } });
  const emptyContact = await call(null, 'GET', `/public/showcases/by-user/${ownerEmpty.id}`);
  assert.equal(emptyContact.body.appearance.primaryAction, 'whatsapp', 'sem imóveis, com contato: chamada para atendimento');
  assert.ok(emptyContact.body.sections.includes('contact'));

  // ── Contadores agregados e nenhum lead ───────────────────────────────────────────────────
  for (const ev of ['visualizacao', 'visualizacao', 'whatsapp']) assert.equal((await call(null, 'POST', `/public/showcases/${orgA.id}/events/${ev}`)).status, 204);
  assert.equal((await call(null, 'POST', `/public/showcases/${orgA.id}/events/hack`)).status, 204);
  assert.equal((await call(null, 'POST', '/public/showcases/00000000-0000-0000-0000-000000000000/events/visualizacao')).status, 204);
  assert.equal(await prisma.showcaseDailyStat.count({ where: { organizationId: '00000000-0000-0000-0000-000000000000' } }), 0);
  const stats = await call(ownerA, 'GET', '/organizations/showcase/stats?dias=7');
  assert.equal(stats.status, 200);
  assert.equal(stats.body.showcase.views, 2);
  assert.equal(stats.body.showcase.whatsappClicks, 1);
  assert.equal(stats.body.showcase.series.length, 7);
  assert.equal(typeof stats.body.company.chatLeads, 'number');
  assert.equal((await call(ownerB, 'GET', '/organizations/showcase/stats')).body.showcase.views, null, 'sem medição: sem dados');
  assert.equal(await leadsOf(), leadsBefore, 'ver a vitrine e clicar no WhatsApp não cria lead');

  // ── Versão 1 gravada antes dos templates: mesma página, e o painel antigo ainda consegue salvar ──
  const v1 = {
    schemaVersion: 1,
    appearance: { title: 'Página antiga', subtitle: null, accentColor: '#0f766e', ctaLabel: null, primaryAction: 'listings', coverUrl: null, coverMobileUrl: null, coverFocusX: 50, coverFocusY: 50, coverText: true },
    sections: ['hero', 'team', 'catalog', 'about', 'featured', 'contact'].map((type) => ({ type, visible: true })),
    featuredListingIds: [], teamMemberIds: [mOwnerB.id], areas: ['Centro'],
  };
  await prisma.organizationShowcase.deleteMany({ where: { organizationId: orgB.id } });
  await prisma.organizationShowcase.create({ data: { organizationId: orgB.id, draft: v1, published: v1, draftVersion: 3, publishedVersion: 3 } });
  const pageB = () => call(null, 'GET', `/public/showcases/by-user/${ownerB.id}`);
  const old = (await pageB()).body;
  assert.equal(old.isDefault, false, 'versão 1 continua sendo a página publicada');
  assert.deepEqual([old.appearance.title, old.appearance.accentColor, old.theme.template, old.theme.primary], ['Página antiga', '#0f766e', 'classico', '#0f766e']);
  assert.deepEqual(old.sections, ['hero', 'team', 'catalog', 'about']);
  const editorB = (await call(ownerB, 'GET', '/organizations/showcase')).body;
  assert.equal(editorB.state, 'PUBLISHED');
  assert.deepEqual(editorB.templates.map((t: any) => t.key), ['classico', 'alto-padrao', 'minimalista', 'lancamentos']);
  r = await save(ownerB, v1, null, 3);
  assert.equal(r.status, 200, 'formato antigo aceito'); assert.equal(r.body.draft.schemaVersion, 2);

  // ── Tema: rascunho pode ficar ilegível, publicação não ──────────────────────────────────────────
  const draftB = r.body.draft;
  r = await save(ownerB, { ...draftB, theme: { ...draftB.theme, template: 'alto-padrao', text: '#222222' } }, null, 4);
  assert.equal(r.status, 200); assert.ok(r.body.preview.warnings.some((w: any) => w.code === 'LOW_CONTRAST'));
  r = await call(ownerB, 'POST', '/organizations/showcase/publish', { baseVersion: 5 });
  assert.equal(r.status, 400); assert.equal(r.body.field, 'theme.text');
  assert.equal((await pageB()).body.theme.template, 'classico', 'página não muda');

  // ── Vídeo da capa: só código do YouTube ──────────────────────────────────────────────
  const withVideo = (coverYoutubeId: string) => ({ ...draftB, appearance: { ...draftB.appearance, coverKind: 'video', coverYoutubeId } });
  r = await save(ownerB, withVideo('https://evil.test/v.mp4'), null, 5);
  assert.equal(r.status, 400); assert.equal(r.body.field, 'appearance.coverYoutubeId');
  r = await save(ownerB, withVideo('dQw4w9WgXcQ'), null, 5);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.preview.appearance.coverYoutubeId, 'dQw4w9WgXcQ');

  // ── Blocos ─────────────────────────────────────────────────────────────────────────
  await prisma.organizationShowcase.deleteMany({ where: { organizationId: orgB.id } });
  await prisma.showcaseVersion.deleteMany({ where: { organizationId: orgB.id } });
  await prisma.listing.update({ where: { id: b1.id }, data: { bairro: 'São José ' } });
  const b2 = await mkListing('Casa B2', orgB.id);
  const start = (await call(ownerB, 'GET', '/organizations/showcase')).body;
  assert.ok(start.options.districts.includes('São José') && start.options.districts.includes('Centro'));
  const manual = { title: '', source: 'manual', modality: null, propertyType: null, city: null, district: null, listingIds: [b2.id], layout: 'grid' };
  const block = (idValue: string, type: string, data: object, visible = true) => ({ id: idValue, type, visible, data });
  const full = { ...start.draft, sections: [...start.draft.sections,
    block('b1', 'banner', { title: 'Feirão', text: 'Linha 1\nLinha 2', imageUrl: null, ctaLabel: 'Quero', ctaTarget: 'form', ctaUrl: null }),
    block('b2', 'collection', { ...manual, title: 'No São José', source: 'filter', district: 'sao jose', listingIds: [] }),
    block('b3', 'collection', manual),
    block('b4', 'faq', { title: '', items: [{ question: 'Aceita permuta?', answer: 'Sim.' }, { question: '', answer: 'sem pergunta' }] }),
    block('b5', 'testimonials', { title: '', showReviews: true, items: [{ author: 'Cliente', text: 'Muito bom' }] }),
    block('b6', 'map', { title: '', address: 'Av. Brasil, 100, Ipatinga' }),
    block('b7', 'social', { title: '', links: { instagram: 'https://www.instagram.com/outra', facebook: null, youtube: null, tiktok: null, linkedin: null } }),
    block('b8', 'gallery', { title: '', items: [{ kind: 'youtube', youtubeId: 'dQw4w9WgXcQ', caption: '' }] }),
    block('b9', 'differentials', { title: '', text: '', items: [] }),
    block('b10', 'form', { title: '', text: '' }),
  ] };
  const preview = async (config: object, u = ownerB) => call(u, 'POST', '/organizations/showcase/preview', { config });
  let pv = await preview(full);
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  const blockOf = (body: any, idValue: string) => body.blocks.find((x: any) => x.id === idValue);
  assert.equal(blockOf(pv.body, 'b1').text, 'Linha 1\nLinha 2'); assert.equal(blockOf(pv.body, 'b1').cta.target, 'form');
  assert.deepEqual(blockOf(pv.body, 'b2').listings.map((l: any) => l.id), [b1.id], 'bairro sem acento e com espaço');
  assert.deepEqual(blockOf(pv.body, 'b3').listings.map((l: any) => l.id), [b2.id]);
  assert.equal(blockOf(pv.body, 'b4').items.length, 1, 'pergunta vazia não vai à página');
  assert.equal(blockOf(pv.body, 'b9'), undefined, 'bloco vazio some'); assert.ok(pv.body.warnings.some((w: any) => w.message.includes('Diferenciais')));
  assert.equal(await prisma.organizationShowcase.count({ where: { organizationId: orgB.id } }), 0, 'prévia não grava');
  assert.equal((await preview(full, brokerA)).status, 403);
  // Isolamento: nem a prévia nem o salvamento usam imóvel de outra empresa.
  const stolen = { ...full, sections: [...start.draft.sections, block('x', 'collection', { ...manual, listingIds: [a2.id] })] };
  pv = await preview(stolen); assert.equal(blockOf(pv.body, 'x'), undefined);
  r = await save(ownerB, stolen, null, 0); assert.equal(r.status, 400);
  const only = (type: string, data: object) => ({ ...start.draft, sections: [...start.draft.sections, block('x', type, data)] });
  for (const [type, data] of [
    ['banner', { title: '', text: '', imageUrl: null, ctaLabel: '', ctaTarget: 'url', ctaUrl: 'javascript:alert(1)' }],
    ['banner', { title: '', text: '', imageUrl: null, ctaLabel: '', ctaTarget: 'url', ctaUrl: 'https://10.0.0.1/x' }],
    ['banner', { title: '', text: '', imageUrl: 'https://x.test/a.webp', ctaLabel: '', ctaTarget: 'none', ctaUrl: null }],
    ['social', { title: '', links: { instagram: 'https://instagram.com.golpe.test/x', facebook: null, youtube: null, tiktok: null, linkedin: null } }],
    ['faq', { title: '', items: [{ question: '<script>', answer: 'x' }] }],
    ['html', { html: '<b>x</b>' }],
  ] as const) assert.equal((await save(ownerB, only(type, data), null, 0)).status, 400, `${type} inválido`);
  assert.equal((await save(ownerB, { ...full, sections: [...full.sections, block('b11', 'form', { title: '', text: '' })] }, null, 0)).status, 400, 'um formulário');

  // ── Formulário → contato externo, só com a página publicada ─────────────────────────────────────
  const lead = { name: 'Visitante Teste', phone: '(31) 97777-6666', modality: 'venda', propertyType: 'casa', region: 'Centro', bedrooms: 3, maxPrice: 500000, consent: true, campaign: 'feirao-de-natal' };
  const sendLead = (payload: object, org = orgB.id) => call(null, 'POST', `/public/showcases/${org}/leads`, payload);
  assert.equal((await sendLead(lead)).status, 404, 'sem publicação não há formulário');
  r = await save(ownerB, full, null, 0); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await sendLead(lead)).status, 404, 'rascunho não abre o formulário');
  r = await call(ownerB, 'POST', '/organizations/showcase/publish', { baseVersion: 1 }); assert.equal(r.status, 200);
  assert.equal(r.body.versions.length, 1);
  assert.equal((await call(brokerA, 'POST', '/organizations/showcase/campaigns', { name: 'X1' })).status, 403);
  const campaign = await call(ownerB, 'POST', '/organizations/showcase/campaigns', { name: 'Feirão de Natal' });
  assert.equal(campaign.status, 201); assert.equal(campaign.body.code, 'feirao-de-natal');
  assert.equal((await call(ownerB, 'POST', '/organizations/showcase/campaigns', { name: 'feirao de natal' })).status, 409);
  const contacts = () => prisma.externalContact.findMany({ where: { organizationId: orgB.id } });
  assert.equal((await sendLead({ ...lead, consent: false })).status, 400);
  assert.equal((await sendLead({ ...lead, phone: '123' })).status, 400);
  assert.equal((await sendLead({ ...lead, website: 'http://robo' })).status, 201); assert.equal((await contacts()).length, 0, 'robô não entra');
  assert.equal((await sendLead(lead)).status, 201); assert.equal((await sendLead(lead)).status, 201);
  const [saved, ...others] = await contacts();
  assert.equal(others.length, 0, 'reenvio não duplica');
  assert.deepEqual([saved!.channel, saved!.responsibleId, saved!.campaign, saved!.status], ['FORM', null, 'feirao-de-natal', 'OPEN']);
  assert.ok(saved!.consentAt && saved!.consentText?.includes(orgB.name)); assert.match(saved!.interest ?? '', /Comprar · casa · 3\+ quartos · Centro · até R\$ 500\.000/);
  assert.equal((await sendLead(lead, orgA.id)).status, 404, 'empresa sem formulário');
  await call(null, 'POST', `/public/showcases/${orgB.id}/events/visualizacao?campanha=feirao-de-natal`);
  await call(null, 'POST', `/public/showcases/${orgA.id}/events/visualizacao?campanha=feirao-de-natal`);
  let ed = (await call(ownerB, 'GET', '/organizations/showcase')).body;
  assert.deepEqual(ed.campaigns.map((c: any) => [c.views, c.forms]), [[1, 1]]);
  assert.equal((await call(ownerB, 'GET', '/organizations/showcase/stats')).body.showcase.forms, 1);
  const publicB = await pageB(); assert.ok(blockOf(publicB.body, 'b10')); assert.ok(!publicB.raw.includes('campaigns') && !publicB.raw.includes('versions'));

  // ── Histórico e restauração ─────────────────────────────────────────────────────────
  r = await save(ownerB, { ...ed.draft, appearance: { ...ed.draft.appearance, title: 'Segunda' }, sections: start.draft.sections }, null, ed.draftVersion);
  r = await call(ownerB, 'POST', '/organizations/showcase/publish', { baseVersion: r.body.draftVersion });
  assert.equal(r.body.versions.length, 2);
  const first = r.body.versions[1];
  await prisma.listing.delete({ where: { id: b2.id } });
  assert.equal((await call(ownerA, 'POST', '/organizations/showcase/restore', { baseVersion: 1, versionId: first.id })).status, 404, 'versão de outra empresa');
  r = await call(ownerB, 'POST', '/organizations/showcase/restore', { baseVersion: r.body.draftVersion, versionId: first.id });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.state, 'DRAFT_SAVED');
  assert.equal(r.body.draft.sections.length, full.sections.length);
  assert.deepEqual(r.body.draft.sections.find((x: any) => x.id === 'b3').data.listingIds, [], 'imóvel excluído sai da restauração');
  assert.equal((await pageB()).body.appearance.title, 'Segunda', 'restaurar não publica');
  assert.equal((await call(ownerB, 'POST', '/organizations/showcase/publish', { baseVersion: r.body.draftVersion })).status, 200);

  console.log('showcase.db: ok');
} finally {
  const orgs = [orgA.id, orgB.id, orgEmpty.id];
  await prisma.listing.deleteMany({ where: { organizationId: { in: orgs } } });
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `.${tag}@test.local` } } });
  await app.close();
  await prisma.$disconnect();
}
