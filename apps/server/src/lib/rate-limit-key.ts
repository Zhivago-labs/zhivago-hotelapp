import type { FastifyRequest } from 'fastify';

/**
 * Chave do limite de requisições. O site (Netlify) chama a API de poucos IPs (SSR e server actions),
 * então limitar só por IP faria usuários diferentes dividirem o mesmo limite. Com token VÁLIDO, a
 * chave é o usuário (token forjado não verifica e cai no IP); sem token, o IP real do cliente — o
 * Caddy o repassa em X-Forwarded-For e o servidor confia em exatamente um proxy (`trustProxy: 1`).
 */
export function rateLimitKey(req: FastifyRequest, verify: (token: string) => unknown): string {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    try {
      const payload = verify(header.slice(7)) as { id?: unknown } | null;
      if (payload && typeof payload.id === 'string') return `user:${payload.id}`;
    } catch {
      // Token inválido/expirado: segue pelo IP.
    }
  }
  return `ip:${req.ip}`;
}
