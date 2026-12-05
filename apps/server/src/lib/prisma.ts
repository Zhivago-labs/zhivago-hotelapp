import './load-env.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

// `minNegotiablePrice` é o piso sigiloso de negociação do anúncio — omitido de TODA consulta por
// padrão, porque várias rotas públicas devolvem a linha de Listing inteira. Quem precisa dele
// (lib/negotiations.ts, edição pelo anunciante) pede explicitamente com
// `omit: { minNegotiablePrice: false }`.
//
// Prisma 7: conexão pelo adaptador `pg` (sem o motor Rust). O driver `pg` não tem tempo limite de
// conexão por padrão; 5 s reproduz o comportamento do Prisma 6 (falha rápida se o banco cair).
function createClient() {
  const adapter = new PrismaPg({ connectionString: process.env['DATABASE_URL'], connectionTimeoutMillis: 5_000 });
  return new PrismaClient({ adapter, log: ['error'], omit: { listing: { minNegotiablePrice: true } } });
}

// Singleton para evitar múltiplas instâncias em dev (hot-reload)
const globalForPrisma = global as unknown as { prisma: ReturnType<typeof createClient> };

export const prisma = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;
