// Cadastro de imobiliária contra o banco LOCAL: documento inválido não cria nada (por nenhuma das
// três portas) e o primeiro acesso, com consultas simultâneas, cria UMA imobiliária e todas as
// respostas já reconhecem o vínculo. Cria dados com um tag único e apaga tudo no fim.
// Rodar: npx tsx tests/agency-signup.db.ts
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { prisma } from '../src/lib/prisma.js';
import { authRoutes } from '../src/routes/auth.routes.js';
import { organizationsRoutes } from '../src/routes/organizations.routes.js';

const app = Fastify();
await app.register(jwt, { secret: process.env.JWT_SECRET ?? 'x' });
await app.register(authRoutes);
await app.register(organizationsRoutes);

const tag = `as${Date.now()}`;
const email = (name: string) => `${name}.${tag}@test.local`;
const post = async (url: string, payload: Record<string, unknown>, token?: string) => {
  const r = await app.inject({ method: 'POST', url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: r.statusCode, body: r.json() };
};
const me = async (token: string) => {
  const r = await app.inject({ method: 'GET', url: '/organizations/me', headers: { authorization: `Bearer ${token}` } });
  return { status: r.statusCode, body: r.json() };
};
const agency = (name: string, document?: string) => ({ name: 'Teste Cadastro', email: email(name), password: 'Teste@12345', accountType: 'AGENCY', companyName: `Imob ${tag}`, ...(document === undefined ? {} : { document }) });

try {
  // ── Documento inválido: erro útil e nenhum registro ─────────────────────────────────────────
  for (const document of ['00000000000000', '00.000.000/0000-00', '11222333000182', '11111111111', '123', '']) {
    const r = await post('/auth/register', agency('invalido', document));
    assert.equal(r.status, 400, `cadastro com "${document}"`);
    assert.match(r.body.error[0].message, /CNPJ/);
  }
  assert.equal((await post('/auth/register', agency('invalido'))).status, 400, 'cadastro sem documento');
  assert.equal(await prisma.user.count({ where: { email: email('invalido') } }), 0);

  const pending = await prisma.user.create({ data: { name: 'Google', email: email('google'), onboardingCompleted: false } });
  const pendingToken = app.jwt.sign({ id: pending.id, email: pending.email, role: pending.role, tokenVersion: pending.tokenVersion });
  assert.equal((await post('/auth/onboarding', { accountType: 'AGENCY', companyName: 'X', document: '00000000000000' }, pendingToken)).status, 400);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: pending.id } })).onboardingCompleted, false, 'onboarding recusado não conclui a conta');

  const bare = await prisma.user.create({ data: { name: 'Sem empresa', email: email('avulsa'), accountType: 'AGENCY' } });
  const bareToken = app.jwt.sign({ id: bare.id, email: bare.email, role: bare.role, tokenVersion: bare.tokenVersion });
  assert.equal((await post('/organizations', { name: `Imob ${tag}`, document: '00000000000000' }, bareToken)).status, 400);
  assert.equal(await prisma.organization.count({ where: { name: `Imob ${tag}` } }), 0);
  assert.equal((await me(bareToken)).status, 404, 'conta sem documento não ganha imobiliária sozinha');

  // ── Pessoa física não precisa de documento ──────────────────────────────────────────────────
  const person = await post('/auth/register', { name: 'Pessoa', email: email('pessoa'), password: 'Teste@12345' });
  assert.equal(person.status, 201);
  assert.equal((await me(person.body.token)).status, 404);

  // ── Primeiro acesso simultâneo (layout + página do site) ────────────────────────────────────
  for (const [i, document] of ['11.222.333/0001-81', '529.982.247-25', '12.ABC.345/01DE-35'].entries()) {
    const r = await post('/auth/register', agency(`valida${i}`, document));
    assert.equal(r.status, 201, document);
    assert.equal(r.body.user.document, document.replace(/[./-]/g, ''), 'guardado sem pontuação');
    const answers = await Promise.all(Array.from({ length: 8 }, () => me(r.body.token)));
    assert.deepEqual(answers.map((a) => a.status), Array(8).fill(200));
    assert.equal(new Set(answers.map((a) => a.body.organization.id)).size, 1, 'todas veem a mesma imobiliária');
    assert.ok(answers.every((a) => a.body.role === 'OWNER' && a.body.organization.members.length === 1 && a.body.organization.hasSeason === false));
    assert.equal(await prisma.organizationMember.count({ where: { userId: r.body.user.id } }), 1);
  }
  assert.equal(await prisma.organization.count({ where: { name: `Imob ${tag}` } }), 3, 'nenhuma imobiliária sobrando da corrida');
  console.log('agency-signup.db: ok');
} finally {
  await prisma.organization.deleteMany({ where: { name: `Imob ${tag}` } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `.${tag}@test.local` } } });
  await app.close();
  await prisma.$disconnect();
}
