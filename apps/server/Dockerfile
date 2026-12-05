# Build de contexto: a raiz do monorepo (`docker build -f apps/server/Dockerfile .`), porque o
# apps/server depende do workspace @zhivago/shared e do package-lock.json compartilhado.

FROM node:24-slim AS build
WORKDIR /repo

# Só os manifests dos workspaces que o apps/server realmente usa (não apps/web nem apps/mobile) —
# o glob "apps/*" dos workspaces em package.json resolve só o que existe no contexto copiado aqui,
# então `npm ci` instala somente as dependências do server + shared.
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/package.json
COPY packages/shared/package.json packages/shared/package.json
RUN npm ci

COPY apps/server apps/server
COPY packages/shared packages/shared

RUN npm run build --workspace=apps/server

# Testes automatizados (unitários, sem banco) antes de gerar a imagem: falhou, a versão atual
# continua no ar (o atualizar.sh para no build). Também falha se NENHUM teste rodar (padrão de
# arquivos que deixou de casar): o resumo do reporter "spec" precisa mostrar "pass N" com N > 0.
RUN npm test --workspace=apps/server > /tmp/test.log 2>&1; status=$?; cat /tmp/test.log; \
    [ "$status" -eq 0 ] && grep -Eq ' pass [1-9][0-9]*$' /tmp/test.log \
    || { echo 'Testes falharam ou nenhum teste foi executado.'; exit 1; }

# ─── Imagem final ─────────────────────────────────────────────────────────────
FROM node:24-slim AS runtime
WORKDIR /repo
ENV NODE_ENV=production

COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/packages/shared ./packages/shared
COPY --from=build /repo/apps/server/package.json apps/server/package.json
COPY --from=build /repo/apps/server/dist apps/server/dist
COPY --from=build /repo/apps/server/prisma apps/server/prisma
# Prisma 7: a CLI (`prisma migrate deploy`, rodado pelo atualizar.sh dentro deste container) lê a
# conexão e o caminho das migrations daqui, não mais do schema.
COPY --from=build /repo/apps/server/prisma.config.ts apps/server/prisma.config.ts

WORKDIR /repo/apps/server

# Cloud Run injeta a variável PORT — o server.ts lê `process.env.PORT` (com fallback 3333 local).
EXPOSE 8080

CMD ["node", "dist/server.js"]
