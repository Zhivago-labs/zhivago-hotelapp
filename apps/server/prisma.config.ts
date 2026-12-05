import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// Prisma 7: a CLI (generate, migrate, db seed) não lê mais o .env sozinha nem a URL do schema.
// Local: carrega o .env se existir. No servidor (Docker), as variáveis já vêm do docker-compose e
// o .env não existe na imagem — e variável já definida nunca é sobrescrita.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  // Migrations usam a conexão direta (DIRECT_URL, sem pooler); sem ela, a mesma do app. `generate`
  // não precisa de banco, então a URL vazia não impede o build da imagem.
  datasource: {
    url: process.env['DIRECT_URL'] ?? process.env['DATABASE_URL'] ?? '',
  },
});
