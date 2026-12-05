// Teste de integração contra o banco LOCAL (DATABASE_URL do .env) da primeira entrega da
// avaliação de produto (docs/avaliacao-produto-arquitetura-zhivago.md, P0.2–P0.6). Cria dados,
// exercita as rotas reais e apaga tudo no fim.
// Rodar: npx tsx tests/p0-first-delivery.db.ts
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';
import { prisma } from '../src/lib/prisma.js';
import { chatRoutes } from '../src/routes/chat.routes.js';
import { offersRoutes } from '../src/routes/offers.routes.js';
import { bookingsRoutes } from '../src/routes/bookings.routes.js';
import { listingsRoutes } from '../src/routes/listings.routes.js';
import { adminRoutes } from '../src/routes/admin.routes.js';
import { processOutboxBatch } from '../src/lib/outbox.js';

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
await app.register(multipart);
for (const routes of [chatRoutes, offersRoutes, bookingsRoutes, listingsRoutes, adminRoutes]) await app.register(routes);

const tag = `p0${Date.now()}`;
const userIds: string[] = [];
const listingIds: string[] = [];
let orgId: string | null = null;

async function mkUser(name: string, role = 'USER') {
  const u = await prisma.user.create({ data: { name, email: `${tag}-${name}@x.com`, passwordHash: 'x', role, status: 'ACTIVE' } as any });
  userIds.push(u.id);
  return { ...u, h: { authorization: 'Bearer ' + app.jwt.sign({ id: u.id, role, tokenVersion: u.tokenVersion }) } };
}
async function mkListing(data: Record<string, unknown>) {
  const l = await prisma.listing.create({ data: { name: `${tag} imóvel`, price: 500000, location: 'X', type: 'casa', status: 'APPROVED', ...data } as any });
  listingIds.push(l.id);
  return l;
}
const call = async (method: string, url: string, h: Record<string, string>, payload?: unknown) => {
  const r = await app.inject({ method: method as any, url, headers: h, ...(payload !== undefined ? { payload: payload as any } : {}) });
  let body: any = null; try { body = r.json(); } catch { /* vazio */ }
  return { status: r.statusCode, body };
};

try {
  const owner = await mkUser('dono');
  const ana = await mkUser('ana');
  const bia = await mkUser('bia');
  const admin = await mkUser('admin', 'ADMIN');

  // ─── P0.2: aceite ≠ fechamento ───────────────────────────────────────────
  const sale = await mkListing({ category: 'venda', operationType: 'SALE', ownerId: owner.id, acceptsNegotiation: true });
  const open = async (u: typeof ana) => (await call('POST', '/conversations', u.h, { listingId: sale.id })).body.id as string;
  const convAna = await open(ana);
  const convBia = await open(bia);
  assert.equal(await open(ana), convAna, 'identidade estável: mesma conversa por cliente e anúncio');

  const key = `${tag}-round-1`;
  let r = await call('POST', `/conversations/${convAna}/negotiations/rounds`, ana.h, { value: 450000, clientRequestId: key });
  assert.equal(r.status, 201);
  r = await call('POST', `/conversations/${convAna}/negotiations/rounds`, ana.h, { value: 450000, clientRequestId: key });
  assert.equal(r.status, 200, 'reenvio da mesma proposta devolve a mesma rodada');
  assert.equal(await prisma.offer.count({ where: { listingId: sale.id, buyerId: ana.id } }), 1);
  await call('POST', `/conversations/${convBia}/negotiations/rounds`, bia.h, { value: 460000 });

  const offerAna = await prisma.offer.findFirstOrThrow({ where: { listingId: sale.id, buyerId: ana.id, status: 'PENDING' } });
  const offerBia = await prisma.offer.findFirstOrThrow({ where: { listingId: sale.id, buyerId: bia.id, status: 'PENDING' } });
  r = await call('PATCH', `/offers/${offerAna.id}/accept`, owner.h);
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'AGREED');
  assert.ok(r.body.agreedAt, 'data do acordo registrada');
  assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: sale.id } })).status, 'APPROVED', 'aceite não tira o imóvel da oferta');
  assert.equal((await prisma.offer.findUniqueOrThrow({ where: { id: offerBia.id } })).status, 'PENDING', 'aceite não cancela concorrentes');
  r = await call('PATCH', `/offers/${offerBia.id}/accept`, owner.h);
  assert.equal(r.status, 409, 'um acordo vigente por imóvel');
  r = await call('POST', `/conversations/${convAna}/negotiations/rounds`, ana.h, { value: 1 });
  assert.equal(r.status, 409, 'com acordo vigente, a conversa não abre outra negociação');

  const negAna = offerAna.negotiationId!;
  r = await call('POST', `/negotiations/${negAna}/close`, ana.h, {});
  assert.equal(r.status, 403, 'só o lado do anúncio registra fechamento');
  r = await call('POST', `/negotiations/${negAna}/undo`, ana.h, { reason: 'x' });
  assert.equal(r.status, 400, 'desfazer exige motivo');
  r = await call('POST', `/negotiations/${negAna}/undo`, ana.h, { reason: 'Financiamento negado pelo banco' });
  assert.equal(r.status, 200);
  assert.equal(r.body.events.at(-1).type, 'UNDONE');
  r = await call('PATCH', `/offers/${offerBia.id}/accept`, owner.h);
  assert.equal(r.status, 200, 'acordo desfeito libera aceitar outro interessado');
  const negBia = offerBia.negotiationId!;
  r = await call('POST', `/negotiations/${negBia}/close`, owner.h, { note: 'Escritura assinada' });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'DEAL_CLOSED');
  assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: sale.id } })).status, 'SOLD', 'só o fechamento tira da oferta');
  r = await call('POST', `/conversations/${convAna}/negotiations/rounds`, ana.h, { value: 470000 });
  assert.notEqual(r.status, 201, 'imóvel fechado não recebe proposta');
  r = await call('POST', `/negotiations/${negBia}/undo`, bia.h, { reason: 'Vistoria reprovou o imóvel' });
  assert.equal(r.status, 200);
  assert.equal((await prisma.listing.findUniqueOrThrow({ where: { id: sale.id } })).status, 'APPROVED', 'fechamento desfeito devolve à oferta');

  // ─── P0.5: fila persistida — push fora do ar não desfaz a reserva ─────────
  const daily = await mkListing({ category: 'aluguel', billingCycle: 'noite', operationType: 'DAILY_RENT', price: 200, cleaningFee: 100,
    minimumNights: 1, customMaxGuests: 3, ownerId: owner.id });
  const start = new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10);
  const end = new Date(Date.now() + 23 * 864e5).toISOString().slice(0, 10);
  const bk = await call('POST', `/listings/${daily.id}/bookings`, { ...ana.h, 'idempotency-key': `${tag}-bk-1` },
    { startDate: `${start}T00:00:00.000Z`, endDate: `${end}T00:00:00.000Z`, guests: 2 });
  assert.equal(bk.status, 201);
  assert.equal(bk.body.booking.total, 700);
  const dup = await call('POST', `/listings/${daily.id}/bookings`, { ...ana.h, 'idempotency-key': `${tag}-bk-1` },
    { startDate: `${start}T00:00:00.000Z`, endDate: `${end}T00:00:00.000Z`, guests: 2 });
  assert.equal(dup.body.booking.id, bk.body.booking.id, 'repetir o envio devolve o mesmo pedido');
  const card = await prisma.message.findFirst({ where: { conversationId: bk.body.conversationId, type: 'BOOKING_REQUEST', metadata: { contains: bk.body.booking.id } } });
  assert.ok(card, 'card gravado junto com a reserva');
  // Socket não inicializado neste processo = "push fora do ar". Drena a fila (falhas voltam com espera).
  for (let i = 0; i < 50 && (await processOutboxBatch()) > 0; i++) { /* lote seguinte */ }
  const emit = await prisma.outboxEvent.findFirstOrThrow({ where: { type: 'EMIT_MESSAGE', payload: { equals: { messageId: card!.id } } } });
  assert.equal(emit.status, 'PENDING', 'publicação fica na fila para retentativa');
  assert.ok(emit.lastError && emit.attempts >= 1);
  assert.ok(await prisma.notification.count({ where: { userId: owner.id, title: 'Nova Solicitação de Reserva' } }) >= 1, 'notificação gravada');

  // ─── P0.4: política única de cancelamento (admin = mesmas regras) ─────────
  await call('POST', `/conversations/${bk.body.conversationId}/negotiations/rounds`, ana.h, { value: 650 });
  r = await call('PATCH', `/admin/bookings/${bk.body.booking.id}/force-cancel`, admin.h, { reason: 'Anúncio com fraude' });
  assert.equal(r.status, 200);
  const cancelled = await prisma.booking.findUniqueOrThrow({ where: { id: bk.body.booking.id } });
  assert.deepEqual([cancelled.status, cancelled.cancelledById, cancelled.cancelReason], ['CANCELLED', admin.id, 'Anúncio com fraude']);
  assert.equal(await prisma.negotiation.count({ where: { bookingId: cancelled.id, status: 'OPEN' } }), 0, 'cancelar encerra a negociação vinculada');
  const finished = await prisma.booking.create({ data: { listingId: daily.id, userId: bia.id, status: 'CONFIRMED',
    startDate: new Date(Date.now() - 10 * 864e5), endDate: new Date(Date.now() - 7 * 864e5), price: 700, total: 700 } });
  r = await call('PATCH', `/admin/bookings/${finished.id}/force-cancel`, admin.h, { reason: 'Teste de estadia finalizada' });
  assert.equal(r.status, 400, 'estadia finalizada é protegida também no cancelamento administrativo');

  // ─── P0.6: perímetro da moderação ─────────────────────────────────────────
  r = await call('GET', `/conversations/${convAna}/messages`, admin.h);
  assert.equal(r.status, 403, 'admin não lê conversa sem denúncia');
  r = await call('PATCH', `/conversations/${convAna}/close`, admin.h, {});
  assert.equal(r.status, 403, 'admin não encerra conversa fora da moderação');
  await call('PATCH', `/conversations/${convAna}/report`, ana.h, { reason: 'FRAUD' });
  r = await call('GET', `/conversations/${convAna}/messages`, admin.h);
  assert.equal(r.status, 200, 'conversa denunciada é caso de moderação');
  await call('GET', `/conversations/${convAna}/messages`, admin.h);
  assert.equal(await prisma.adminActionLog.count({ where: { adminId: admin.id, action: 'CONVERSATION_VIEW', targetId: convAna } }), 1, 'abertura registrada (sem duplicar em 30 min)');

  const org = await prisma.organization.create({ data: { name: `${tag} imob`, document: tag } as any });
  orgId = org.id;
  const ex = await mkUser('excorretor');
  await prisma.user.update({ where: { id: ex.id }, data: { accountType: 'AGENCY' } });
  await prisma.organizationMember.create({ data: { organizationId: org.id, userId: ex.id, role: 'BROKER', status: 'INACTIVE' } as any });
  const boundary = '----p0boundary';
  const fields: Record<string, string> = { status: 'DRAFT', type: 'casa', category: 'venda', bedrooms: '1', bathrooms: '1', parking: '0', name: `${tag} do ex` };
  const form = Object.entries(fields).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('') + `--${boundary}--\r\n`;
  const created = await app.inject({ method: 'POST', url: '/listings', headers: { ...ex.h, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: form });
  assert.equal(created.statusCode, 201, `ex-membro publica (antes: 403) — ${created.body}`);
  const exListing = await prisma.listing.findUniqueOrThrow({ where: { id: created.json().id } });
  listingIds.push(exListing.id);
  assert.deepEqual([exListing.ownerId, exListing.organizationId], [ex.id, null], 'em nome próprio, não da imobiliária antiga');

  // ─── P0.5 (continuidade): lead gravado junto com a reserva ────────────────
  const broker = await mkUser('corretor');
  await prisma.user.update({ where: { id: broker.id }, data: { accountType: 'AGENCY' } });
  await prisma.organizationMember.create({ data: { organizationId: org.id, userId: broker.id, role: 'BROKER', status: 'ACTIVE' } as any });
  const orgDaily = await mkListing({ category: 'aluguel', billingCycle: 'noite', operationType: 'DAILY_RENT', price: 300, cleaningFee: 0,
    minimumNights: 1, customMaxGuests: 4, organizationId: org.id, agentId: broker.id });
  r = await call('POST', `/listings/${orgDaily.id}/bookings`, bia.h, { startDate: `${start}T00:00:00.000Z`, endDate: `${end}T00:00:00.000Z`, guests: 2 });
  assert.equal(r.status, 201, `reserva em imóvel de imobiliária — ${JSON.stringify(r.body)}`);
  const leadBia = await prisma.lead.findUniqueOrThrow({ where: { userId_listingId: { userId: bia.id, listingId: orgDaily.id } } });
  assert.equal(r.body.booking.leadId, leadBia.id, 'reserva nasce ligada ao lead');
  const convOrg = await prisma.conversation.findUniqueOrThrow({ where: { id: r.body.conversationId }, include: { participants: { select: { id: true } } } });
  assert.ok(convOrg.participants.some((p) => p.id === broker.id), 'responsável do lead entra na conversa da reserva');
  const orgBookingId = r.body.booking.id as string;

  await prisma.booking.update({ where: { id: orgBookingId }, data: { status: 'CONFIRMED', confirmedAt: new Date() } });
  r = await call('POST', `/listings/${orgDaily.id}/bookings`, ana.h, { startDate: `${start}T00:00:00.000Z`, endDate: `${end}T00:00:00.000Z` });
  assert.equal(r.status, 409, 'período ocupado');
  assert.equal(await prisma.lead.count({ where: { userId: ana.id, listingId: orgDaily.id } }), 0, 'reserva recusada não deixa lead para trás');
  await prisma.booking.update({ where: { id: orgBookingId }, data: { status: 'PENDING', confirmedAt: null } });

  // Desconto pontual = novo total, sempre abaixo do total do pedido (900).
  r = await call('PATCH', `/bookings/${orgBookingId}/discount`, broker.h, { discountedPrice: 500000 });
  assert.equal(r.status, 400, 'desconto acima do total é recusado');
  r = await call('PATCH', `/bookings/${orgBookingId}/discount`, broker.h, { discountedPrice: 900 });
  assert.equal(r.status, 400, 'desconto igual ao total é recusado');
  r = await call('PATCH', `/bookings/${orgBookingId}/discount`, broker.h, { discountedPrice: 800 });
  assert.deepEqual([r.status, r.body.discountedPrice], [200, 800]);

  // ─── P0.3: remover = arquivar ─────────────────────────────────────────────
  r = await call('DELETE', `/listings/${exListing.id}`, ex.h);
  assert.equal(r.body.deleted, true, 'rascunho sem vínculos é excluído');
  listingIds.splice(listingIds.indexOf(exListing.id), 1);
  r = await call('DELETE', `/listings/${daily.id}`, owner.h, { reason: 'Não alugo mais por temporada' });
  assert.deepEqual([r.status, r.body.archived, r.body.deleted], [200, true, false]);
  const archived = await prisma.listing.findUniqueOrThrow({ where: { id: daily.id } });
  assert.deepEqual([archived.status, archived.archivedById, archived.archiveReason], ['REMOVED', owner.id, 'Não alugo mais por temporada']);
  assert.ok(await prisma.booking.count({ where: { listingId: daily.id } }) >= 2, 'reservas preservadas');
  r = await call('GET', `/conversations/${bk.body.conversationId}/messages`, ana.h);
  assert.equal(r.status, 200, 'hóspede ainda consulta a conversa');
  r = await call('POST', '/conversations', bia.h, { listingId: daily.id });
  assert.equal(r.status, 400, 'arquivado não recebe contato novo');
  r = await call('POST', `/listings/${daily.id}/bookings`, bia.h, { startDate: `${start}T00:00:00.000Z`, endDate: `${end}T00:00:00.000Z` });
  assert.equal(r.status, 409, 'arquivado não recebe reserva');
  r = await call('DELETE', `/admin/listings/${sale.id}`, admin.h, {});
  assert.equal(r.status, 400, 'moderação exige motivo');
  r = await call('DELETE', `/admin/listings/${sale.id}`, admin.h, { reason: 'Anúncio duplicado' });
  assert.deepEqual([r.status, r.body.deleted], [200, false]);

  console.log('PASS: P0.2 acordo × fechamento (idempotência, um acordo vigente, desfazer com motivo), P0.3 arquivar, P0.4 cancelamento único, P0.5 fila persistida, reenvio e lead na transação da reserva, desconto abaixo do total, P0.6 perímetro da moderação e publicação por vínculo ativo.');
} finally {
  await prisma.outboxEvent.deleteMany({ where: { createdAt: { gte: new Date(Date.now() - 10 * 60 * 1000) }, OR: userIds.map((id) => ({ payload: { string_contains: id } })) } }).catch(() => {});
  await prisma.adminActionLog.deleteMany({ where: { adminId: { in: userIds } } });
  await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of listingIds) {
    await prisma.booking.deleteMany({ where: { listingId: id } });
    await prisma.conversation.deleteMany({ where: { propertyId: id } });
    await prisma.leadAssignment.deleteMany({ where: { lead: { listingId: id } } });
    await prisma.lead.deleteMany({ where: { listingId: id } });
  }
  await prisma.listing.deleteMany({ where: { id: { in: listingIds } } });
  if (orgId) {
    await prisma.organizationMember.deleteMany({ where: { organizationId: orgId } });
    await prisma.organization.delete({ where: { id: orgId } });
  }
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
  await app.close();
}
