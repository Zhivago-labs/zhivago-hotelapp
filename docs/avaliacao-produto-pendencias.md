# Avaliação de produto — o que falta (continuidade)

**Atualizado em 05/12/2026 (2ª rodada publicada: servidor `d27b906`).** Referência: [`avaliacao-produto-arquitetura-zhivago.md`](avaliacao-produto-arquitetura-zhivago.md).

A **primeira entrega** (P0.1–P0.6) está no ar desde 05/12/2026: servidor `6a1848f` (hotelapp) e site `4bc8e81` (zhivago-web).
Este arquivo lista o que ficou parcial e o que ainda não começou, na ordem sugerida pelo próprio documento.

---

## 1. Como retomar

1. Ler este arquivo e a seção correspondente do documento de avaliação.
2. Subir o ambiente local: banco em `localhost:5433`, `npm run dev` em `hotelapp` e em `zhivago-web/apps/web`.
3. Rodar os testes antes de mexer: `npm test` (63 unitários) e `npm run test:db` (5 suítes de integração no banco local), dentro de `hotelapp`.
4. Migrations: escrever à mão e aplicar com `npx prisma migrate deploy` (o `migrate dev` não funciona neste ambiente). Sempre aditivas.
5. Deploy: ver [`runbook-atualizacoes.md`](runbook-atualizacoes.md). Servidor primeiro (`ssh root@177.7.45.213 /opt/zhivago/deploy/vps/atualizar.sh`), site depois (push na `main` do zhivago-web).

---

## 2. Já entregue (para não refazer)

| Item | Onde está |
| --- | --- |
| P0.1 Financeiro canônico (centavos, data do evento, legado) | `apps/server/src/lib/commercial-metrics.ts`, `zhivago-web/.../admin/RevenueView.tsx` |
| P0.2 Aceite = valor acordado; fechar/desfazer com motivo | `apps/server/src/lib/negotiations.ts` (`registerDealClosure`, `undoAgreement`), rotas `POST /negotiations/:id/close` e `/undo` |
| P0.3 Remover = arquivar | `apps/server/src/lib/listing-archive.ts` |
| P0.4 Política única de reserva | `apps/server/src/lib/booking-policy.ts`, `cancelBookingCore` em `bookings.controller.ts` |
| P0.5 Fila persistida + idempotência + conversa estável | `apps/server/src/lib/outbox.ts`, `outbox-handlers.ts`, `conversations.ts` |
| P0.6 Perímetro da moderação + publicação por vínculo ativo | `apps/server/src/lib/chat-reports.ts`, `activeMembershipOf` em `listings.controller.ts` |
| Testes no comando padrão e no build; checagem pós-deploy | `apps/server/package.json`, `apps/server/Dockerfile`, `deploy/vps/atualizar.sh` |

---

## 3. Parcial dentro dos P0 (ajustes pequenos)

- [x] **P0.5 — lead antes da transação.** _Feito e publicado em 05/12 (servidor `d27b906`):_ `ensureLeadTx` em `lib/leads.ts`; `createBooking` grava lead, atribuição, reserva, conversa e card na mesma transação. Reserva recusada (ex.: período ocupado) não deixa mais lead para trás. Coberto em `tests/p0-first-delivery.db.ts`.
- [x] **P0.6 — matriz de papéis completa.** _Feito em 05/12 (publicado):_ `tests/org-roles-matrix.db.ts` (no `npm run test:db`): 9 papéis (OWNER, ADMIN, MANAGER, corretor responsável, outro corretor, ASSISTANT, INACTIVE, administração da plataforma, cliente) × ler conversa, ver/anotar lead, editar/publicar imóvel, denunciar, encerrar; leitura da moderação só com denúncia e auditada. Todas as regras atuais conferem. **Decidido em 05/12:** OWNER/ADMIN/MANAGER (quem já podia encerrar e denunciar) agora **leem** as conversas dos clientes da imobiliária, só leitura (`viewerMode: "team"` em `GET /conversations/:id`; site mostra aviso no lugar do campo de digitar). Não recebem as mensagens novas em tempo real (é preciso reabrir). Publicado (servidor + site). **05/12 (local, a publicar):** a lista de Conversas do gestor também mostra os atendimentos da equipe (`GET /conversations` devolve `viewerMode: "team"` e `responsibleName`; sem "não lidas" para o gestor); no site, etiqueta "Equipe · {corretor}" e abertura em só leitura. Matriz de papéis confere quem vê cada atendimento na lista.
- [x] **P0.1 — CSV.** O documento sugeria suspender o CSV até recalcular; ele foi recalculado e mantido. _05/12: confirmado pelo negócio que basta._
- [x] **P0.4 — alteração após confirmação.** _05/12 (local, a publicar; decidido: datas e valor):_ `BookingChange` (migration `20261206000000_booking_changes`, uma proposta em aberto por reserva via índice único parcial). Hóspede ou lado do anúncio propõe (`POST /bookings/:id/changes`), o outro aceita/recusa, quem propôs retira (`PATCH /booking-changes/:id/accept|reject|withdraw`), histórico em `GET /bookings/:id/changes`. Regras em `checkBookingChange` (`lib/booking-policy.ts`): só confirmada e não finalizada; estadia em andamento só muda a saída; estadia mínima; sem valor informado recalcula pela diária e taxa gravadas; valor até 5× o de referência. Aceite serializável reconfere regras, disponibilidade e se a reserva não mudou desde a proposta. Cancelar a reserva encerra a proposta. Chat e notificação em cada passo. Site: `BookingChangePanel` em "Minhas reservas" e nas reservas recebidas (PF e imobiliária); desconto avulso agora só aparece antes da confirmação. Testes: `src/lib/booking-policy.test.ts` e `tests/booking-changes.db.ts`.
- [x] ~~**App mobile.**~~ _05/12: decidido não mexer no app._ Ainda sem botões de fechar/desfazer acordo e sem campo de hóspedes. As rotas antigas que o app usa continuam funcionando (corpo opcional na denúncia e na reserva).

---

## 4. Pendências encontradas durante a entrega (fora do documento)

- [x] **Desconto maior que o preço.** Uma reserva em produção tem `discountedPrice` R$ 500.000 sobre total R$ 8.888 (parece dado de teste). O sistema aceita "desconto" acima do total: validar `discountedPrice <= total` em `setBookingDiscount` e decidir o que fazer com o registro. _Validação publicada em 05/12 (servidor `d27b906`):_ `discountProblem` em `lib/booking-policy.ts` exige valor com desconto **menor** que o total do pedido (testes unitários e de banco). **Registro antigo corrigido em 05/12** (a pedido): desconto removido da reserva `43321e2c` (Casa dos Simpsons, total R$ 8.888); cópia da linha em `deploy/vps/backups/booking-43321e2c-antes-remover-desconto-2026-12-05.json` na VPS. Obs.: o aceite de negociação no chat (`negotiations.ts`) grava o valor acordado sem essa trava, de propósito (as duas partes concordaram).
- [x] **Limite de requisições.** `@fastify/rate-limit` com 100 req/min **por IP** (`apps/server/src/server.ts`). Como o site no Netlify chama a API de poucos IPs (SSR e server actions), usuários diferentes podem dividir o mesmo limite. Avaliar `keyGenerator` por usuário/token ou por `x-forwarded-for` confiável. _Feito e publicado em 05/12 (servidor `d27b906`):_ achado mais grave que o previsto: sem `trustProxy`, o `req.ip` era o do **Caddy**, então **todos os usuários dividiam os mesmos 100 req/min**. Agora `trustProxy: 1` (IP real via Caddy) e chave por usuário com token verificado (`lib/rate-limit-key.ts`). Conferido com servidor real. Resta: visitantes sem login vindos do SSR do Netlify ainda contam pelo IP do Netlify.
- [x] **Lint antigo no site.** _05/12 (local, a publicar):_ zerado — aspas em `HouseRules.tsx`, `catch` tipado em `push.ts`, `PropertyPhotoViewer` usa `useSyncExternalStore` no lugar de `setState` no efeito, scripts `.cjs` dos testes de jornada liberados para `require`. Sobram só 7 avisos.
- [ ] **Dependências com falhas conhecidas.** _05/12 (publicado):_ as 3 críticas do `npm audit` corrigidas: `@fastify/jwt` 10.2.0→10.2.9 (`fast-jwt` 6.2.4→6.3.7, a única com risco real: é a verificação do login), `websocket-driver` 0.7.5→0.8.3 e `cross-spawn` 7.0.6→7.1.2 (estas duas sem risco prático: Realtime Database do Firebase não é usado e a falha do cross-spawn é só no Windows). _2ª rodada 05/12 (publicada):_ altas de 18 → 5. Dentro da mesma versão: fastify 5.10→5.12.8, socket.io/engine.io/ws, undici, fast-uri, find-my-way, busboy, brace-expansion. Versões principais novas: `@fastify/static` 11, `nodemailer` 10 (traz tipos próprios; `@types/nodemailer` removido), `sharp` 0.35. O fastify novo removeu `trustProxy` por contagem de saltos (permitia falsificar IP): agora `trustProxy: ["loopback", "uniquelocal"]` (Caddy está em 172.16.1.4). **3ª rodada (mesmo dia):** `zod` 4 (`.errors`→`.issues`, opções `error`; respostas de validação passam por `lib/validation.ts` → `[{ code, path, message }]`, sem os campos internos do zod 4) e `prisma` 7 (adaptador `@prisma/adapter-pg`, `prisma.config.ts` com URL e seed, `.env` carregado por `lib/load-env.ts`, `isWriteConflict` em `lib/db-errors.ts` reconhece os 3 formatos de conflito do Prisma 7 — antes 1 em 3 virava erro 500). **Resta 1 alta** (3 itens no audit): o Prisma 7.10.1 fixa `effect` 3.20.0 (ReDoS só na leitura do `prisma.config.ts` pela linha de comando, sem entrada externa); só o Prisma 8 (ainda `rc`) corrige, e `overrides` do npm falham neste ambiente. Revisitar quando sair o Prisma 8 estável. **4ª rodada:** 11 moderadas → 0 (publicado): `firebase-admin` 14.5.1 (cadeia google-gax/glob/minimatch/rimraf), `csv-parse` 7 (cabeçalho `__proto__` na planilha de importação deixa de alterar objetos — teste em `tests/catalog-and-inbox.test.ts`), `@google-cloud/storage` 9 (código só usado com `GCS_BUCKET_NAME`, vazio em produção desde a VPS). Obs.: o lockfile ainda registra `apps/mobile` e `apps/web` (resto da separação de repositórios), sem instalar nada.

---

## 5. Próximo ciclo — tabela P1 do documento

Ordem sugerida: primeiro o que o **piloto com imobiliárias** (seção 4, passo 3) precisa.

### Prioridade 1 — necessários para o piloto
- [x] **P1 · CRM para quem atende fora do site.** Contato mínimo por imobiliária (nome, telefone, canal, próximo passo) sem exigir conta do cliente nem imóvel definido; vincular depois a uma conta existente, com confirmação. Ponto de partida: registro manual em `apps/server/src/controllers/leads.controller.ts` (~linha 511). _Feito em 05/12 (local):_ modelo `ExternalContact` (migração `20261207000000_external_contacts`) e rotas `/external-contacts` (listar/criar/editar/arquivar; vincular em dois passos `link-preview` → `link`, que confere de novo a conta antes de virar Lead, leva interesse/observação como nota da entrada e o próximo passo como tarefa). Busca de conta compartilhada em `lib/customer-lookup.ts`. Web: aba "Fora do site" em Contatos (`ExternalContactsView`, formulário e diálogo de vínculo). Teste: `tests/external-contacts.db.ts`.
- [x] **P1 · Um lugar para decidir e agir — fila "Precisa de mim".** Última mensagem do cliente sem retorno, oportunidade nova sem responsável, prazo e próximo passo; abrir conversa e ficha a partir da fila. Manter Contatos (histórico), Conversas (responder) e Funil (gestão). Ver `zhivago-web/.../workspace/WorkspaceShell.tsx` e SLA em `apps/server/src/lib/leads.ts` (~896). _Feito em 05/12 (local):_ `GET /organizations/action-queue` (`action-queue.controller.ts`): cliente esperando resposta (última mensagem da conversa aberta é do cliente), sem primeiro contato (com prazo de 4 h), sem responsável (para quem decide ou pode assumir) e o que vence hoje (tarefas, visitas, retornos de contatos de fora do site); escopo "comigo" × "toda a equipe" para a gestão. Web: página `/empresa/precisa-de-mim` no menu (Responder, Abrir ficha, Assumir) e aviso no Início. Teste: `tests/action-queue.db.ts`.
- [x] **P1 · Medir intenção e atendimento separadamente.** Eventos distintos: clique, primeira mensagem, resposta, atendimento externo confirmado, proposta, aceite, fechamento. Tempo desde a entrada do cliente e, à parte, desde a atribuição. Tirar "lead qualificado" automático por clique no WhatsApp (`leads.controller.ts` ~567, `workspace.controller.ts` ~77). _Feito em 05/12 (local):_ `lib/attendance-metrics.ts` (função pura + carregador; testes `attendance-metrics.test.ts` e `tests/attendance-metrics.db.ts`): etapas separadas (clique, primeira mensagem, resposta, atendimento externo confirmado, proposta, aceite, fechamento) e tempo até a 1ª resposta desde a entrada e desde a atribuição (mediana e p90). Clique sozinho no WhatsApp deixou de contar como nova oportunidade no Início (contagem, pessoas, gráfico e taxa de atendimento). Web: painel "Interesse e atendimento" no Início; na fila, o clique aparece com orientação para registrar o contato.

### Prioridade 2 — qualidade do catálogo e do modelo
- [ ] **P1 · Busca por modalidade.** Escolher modalidade antes da faixa de preço; mostrar unidade do valor; na diária, total do período com datas. Filtros, projeção e paginação no PostgreSQL (hoje o catálogo inteiro vai ao navegador: `ListingsExplorer.tsx` ~183 e ~281; API `listings.controller.ts` ~101).
- [ ] **P1 · Aprovação e disponibilidade com significados próprios.** Separar publicação, disponibilidade comercial e verificação documental; `operationType` como fonte da modalidade, com conferência de consistência antes de migrar.
- [ ] **P1 · Corretor que muda de imobiliária.** Hoje `OrganizationMember.userId` é único para sempre. Permitir um vínculo ativo por vez preservando os anteriores; transferência de atendimento e revogação de permissões na saída.

### Prioridade 3 — escala e plataformas
- [ ] **P1 · Web como referência para o app.** Contrato versionado e testes que exerçam web e app nos mesmos cenários (modalidade, preço, sessão, datas). Corrigir no app: calendário só para diária e saída diferente da entrada.
- [ ] **P1 · Resposta previsível com bases maiores.** Agregações no banco, paginação estável de Contatos e do histórico do chat (hoje volta inteiro: `chat.controller.ts` ~183), carga representativa em homologação, medir p95.

---

## 6. Seção 3 do documento — arquitetura e processo (restante)

- [ ] **Organizar a API em módulos** (catálogo, reservas, negociação, atendimento, moderação), com as regras chamadas igualmente por HTTP, Socket.IO e tarefas internas. Já começou: `booking-policy`, `listing-archive`, `commercial-metrics`, `outbox`.
- [ ] **Homologação com testes de ponta a ponta** antes do deploy: sessão, calendário e operação de chat contra um ambiente separado (hoje os testes de integração rodam só no banco local).
- [x] ~~**Ensaio de restauração**~~ _05/12: decidido não fazer cópia fora da VPS por enquanto._ Ensaio de restauração do banco e dos uploads a partir de uma cópia **fora da VPS** (hoje o backup fica na própria VPS em `deploy/vps/backups`).
- [x] **Garantir que o build não "passe com zero testes".** _Feito e publicado em 05/12 (servidor `d27b906`):_ o `Dockerfile` falha se o resumo do teste não mostrar `pass N` com N > 0 (reporter `spec` fixado no `npm test`). Conferido nos dois sentidos.

---

## 7. Seção 4 do documento — produto e negócio (não é código)

- [ ] **Passo 3 — Pilotar com imobiliárias:** acompanhar uma equipe em uma praça, começando pelo aluguel mensal. Depende dos itens de Prioridade 1 acima.
- [ ] **Passo 4 — Ampliar por evidência:** outras praças, app nativo e temporada só depois de medir demanda, cobertura de atendimento e estabilidade. Testar disposição a pagar antes de cobrar.
- [ ] **Indicadores do piloto** (tabela do fim do documento): atendimentos qualificados com resposta efetiva e próximo passo, tempo de resposta (mediana e p90), qualidade de oferta e confiabilidade (duplicidades, reservas sem card, falhas de autorização, divergência entre painel e eventos).
