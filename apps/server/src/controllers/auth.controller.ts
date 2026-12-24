import type { FastifyRequest, FastifyReply } from 'fastify';
import bcrypt from 'bcryptjs';
import { randomInt } from 'node:crypto';
import { disconnectUserSockets } from '../socket.js';
import { z } from 'zod';
import sharp from 'sharp';
import { prisma } from '../lib/prisma.js';
import { validationIssues } from '../lib/validation.js';
import { INVALID_DOCUMENT_MESSAGE, isValidTaxDocument, normalizeTaxDocument } from '../lib/tax-document.js';
import { saveUpload } from '../lib/storage.js';
import { isFirebaseEnabled, verifyFirebaseIdToken } from '../lib/firebase.js';

// ─── REGISTER ────────────────────────────────────────────────────────────────

export async function register(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const schema = z
    .object({
      name: z.string().min(2, 'Nome muito curto'),
      email: z.string().email('E-mail inválido'),
      password: z.string().min(6, 'Senha deve ter no mínimo 6 caracteres'),
      phone: z.string().optional(),
      accountType: z.enum(['INDIVIDUAL', 'AGENCY']).default('INDIVIDUAL'),
      document: z.string().optional(),
      creci: z.string().optional(),
      companyName: z.string().optional(),
    })
    .refine((data) => data.accountType !== 'AGENCY' || !!data.document, {
      message: 'Informe o CNPJ (ou CPF) da imobiliária.',
      path: ['document'],
    })
    .refine((data) => data.accountType !== 'AGENCY' || !data.document || isValidTaxDocument(data.document), {
      message: INVALID_DOCUMENT_MESSAGE,
      path: ['document'],
    });

  const parsed = schema.safeParse(request.body);
  if (!parsed.success) {
    return reply.status(400).send({ error: validationIssues(parsed.error) });
  }

  const { name, email, password, phone, accountType, document, creci, companyName } = parsed.data;

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    return reply.status(409).send({ error: 'E-mail já cadastrado.' });
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const isAgency = accountType === 'AGENCY';

  const user = await prisma.user.create({
    data: {
      name,
      email,
      passwordHash,
      phone: phone ?? null,
      accountType,
      document: isAgency && document ? normalizeTaxDocument(document) : null,
      creci: isAgency ? creci ?? null : null,
      companyName: isAgency ? companyName ?? null : null,
      verified: false,
    },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      createdAt: true,
      accountType: true,
      document: true,
      creci: true,
      companyName: true,
      verified: true,
      tokenVersion: true,
    },
  });

  // tokenVersion no payload garante que o middleware authenticate.ts pode
  // invalidar este token se o usuário trocar senha, for banido, etc.
  const token = await reply.jwtSign(
    { id: user.id, email: user.email, role: user.role, tokenVersion: user.tokenVersion },
    { expiresIn: '7d' }
  );

  return reply.status(201).send({ user, token });
}

// ─── LOGIN ───────────────────────────────────────────────────────────────────

export async function login(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const schema = z.object({
    email: z.string().email(),
    password: z.string(),
  });

  const parsed = schema.safeParse(request.body);
  if (!parsed.success) {
    return reply.status(400).send({ error: validationIssues(parsed.error) });
  }

  const { email, password } = parsed.data;

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    return reply.status(401).send({ error: 'E-mail ou senha inválidos.' });
  }

  if (user.status !== 'ACTIVE') {
    return reply.status(403).send({ error: 'Conta suspensa ou banida. Entre em contato com o suporte.' });
  }

  // Conta criada via Google sem senha definida: mesma resposta genérica (não revela o motivo).
  const valid = !!user.passwordHash && (await bcrypt.compare(password, user.passwordHash));
  if (!valid) {
    return reply.status(401).send({ error: 'E-mail ou senha inválidos.' });
  }

  const token = await reply.jwtSign(
    { id: user.id, email: user.email, role: user.role, tokenVersion: user.tokenVersion },
    { expiresIn: '7d' }
  );

  return reply.send({
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      avatar: user.avatar,
      accountType: user.accountType,
      document: user.document,
      creci: user.creci,
      companyName: user.companyName,
      verified: user.verified,
      onboardingCompleted: user.onboardingCompleted,
    },
    token,
  });
}

// ─── LOGIN COM GOOGLE (FIREBASE) ─────────────────────────────────────────────

export async function firebaseLogin(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  if (!isFirebaseEnabled()) {
    return reply.status(503).send({ error: 'Login com Google indisponível no momento.' });
  }

  const schema = z.object({ idToken: z.string().min(1) });
  const parsed = schema.safeParse(request.body);
  if (!parsed.success) {
    return reply.status(400).send({ error: validationIssues(parsed.error) });
  }

  let decoded: Awaited<ReturnType<typeof verifyFirebaseIdToken>>;
  try {
    decoded = await verifyFirebaseIdToken(parsed.data.idToken);
  } catch {
    return reply.status(401).send({ error: 'Não foi possível validar o login com Google. Tente novamente.' });
  }

  // Só vinculamos/criamos contas com e-mail confirmado pelo provedor — senão alguém poderia
  // assumir uma conta existente cadastrando o mesmo e-mail num provedor que não o verifica.
  const email = decoded.email?.trim().toLowerCase();
  if (!email || !decoded.email_verified) {
    return reply.status(400).send({ error: 'Sua conta Google precisa ter um e-mail verificado.' });
  }

  let user =
    (await prisma.user.findUnique({ where: { firebaseUid: decoded.uid } })) ??
    (await prisma.user.findUnique({ where: { email } }));

  if (user && user.status !== 'ACTIVE') {
    return reply.status(403).send({ error: 'Conta suspensa ou banida. Entre em contato com o suporte.' });
  }

  if (!user) {
    // Conta nova: nasce como pessoal e com onboarding pendente — o site leva a pessoa à tela de
    // escolha do tipo de uso (pessoal ou imobiliária) antes de liberar o resto da app.
    const name = decoded.name?.trim();
    user = await prisma.user.create({
      data: {
        name: name && name.length >= 2 ? name : email.split('@')[0]!,
        email,
        passwordHash: null,
        firebaseUid: decoded.uid,
        avatar: decoded.picture ?? null,
        accountType: 'INDIVIDUAL',
        verified: false,
        onboardingCompleted: false,
      },
    });
  } else if (user.firebaseUid !== decoded.uid) {
    // Conta já existente com o mesmo e-mail (cadastro por senha): vincula ao Google e entra direto.
    user = await prisma.user.update({
      where: { id: user.id },
      data: {
        firebaseUid: decoded.uid,
        ...(user.avatar ? {} : { avatar: decoded.picture ?? null }),
      },
    });
  }

  const token = await reply.jwtSign(
    { id: user.id, email: user.email, role: user.role, tokenVersion: user.tokenVersion },
    { expiresIn: '7d' }
  );

  return reply.send({
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      avatar: user.avatar,
      accountType: user.accountType,
      document: user.document,
      creci: user.creci,
      companyName: user.companyName,
      verified: user.verified,
      onboardingCompleted: user.onboardingCompleted,
    },
    token,
  });
}

// ─── ONBOARDING (escolha do tipo de uso após login com Google) ───────────────

export async function completeOnboarding(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id } = request.user as { id: string };

  // Mesmas regras do cadastro (`register`): imobiliária exige documento; nome fantasia e CRECI
  // só são gravados para contas AGENCY.
  const schema = z
    .object({
      accountType: z.enum(['INDIVIDUAL', 'AGENCY']),
      document: z.string().trim().optional(),
      creci: z.string().trim().max(20).optional(),
      companyName: z.string().trim().max(120).optional(),
    })
    .refine((data) => data.accountType !== 'AGENCY' || !!data.document, {
      message: 'Informe o CNPJ (ou CPF) da imobiliária.',
      path: ['document'],
    })
    .refine((data) => data.accountType !== 'AGENCY' || !data.document || isValidTaxDocument(data.document), {
      message: INVALID_DOCUMENT_MESSAGE,
      path: ['document'],
    });

  const parsed = schema.safeParse(request.body);
  if (!parsed.success) {
    return reply.status(400).send({ error: validationIssues(parsed.error) });
  }

  const current = await prisma.user.findUnique({ where: { id }, select: { onboardingCompleted: true } });
  if (!current) {
    return reply.status(404).send({ error: 'Usuário não encontrado.' });
  }
  // Escolha única: depois de concluída, trocar de pessoal para imobiliária não passa por aqui.
  if (current.onboardingCompleted) {
    return reply.status(409).send({ error: 'O tipo de conta já foi definido.' });
  }

  const { accountType, document, creci, companyName } = parsed.data;
  const isAgency = accountType === 'AGENCY';

  const user = await prisma.user.update({
    where: { id },
    data: {
      accountType,
      document: isAgency && document ? normalizeTaxDocument(document) : null,
      creci: isAgency ? creci || null : null,
      companyName: isAgency ? companyName || null : null,
      onboardingCompleted: true,
    },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      accountType: true,
      document: true,
      creci: true,
      companyName: true,
      verified: true,
      onboardingCompleted: true,
    },
  });

  return reply.send(user);
}

// ─── ME (perfil do usuário logado) ───────────────────────────────────────────

export async function me(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id } = request.user as { id: string };

  const user = await prisma.user.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      avatar: true,
      role: true,
      status: true,
      createdAt: true,
      accountType: true,
      document: true,
      creci: true,
      companyName: true,
      logoUrl: true,
      verified: true,
      onboardingCompleted: true,
      passwordHash: true,
    },
  });

  if (!user) {
    return reply.status(404).send({ error: 'Usuário não encontrado.' });
  }

  // Nunca devolve o hash — só informa se a conta tem senha (contas do Google podem não ter).
  const { passwordHash, ...profile } = user;
  return reply.send({ ...profile, hasPassword: !!passwordHash });
}

// ─── UPDATE ME ───────────────────────────────────────────────────────────────

export async function updateMe(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id } = request.user as { id: string };

  const schema = z.object({
    name: z.string().min(2).optional(),
    phone: z.string().optional(),
    creci: z.string().max(20).optional(),
    companyName: z.string().max(120).optional(),
  });

  const parsed = schema.safeParse(request.body);
  if (!parsed.success) {
    return reply.status(400).send({ error: validationIssues(parsed.error) });
  }

  const { creci, companyName, ...rest } = parsed.data;

  // exactOptionalPropertyTypes não deixa passar `{ name: undefined }` pro Prisma — filtra as
  // chaves não enviadas em vez de repassar o objeto do zod (que mantém `| undefined` explícito).
  const updateData: Record<string, string> = {};
  for (const [key, val] of Object.entries(rest)) {
    if (val !== undefined) updateData[key] = val;
  }

  // CRECI e nome fantasia só existem pra conta Imobiliária — a mesma regra usada no cadastro
  // (auth.controller.ts, `register`) evita que uma conta INDIVIDUAL grave um "nome fantasia" que
  // passaria a substituir o próprio nome na vitrine pública.
  const requester = await prisma.user.findUnique({ where: { id }, select: { accountType: true } });
  const isAgency = requester?.accountType === 'AGENCY';

  const user = await prisma.user.update({
    where: { id },
    data: {
      ...updateData,
      ...(isAgency && creci !== undefined ? { creci } : {}),
      ...(isAgency && companyName !== undefined ? { companyName } : {}),
    },
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      avatar: true,
      role: true,
      creci: true,
      companyName: true,
    },
  });

  return reply.send(user);
}

// ─── UPDATE AVATAR ───────────────────────────────────────────────────────────

export async function updateAvatar(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id } = request.user as { id: string };

  const file = await request.file();
  if (!file) {
    return reply.status(400).send({ error: 'Nenhuma imagem enviada.' });
  }

  const buffer = await file.toBuffer();
  const filename = `avatar-${id}-${Date.now()}.webp`;

  let avatarUrl: string;
  try {
    const processed = await sharp(buffer).resize({ width: 400, height: 400, fit: 'cover' }).webp({ quality: 85 }).toBuffer();
    avatarUrl = await saveUpload(processed, filename, 'image/webp');
  } catch {
    return reply.status(400).send({ error: 'Não foi possível processar a imagem enviada.' });
  }

  const user = await prisma.user.update({
    where: { id },
    data: { avatar: avatarUrl },
    select: { id: true, name: true, email: true, phone: true, avatar: true, role: true },
  });

  return reply.send(user);
}

// ─── UPDATE PASSWORD ─────────────────────────────────────────────────────────

export async function updatePassword(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const { id } = request.user as { id: string };

  const schema = z.object({
    currentPassword: z.string(),
    newPassword: z.string().min(6, 'A nova senha deve ter no mínimo 6 caracteres'),
  });

  const parsed = schema.safeParse(request.body);
  if (!parsed.success) {
    return reply.status(400).send({ error: validationIssues(parsed.error) });
  }

  const { currentPassword, newPassword } = parsed.data;

  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) {
    return reply.status(404).send({ error: 'Usuário não encontrado.' });
  }

  if (!user.passwordHash) {
    return reply.status(400).send({
      error: 'Sua conta entra com Google e ainda não tem senha. Use "Esqueci minha senha" para criar uma.',
    });
  }

  const valid = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!valid) {
    return reply.status(401).send({ error: 'Senha atual incorreta.' });
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);

  // Incrementa tokenVersion para invalidar todas as outras sessões ativas
  await prisma.user.update({
    where: { id },
    data: { passwordHash, tokenVersion: { increment: 1 } },
  });
  disconnectUserSockets(id);

  return reply.send({ message: 'Senha atualizada com sucesso.' });
}

// ─── FORGOT PASSWORD ──────────────────────────────────────────────────────────

export async function forgotPassword(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const schema = z.object({
    email: z.string().email(),
  });

  const parsed = schema.safeParse(request.body);
  if (!parsed.success) {
    return reply.status(400).send({ error: validationIssues(parsed.error) });
  }

  const { email } = parsed.data;

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    /**
     * EVITANDO ENUMERAÇÃO DE USUÁRIOS (SEGURANÇA):
     * Retornamos resposta idêntica independente de o e-mail existir ou não.
     */
    return reply.send({ message: 'Se o e-mail estiver cadastrado, as instruções foram enviadas.' });
  }

  // Código numérico de 6 dígitos (gerador criptográfico)
  const token = randomInt(100000, 1_000_000).toString();

  // Hash do token antes de armazenar — se o banco for comprometido,
  // os tokens de reset não são utilizáveis diretamente.
  const tokenHash = await bcrypt.hash(token, 10);

  // Expiração reduzida para 15 minutos (era 1h) — janela menor de ataque
  const expiry = new Date(Date.now() + 15 * 60 * 1000);
  // Último código pedido há menos de 1 hora (a validade é de 15 minutos a partir do pedido).
  const recentRequest = !!user.resetTokenExpiry && user.resetTokenExpiry.getTime() > Date.now() - 45 * 60 * 1000;

  await prisma.user.update({
    where: { id: user.id },
    data: {
      resetToken: tokenHash,
      resetTokenExpiry: expiry,
      // Tentativas erradas contam por 1 hora, mesmo pedindo código novo: pedir de novo não dá mais 5
      // chances de adivinhar.
      ...(recentRequest ? {} : { resetAttempts: 0 }),
    },
  });

  // Envio sem esperar: a resposta (e o tempo dela) é igual exista ou não a conta, e falha de e-mail
  // não vira erro visível.
  const { sendResetPasswordEmail } = await import('../lib/mail.js');
  sendResetPasswordEmail(user.email, token).catch((err) => request.log.error({ err: String(err) }, 'Falha ao enviar código de redefinição'));

  return reply.send({ message: 'Se o e-mail estiver cadastrado, as instruções foram enviadas.' });
}

// ─── CHAVE CURTA PARA O NAVEGADOR ─────────────────────────────────────────────

/** Validade da chave que o site entrega à página (o cookie da sessão nunca vai para o navegador). */
export const BROWSER_TOKEN_TTL_SECONDS = Number(process.env.BROWSER_TOKEN_TTL_SECONDS) || 30 * 60; // ajustável só para teste

/**
 * O site (servidor Next, com a sessão de 7 dias guardada em cookie protegido) troca a sessão por
 * uma chave de 30 minutos, que é a única que aparece na página e no navegador. Se vazar (script
 * injetado, extensão, página salva), vale pouco tempo e não gera outras chaves: só a sessão gera.
 */
export async function issueBrowserToken(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = request.user as { id: string; email: string; role: string; tokenVersion: number; kind?: string };
  if (user.kind === 'browser') return reply.status(403).send({ error: 'Use a sessão para renovar a chave.' });
  const token = await reply.jwtSign(
    { id: user.id, email: user.email, role: user.role, tokenVersion: user.tokenVersion, kind: 'browser' },
    { expiresIn: BROWSER_TOKEN_TTL_SECONDS }
  );
  return reply.send({ token, expiresAt: new Date(Date.now() + BROWSER_TOKEN_TTL_SECONDS * 1000).toISOString() });
}

// ─── RESET PASSWORD ───────────────────────────────────────────────────────────

export async function resetPassword(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const schema = z.object({
    email: z.string().email(),
    token: z.string().length(6),
    newPassword: z.string().min(6, 'A nova senha deve ter no mínimo 6 caracteres'),
  });

  const parsed = schema.safeParse(request.body);
  if (!parsed.success) {
    return reply.status(400).send({ error: validationIssues(parsed.error) });
  }

  const { email, token, newPassword } = parsed.data;

  const user = await prisma.user.findUnique({ where: { email } });

  // Valida existência do token e da janela de expiração
  if (!user || !user.resetToken || !user.resetTokenExpiry || user.resetTokenExpiry < new Date()) {
    return reply.status(400).send({ error: 'Token inválido ou expirado.' });
  }

  // Proteção contra brute-force: bloqueia após 5 tentativas erradas
  if (user.resetAttempts >= 5) {
    // Invalida o código, mas mantém a contagem: novo código só volta a valer depois de 1 hora.
    await prisma.user.update({
      where: { id: user.id },
      data: { resetToken: null },
    });
    return reply.status(429).send({ error: 'Muitas tentativas. Solicite um novo código.' });
  }

  // Compara o token informado com o hash armazenado no banco
  const tokenValid = await bcrypt.compare(token, user.resetToken);
  if (!tokenValid) {
    await prisma.user.update({
      where: { id: user.id },
      data: { resetAttempts: { increment: 1 } },
    });
    return reply.status(400).send({ error: 'Token inválido ou expirado.' });
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);

  // Limpa token, reseta tentativas e incrementa tokenVersion para invalidar sessões anteriores
  await prisma.user.update({
    where: { id: user.id },
    data: {
      passwordHash,
      resetToken: null,
      resetTokenExpiry: null,
      resetAttempts: 0,
      tokenVersion: { increment: 1 },
    },
  });
  disconnectUserSockets(user.id);

  return reply.send({ message: 'Senha redefinida com sucesso. Você já pode fazer login.' });
}
