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
  const draft1 = { ...base, appearance: { ...base.appearance, title: 'Santa Rosa em Ipatinga', accentColor: '#0F766E', coverUrl: cover }, featuredListingIds: [a1.id, a2.id, aDraft.id], teamMemberIds: [mBroker.id], areas: ['Centro', 'Bom Retiro'] };
  r = await save(ownerA, draft1, `  Santa ${tag}  `, 0);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.state, 'DRAFT_NEVER_PUBLISHED');
  assert.equal(r.body.slug, slugA, 'normalizado');
  assert.equal(r.body.draft.appearance.accentColor, '#0f766e');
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

  console.log('showcase.db: ok');
} finally {
  const orgs = [orgA.id, orgB.id, orgEmpty.id];
  await prisma.listing.deleteMany({ where: { organizationId: { in: orgs } } });
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `.${tag}@test.local` } } });
  await app.close();
  await prisma.$disconnect();
}
