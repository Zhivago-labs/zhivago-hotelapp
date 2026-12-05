import { prisma } from './prisma.js';

export type CustomerLookup =
  | { ok: true; customer: { id: string; name: string; email: string; phone: string | null } }
  | { ok: false; status: 404 | 409; error: string };

/**
 * Acha a conta de um cliente pelo e-mail exato (sem diferenciar maiúsculas) ou pelo telefone com
 * qualquer pontuação. Usado pela equipe ao registrar um interesse e ao vincular um contato de fora
 * do site — o telefone só vale se identificar uma única conta.
 */
export async function findCustomerAccount(email?: string | null, phone?: string | null): Promise<CustomerLookup> {
  const select = { id: true, name: true, email: true, phone: true } as const;
  if (email) {
    const byEmail = await prisma.user.findFirst({ where: { email: { equals: email.trim(), mode: 'insensitive' } }, select });
    if (byEmail) return { ok: true, customer: byEmail };
  }
  const digits = phone?.replace(/\D/g, '') ?? '';
  if (digits.length >= 8) {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "User" WHERE "phone" IS NOT NULL AND regexp_replace("phone", '\\D', '', 'g') = ${digits} LIMIT 2
    `;
    if (rows.length > 1) return { ok: false, status: 409, error: 'Mais de uma conta usa esse telefone. Informe o e-mail do cliente.' };
    if (rows.length === 1) {
      const byPhone = await prisma.user.findUnique({ where: { id: rows[0]!.id }, select });
      if (byPhone) return { ok: true, customer: byPhone };
    }
  }
  return { ok: false, status: 404, error: 'Nenhuma conta encontrada com esse e-mail ou telefone. Peça ao cliente para se cadastrar no Zhivago.' };
}

/**
 * Procurar uma conta pelo e-mail ou telefone revela quem está cadastrado (e, na ficha, os dados de
 * contato). Só imobiliária verificada pela Zhivago pode: uma conta nova que se declara imobiliária
 * não vira um buscador de pessoas.
 */
export const LOOKUP_UNVERIFIED_ERROR =
  'Procurar cliente pelo telefone ou e-mail fica disponível depois que a Zhivago verificar a sua imobiliária. Enquanto isso, registre em "Fora do site".';

export async function canLookupCustomers(organizationId: string): Promise<boolean> {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { verified: true } });
  return org?.verified === true;
}

/** "ana.souza@email.com" → "an•••@email.com": basta para a equipe reconhecer a conta certa. */
export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  return `${local.slice(0, 2)}•••@${domain}`;
}

/** Só os 4 últimos dígitos: "(31) 99999-1234" → "•••• 1234". */
export function maskPhone(phone: string | null): string | null {
  const digits = phone?.replace(/\D/g, '') ?? '';
  return digits.length >= 4 ? `•••• ${digits.slice(-4)}` : null;
}
