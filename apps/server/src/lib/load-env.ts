import { existsSync } from 'node:fs';

/**
 * Carrega o `.env` local (desenvolvimento e testes). Até o Prisma 6 isso acontecia sem querer:
 * o cliente do Prisma lia o `.env` ao ser importado. No Prisma 7 não lê mais. Importar este
 * arquivo PRIMEIRO em quem lê `process.env` na carga do módulo (env.ts, prisma.ts). Em produção
 * as variáveis vêm do docker-compose; variável já definida nunca é sobrescrita.
 */
if (process.env['NODE_ENV'] !== 'production' && existsSync('.env')) process.loadEnvFile('.env');
