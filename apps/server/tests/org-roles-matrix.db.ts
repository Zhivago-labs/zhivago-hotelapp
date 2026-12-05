// Matriz de papéis plataforma × imobiliária (avaliação de produto, P0.6 — continuidade), contra o
// banco LOCAL. Para cada papel confere, nas rotas reais: ler a conversa, ver e anotar o lead,
// editar e publicar imóvel, denunciar e encerrar conversa. Cria dados e apaga tudo no fim.
// Rodar: npx tsx tests/org-roles-matrix.db.ts
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';
import { prisma } from '../src/lib/prisma.js';
import { chatRoutes } from '../src/routes/chat.routes.js';
import { listingsRoutes } from '../src/routes/listings.routes.js';
import { leadsRoutes } from '../src/routes/leads.routes.js';
import { adminRoutes } from '../src/routes/admin.routes.js';

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
await app.register(multipart);
for (const routes of [chatRoutes, listingsRoutes, leadsRoutes, adminRoutes]) await app.register(routes);

const tag = `roles${Date.now()}`;
const userIds: string[] = [];
let orgId: string | null = null;

type U = { id: string; h: Record<string, string> };
async function mkUser(name: string, role = 'USER', accountType = 'INDIVIDUAL'): Promise<U> {
  const u = await prisma.user.create({ data: { name, email: `${tag}-${name}@x.com`, passwordHash: 'x', role, status: 'ACTIVE', accountType } as any });
  userIds.push(u.id);
  return { id: u.id, h: { authorization: 'Bearer ' + app.jwt.sign({ id: u.id, role, tokenVersion: u.tokenVersion }) } };
}
const call = async (method: string, url: string, h: Record<string, string>, payload?: unknown) => {
  const r = await app.inject({ method: method as any, url, headers: h, ...(payload !== undefined ? { payload: payload as any } : {}) });
  let body: any = null; try { body = r.json(); } catch { /* vazio */ }
  return { status: r.statusCode, body };
};
const createDraft = async (u: U, name: string) => {
  const boundary = '----rolesboundary';
  const fields: Record<string, string> = { status: 'DRAFT', type: 'casa', category: 'venda', bedrooms: '1', bathrooms: '1', parking: '0', name: `${tag} ${name}` };
  const form = Object.entries(fields).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('') + `--${boundary}--\r\n`;
  const r = await app.inject({ method: 'POST', url: '/listings', headers: { ...u.h, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: form });
  return { status: r.statusCode, body: r.statusCode < 300 ? r.json() : null };
};

const ok = (s: number) => s >= 200 && s < 300;
const mismatches: string[] = [];
function expect(role: string, action: string, allowed: boolean, status: number, deniedCodes = [403, 404]) {
  if (ok(status) !== allowed) mismatches.push(`${role} · ${action}: esperado ${allowed ? 'permitido' : 'negado'}, veio ${status}`);
  else if (!allowed && !deniedCodes.includes(status)) mismatches.push(`${role} · ${action}: negado com ${status} (esperado ${deniedCodes.join('/')})`);
}

try {
  const org = await prisma.organization.create({ data: { name: `${tag} imob`, document: tag } as any });
  orgId = org.id;
  const member = async (name: string, role: string, status = 'ACTIVE') => {
    const u = await mkUser(name, 'USER', 'AGENCY');
    await prisma.organizationMember.create({ data: { organizationId: org.id, userId: u.id, role, status } as any });
    return u;
  };
  const roles = {
    OWNER: await member('dono', 'OWNER'),
    ADMIN: await member('admin-imob', 'ADMIN'),
    MANAGER: await member('gerente', 'MANAGER'),
    BROKER: await member('corretor', 'BROKER'),
    OTHER_BROKER: await member('outro-corretor', 'BROKER'),
    ASSISTANT: await member('assistente', 'ASSISTANT'),
    INACTIVE: await member('ex-corretor', 'BROKER', 'INACTIVE'),
    PLATFORM_ADMIN: await mkUser('moderacao', 'ADMIN'),
    CLIENT: await mkUser('cliente'),
  };
  type Role = keyof typeof roles;
  const all = Object.keys(roles) as Role[];

  const listing = await prisma.listing.create({ data: {
    name: `${tag} imóvel`, price: 400000, location: 'X', type: 'casa', category: 'venda', operationType: 'SALE',
    status: 'APPROVED', organizationId: org.id, agentId: roles.BROKER.id,
    images: { create: [{ url: '/uploads/teste.jpg', order: 0 }] },
  } as any });

  // Cliente abre conversa → lead encaminhado ao corretor do imóvel (que entra na conversa).
  const openConv = async (client: U) => {
    const r = await call('POST', '/conversations', client.h, { listingId: listing.id });
    assert.ok(ok(r.status), `abrir conversa: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.id as string;
  };
  const conv = await openConv(roles.CLIENT);
  const lead = await prisma.lead.findUniqueOrThrow({ where: { userId_listingId: { userId: roles.CLIENT.id, listingId: listing.id } } });
  const assignment = await prisma.leadAssignment.findFirstOrThrow({ where: { leadId: lead.id, unassignedAt: null } });
  const brokerMember = await prisma.organizationMember.findFirstOrThrow({ where: { userId: roles.BROKER.id, status: 'ACTIVE' } });
  assert.equal(assignment.brokerId, brokerMember.id, 'lead vai para o corretor do imóvel');

  // ─── Matriz esperada (regras atuais) ──────────────────────────────────────
  // readConv: participantes (cliente + responsável) e a equipe que responde pelo atendimento
  //   (OWNER/ADMIN/MANAGER, só leitura); moderação da plataforma só com denúncia (abaixo).
  // leadView: OWNER/ADMIN/MANAGER/ASSISTANT qualquer lead; BROKER só o próprio.
  // leadNote: igual, menos ASSISTANT (lê, não altera).
  // editListing: OWNER/ADMIN da organização e o corretor do imóvel.
  // createListing: OWNER/ADMIN/BROKER pela imobiliária; ex-membro e cliente em nome próprio;
  //   MANAGER/ASSISTANT não criam; administração da plataforma não cria.
  // report/close: participantes e quem responde pelo lead (OWNER/ADMIN/MANAGER + responsável);
  //   encerrar é só do lado da imobiliária (cliente não encerra).
  const yes = (...r: Role[]) => (role: Role) => r.includes(role);
  const matrix: Record<string, (role: Role) => boolean> = {
    readConv: yes('OWNER', 'ADMIN', 'MANAGER', 'BROKER', 'CLIENT'),
    leadView: yes('OWNER', 'ADMIN', 'MANAGER', 'ASSISTANT', 'BROKER'),
    leadNote: yes('OWNER', 'ADMIN', 'MANAGER', 'BROKER'),
    editListing: yes('OWNER', 'ADMIN', 'BROKER'),
    createListing: yes('OWNER', 'ADMIN', 'BROKER', 'OTHER_BROKER', 'INACTIVE', 'CLIENT'),
    report: yes('OWNER', 'ADMIN', 'MANAGER', 'BROKER', 'CLIENT'),
    close: yes('OWNER', 'ADMIN', 'MANAGER', 'BROKER'),
  };

  for (const role of all) {
    const u = roles[role];
    expect(role, 'ler conversa', matrix.readConv!(role), (await call('GET', `/conversations/${conv}/messages`, u.h)).status);
    expect(role, 'ver lead', matrix.leadView!(role), (await call('GET', `/leads/${lead.id}`, u.h)).status);
    expect(role, 'anotar no lead', matrix.leadNote!(role), (await call('POST', `/leads/${lead.id}/interactions`, u.h, { type: 'NOTE', content: `nota ${role}` })).status);
    expect(role, 'editar imóvel', matrix.editListing!(role), (await call('PUT', `/listings/${listing.id}`, u.h, { description: `editado por ${role}` })).status);

    const created = await createDraft(u, role);
    expect(role, 'publicar imóvel', matrix.createListing!(role), created.status);
    if (created.body?.id) {
      const l = await prisma.listing.findUniqueOrThrow({ where: { id: created.body.id } });
      const viaOrg = ['OWNER', 'ADMIN', 'BROKER', 'OTHER_BROKER'].includes(role);
      if ((l.organizationId === org.id) !== viaOrg) mismatches.push(`${role} · publicar: ${viaOrg ? 'deveria' : 'não deveria'} sair pela imobiliária`);
      if (!viaOrg && l.ownerId !== u.id) mismatches.push(`${role} · publicar: deveria ser em nome próprio`);
    }
  }

  // Modo de leitura informado ao site: equipe lê sem participar (só leitura) e sabe quem é o cliente.
  for (const [role, mode] of [['OWNER', 'team'], ['MANAGER', 'team'], ['BROKER', 'participant'], ['CLIENT', 'participant']] as const) {
    const d = await call('GET', `/conversations/${conv}`, roles[role].h);
    if (d.body?.viewerMode !== mode) mismatches.push(`${role} · modo de leitura: esperado ${mode}, veio ${d.body?.viewerMode}`);
    if (d.body?.customerId !== roles.CLIENT.id) mismatches.push(`${role} · customerId incorreto`);
  }
  const teamView = await call('GET', `/conversations/${conv}`, roles.MANAGER.h);
  if (teamView.body?.availableCommands?.length || teamView.body?.canBlock) mismatches.push('MANAGER · equipe não deveria ter comandos de chat nem bloquear');
  // Lista de conversas: gestores veem o atendimento da equipe (marcado, com o corretor responsável
  // e sem "não lidas"); o corretor e o cliente o veem como participantes; os demais não o veem.
  const brokerName = (await prisma.user.findUniqueOrThrow({ where: { id: roles.BROKER.id } })).name;
  for (const role of Object.keys(roles) as (keyof typeof roles)[]) {
    const list = await call('GET', '/conversations', roles[role].h);
    const item = (list.body as any[] | undefined)?.find((c) => c.id === conv);
    const shouldSee = ['OWNER', 'ADMIN', 'MANAGER', 'BROKER', 'CLIENT'].includes(role);
    if (!!item !== shouldSee) { mismatches.push(`${role} · lista de conversas: ${shouldSee ? 'deveria' : 'não deveria'} mostrar o atendimento`); continue; }
    if (!item) continue;
    const team = ['OWNER', 'ADMIN', 'MANAGER'].includes(role);
    if ((item.viewerMode === 'team') !== team) mismatches.push(`${role} · lista: marca de equipe incorreta`);
    if (team && (item.responsibleName !== brokerName || item._count?.messages !== 0 || item.inboxScope !== 'organization' || item.lead?.userId !== roles.CLIENT.id))
      mismatches.push(`${role} · lista: item da equipe sem responsável/cliente ou com não lidas`);
  }
  expect('ASSISTANT', 'abrir detalhes da conversa', false, (await call('GET', `/conversations/${conv}`, roles.ASSISTANT.h)).status);
  expect('OTHER_BROKER', 'abrir detalhes da conversa', false, (await call('GET', `/conversations/${conv}`, roles.OTHER_BROKER.h)).status);

  // Denunciar: cada papel numa conversa nova (denúncia muda o estado da conversa).
  let n = 0;
  for (const role of all) {
    const client = role === 'CLIENT' ? roles.CLIENT : await mkUser(`cli-rep-${n++}`);
    const c = role === 'CLIENT' ? conv : await openConv(client);
    // A administração da plataforma não denuncia: já modera (400 proposital).
    expect(role, 'denunciar conversa', matrix.report!(role), (await call('PATCH', `/conversations/${c}/report`, roles[role].h, { reason: 'SPAM' })).status, role === 'PLATFORM_ADMIN' ? [400] : [403, 404]);
  }
  // Encerrar: idem (encerrada não reencerra).
  for (const role of all) {
    const c = await openConv(await mkUser(`cli-close-${n++}`));
    expect(role, 'encerrar conversa', matrix.close!(role), (await call('PATCH', `/conversations/${c}/close`, roles[role].h, {})).status);
  }

  // Moderação da plataforma: só depois de denúncia, e com auditoria.
  const reported = conv; // denunciada pelo cliente acima
  const fresh = await openConv(await mkUser(`cli-free-${n++}`));
  expect('PLATFORM_ADMIN', 'ler conversa sem denúncia', false, (await call('GET', `/conversations/${fresh}/messages`, roles.PLATFORM_ADMIN.h)).status);
  expect('PLATFORM_ADMIN', 'ler conversa denunciada', true, (await call('GET', `/conversations/${reported}/messages`, roles.PLATFORM_ADMIN.h)).status);
  assert.ok(await prisma.adminActionLog.count({ where: { adminId: roles.PLATFORM_ADMIN.id, action: 'CONVERSATION_VIEW', targetId: reported } }) >= 1, 'leitura da moderação auditada');

  if (mismatches.length) {
    console.error('Divergências na matriz de papéis:\n - ' + mismatches.join('\n - '));
    process.exitCode = 1;
  } else {
    console.log(`PASS: matriz de papéis (${all.length} papéis × 7 ações + moderação): ler conversa, ver/anotar lead, editar/publicar imóvel, denunciar, encerrar, leitura auditada da plataforma.`);
  }
} finally {
  const listings = await prisma.listing.findMany({ where: { name: { startsWith: tag } }, select: { id: true } });
  const listingIds = listings.map((l) => l.id);
  await prisma.outboxEvent.deleteMany({ where: { createdAt: { gte: new Date(Date.now() - 10 * 60 * 1000) }, OR: userIds.map((id) => ({ payload: { string_contains: id } })) } }).catch(() => {});
  await prisma.adminActionLog.deleteMany({ where: { adminId: { in: userIds } } });
  await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.leadInteraction.deleteMany({ where: { lead: { listingId: { in: listingIds } } } });
  await prisma.conversation.deleteMany({ where: { propertyId: { in: listingIds } } });
  await prisma.leadAssignment.deleteMany({ where: { lead: { listingId: { in: listingIds } } } });
  await prisma.lead.deleteMany({ where: { listingId: { in: listingIds } } });
  await prisma.listing.deleteMany({ where: { id: { in: listingIds } } });
  if (orgId) {
    await prisma.organizationMember.deleteMany({ where: { organizationId: orgId } });
    await prisma.organization.delete({ where: { id: orgId } });
  }
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
  await app.close();
}
