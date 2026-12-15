# Vitrine personalizável: o que mudou e como validar

**Data:** 14/12/2026
**Pedido de origem:** `Downloads/Zhivago-prompt-vitrine.md` ("Avaliar a arquitetura e implementar a vitrine personalizável")
**Situação:** implementado e testado **só no computador local**, com dados fictícios. **Nada foi enviado ao GitHub, nada foi publicado na VPS nem no Netlify, nenhum commit foi feito.** Os dados de teste já foram apagados do banco local.

---

## 1. Resumo em uma frase

O proprietário ou a administração da imobiliária agora tem, no painel, o item **Gestão › Minha vitrine**. Ali ele monta a página pública da empresa (capa, cor, título, destaques, ordem dos blocos, equipe, endereço curto `/i/nome-da-empresa`), vê a prévia ao lado, salva como rascunho e publica quando quiser. Os links antigos `/imobiliaria/{id}` continuam funcionando e mostram a mesma página.

---

## 2. Diagnóstico (antes de mexer)

| Área | O que já existia | Conclusão |
|---|---|---|
| Empresa e permissões | `Organization` + `OrganizationMember` com papéis (OWNER, ADMIN, MANAGER, BROKER, ASSISTANT) e o middleware `requireOrgRole` | Reaproveitado. Nenhuma empresa, login ou CRM novo foi criado |
| Página pública | `/imobiliaria/[id]` recebia o id de **uma pessoa** e montava a página da empresa dela; a listagem vinha toda de `/users/:id` e era filtrada no navegador | Reaproveitada a rota; a página nova passa a usar a busca do catálogo no servidor, limitada à empresa |
| Catálogo | `/catalog/search` com filtros, ordenação e paginação no banco | Ganhou o filtro opcional `imobiliaria` (id da empresa). Sem esse parâmetro, a busca continua idêntica |
| Contatos da empresa | Nome, logo, descrição, telefone, WhatsApp, e-mail e horário em **Configurações › Imobiliária** | Continuam lá e aparecem **na hora**, sem publicar (ver seção 4) |
| Leads e fichas | `Lead`, `LeadEntry`, `InterestForm` | Só **lidos** para os números do painel. A vitrine não cria lead |
| Upload de imagens | `/users/me/showcase/image?kind=cover` (já existia) | Reaproveitado para a capa |

**Decisão:** a arquitetura comporta a vitrine com ajustes locais e compatíveis. Não foi preciso refazer nada.

**Divergência encontrada e mantida como estava (fora do escopo):** na página de um anúncio, quando um usuário **logado** clica no WhatsApp de um imóvel de imobiliária, o sistema já registrava uma "intenção" (`/leads/intent`). Isso continua igual. **A vitrine não usa esse recurso:** clique no WhatsApp da vitrine só soma 1 num contador.

---

## 3. O que foi implementado

### No painel (Gestão › Minha vitrine), só para proprietário e administração
- **Três abas:** Aparência, Seções, Divulgação.
- **Tela larga:** controles ocupando 1/3, prévia ocupando 2/3. **Celular:** botões "Editar" e "Visualizar".
- **Prévia** usa o mesmo desenho da página pública, com botão Desktop/Celular. Ela não abre links nem WhatsApp e não conta visita.
- **Estados:** "Apresentação padrão", "Alterações não salvas", "Rascunho salvo — nunca publicado", "Rascunho salvo", "Publicado".
- **Botões:** Salvar rascunho, Publicar alterações (se houver algo não salvo, salva antes de publicar) e Descartar alterações (pede confirmação e explica o que se perde).
- **Aparência:** capa para desktop e outra opcional para celular, com ponto focal (clique na imagem); opção de escrever ou não o título sobre a capa; título; subtítulo; cor de destaque (a cor do texto do botão é escolhida sozinha para manter contraste); texto do botão principal; ação principal (Ver imóveis ou WhatsApp).
- **Seções:** reordenar por arrastar ou pelas setas (funciona no teclado e no toque); mostrar/ocultar; até 6 destaques; escolher quem aparece na equipe; áreas de atuação.
- **Divulgação:** endereço curto, link para copiar, canais disponíveis, alertas (por exemplo "imóvel em destaque saiu do ar") e números do período (7, 30 ou 90 dias).
- Se outra pessoa salvou antes, aparece o aviso de conflito com o botão "Recarregar versão atual". Nada é sobrescrito sem aviso.
- Se você tentar sair da página com algo não salvo, o navegador avisa.

### Na página pública
- Blocos: Apresentação, Destaques, Imóveis (catálogo com busca, filtros, ordenação e paginação só da empresa), Sobre, Equipe e Contato.
- Menu de atalhos para os blocos; barra "Falar no WhatsApp" fixa no celular.
- Só aparecem as modalidades que a empresa tem em estoque (ex.: sem "Temporada" se não houver imóvel de temporada).
- **Regras de página vazia:**
  - sem imóveis e com contato: aparece a apresentação com o botão de atendimento, sem filtros;
  - sem imóveis e sem contato: só o que existe, mais uma mensagem discreta;
  - com estoque, mas a busca não achou nada: os filtros continuam e aparece "Limpar filtros";
  - destaque que saiu do ar: some da página e o editor recebe um aviso;
  - sem descrição ou sem equipe: o bloco correspondente não aparece.
- Equipe mostra só nome, foto e função. **Nunca** mostra e-mail ou login.
- Salvar um rascunho reserva o endereço curto. O link começa a funcionar e fica fixo quando a empresa publica uma versão com esse endereço. Se a primeira publicação ocorreu sem endereço, ele ainda pode ser escolhido depois.
- No anúncio aberto a partir da vitrine aparecem "Voltar para a vitrine" e "Mais imóveis desta imobiliária". Aberto pela busca geral, o anúncio continua igual ao de antes.

### Números do painel (sem dado pessoal)
- **Visualizações** da vitrine e **cliques no WhatsApp** da vitrine: só um total por empresa, por dia e por tipo. Não se guarda IP, conversa nem quem clicou.
- **Da empresa inteira, de fontes que já existiam:** fichas geradas, preenchidas e pendentes, e conversas pelo chat.
- Quando ainda não há medição, aparece "Sem dados" (nunca um zero inventado).
- **Não há** taxa de conversão "cliques ÷ fichas", porque as fichas não vêm só da vitrine. O próprio painel explica isso.

---

## 4. O que precisa publicar e o que muda na hora

| Precisa clicar em "Publicar" | Muda na hora (vem do sistema) |
|---|---|
| Capa, ponto focal, título, subtítulo, cor, botão principal | Nome e logo da empresa |
| Ordem e visibilidade dos blocos | Descrição, cidade, telefone, WhatsApp, e-mail, horário (Configurações › Imobiliária) |
| Destaques escolhidos | Imóveis publicados ou retirados |
| Pessoas escolhidas na equipe, áreas de atuação | Quem saiu da empresa (some da equipe) |
| Endereço curto, até a publicação que o ativa | Permissões |

Em Configurações › Imobiliária entrou uma frase explicando isso, com link para Minha vitrine.

---

## 5. Segurança (o que o servidor garante, não só a tela)

- Só OWNER e ADMIN salvam ou publicam. Um corretor que tenta chamar a API direto recebe **403** (testado).
- Os campos de texto recusam `<`, `>` e caracteres de controle: não dá para colocar HTML, CSS ou script.
- A capa só aceita imagem enviada pela própria empresa. Um link externo recebe **400** (testado).
- Os destaques precisam ser imóveis da empresa, e a equipe só pode ter integrantes ativos dela.
- O contato da página sempre vem do cadastro da empresa. **Nenhum parâmetro de URL troca o destinatário.**
- O endereço curto passa por normalização no servidor, é único no banco e não pode usar nomes reservados (`admin`, `api`, `login`, `zhivago…` etc.).
- Publicar é uma operação única no banco e protegida contra duas pessoas editando ao mesmo tempo (número de versão).

---

## 6. Arquivos alterados

### Backend: repositório `hotelapp` (pasta `apps/server`)
**Novos**
- `prisma/migrations/20261214000000_organization_showcase/migration.sql`: duas tabelas novas (detalhes na seção 8)
- `prisma/migrations/20261214010000_showcase_slug_publication/migration.sql`: coluna `slugPublished` (o endereço curto só trava depois de publicado com ele)
- `prisma/migrations/20261214010000_showcase_slug_publication/migration.sql` registra quais endereços já foram publicados e preserva os links públicos anteriores.
- `src/lib/showcase.ts`: regras de validação, endereço curto e contraste
- `src/controllers/showcase.controller.ts`: montagem da página, rascunho, publicação, descarte e números
- `src/routes/showcase.routes.ts`: rotas
- `src/lib/showcase.test.ts`: 6 testes unitários
- `tests/showcase.db.ts`: cenários completos contra o banco

**Modificados**
- `prisma/schema.prisma`: modelos `OrganizationShowcase` e `ShowcaseDailyStat`
- `src/lib/storage.ts` e `src/controllers/users.controller.ts`: a capa só é aceita se o arquivo enviado pela empresa existir no armazenamento (vale também para Configurações)
- `tests/showcase-permissions.ts`: cobre essa checagem
- `src/server.ts`: registra as rotas novas
- `src/lib/catalog-search.ts`: filtro opcional `imobiliaria`
- `src/controllers/listings.controller.ts`: "imóveis parecidos" com `?escopo=imobiliaria`
- `package.json`: `test:db` inclui o teste novo

**Rotas novas**
- Painel (com login, OWNER/ADMIN): `GET /organizations/showcase`, `PUT /organizations/showcase/draft`, `POST /organizations/showcase/publish`, `POST /organizations/showcase/discard`, `GET /organizations/showcase/stats`
- Públicas: `GET /public/showcases/:slug`, `GET /public/showcases/by-user/:userId`, `POST /public/showcases/:organizationId/events/:event` (só conta; limite de 30 por minuto)

### Site: repositório `zhivago-web` (pasta `apps/web`)
**Novos**
- `src/app/(workspace)/empresa/vitrine/page.tsx`: tela do editor
- `src/app/i/[slug]/` (`page.tsx`, `loading.tsx`, `error.tsx`, `not-found.tsx`): endereço curto
- `src/components/showcase/`: `ShowcaseView` (desenho da página, usado também na prévia), `ShowcaseEditor`, `ShowcasePublicPage`, `ShowcaseViewTracker`, `track.ts` e os `.module.css`
- `src/lib/showcase-api.ts`: tipos e chamadas

**Modificados**
- `src/app/imobiliaria/[id]/page.tsx`: usa a vitrine quando a pessoa pertence a uma empresa; senão mostra o perfil antigo, sem mudança
- `src/app/imobiliaria/[id]/ShareButton.tsx`: aceita link e estilo
- `src/app/imovel/[id]/page.tsx`: "Voltar para a vitrine" e recomendações da mesma empresa
- `src/components/ListingsExplorer.tsx`: funciona dentro da vitrine (endereço e modalidades)
- `src/components/workspace/WorkspaceShell.tsx`: item "Minha vitrine" no menu Gestão
- `src/components/icons.tsx`: três ícones
- `src/lib/catalog.ts`, `src/lib/api.ts`, `src/lib/catalog-navigation.ts` (+ teste): busca e retorno da vitrine
- `src/app/(workspace)/configuracoes/imobiliaria/page.tsx`: frase com link para Minha vitrine

---

## 7. Testes executados (14/12/2026, local)

| Verificação | Resultado |
|---|---|
| Backend: checagem de tipos (`tsc --noEmit`) | sem erros |
| Backend: `npm test` (unitários) | **93 de 93 passaram** (eram 87; 6 novos) |
| Backend: `npm run test:db` (todas as suítes com banco, incluindo a nova `showcase.db`) | **todas ok** |
| Site: checagem de tipos e lint dos arquivos alterados | sem erros |
| Site: testes unitários (`src/lib/*.test.ts`) | **13 de 13** |
| Site: `npm run build` | ok (rotas `/i/[slug]` e `/empresa/vitrine` geradas) |
| Site × API: `npm run check:contract` | contrato ok (versão 2) |
| **Navegador real** (Edge, desktop 1440×900 e celular 390×844), com API e site rodando e dados fictícios | **61 + 8 verificações, todas aprovadas** |

O roteiro no navegador cobriu: link antigo mostrando a apresentação padrão sem nenhum cadastro novo; página de empresa vazia; corretor sem acesso (pela tela e pela API); editar, ver a prévia na hora, reordenar, escolher destaques, salvar rascunho; o público continuar vendo a versão anterior até publicar; publicar; `/i/endereço` com cor, ordem e destaques publicados; ausência de rolagem horizontal; filtros e "Limpar filtros"; ida e volta entre vitrine e anúncio; contadores sem criar lead; editor no celular (Editar/Visualizar); descartar com confirmação; capa com ponto focal.

**Três problemas encontrados no teste e corrigidos:**
1. O atalho da página pública dizia "Catálogo" (nome usado no painel). Para o visitante agora diz "Imóveis".
2. A inicial dos integrantes da equipe sem foto ficava desalinhada. Corrigido.
3. A sigla do logo no editor ("IM") diferia da página ("IH"). Agora as duas usam as iniciais das palavras.

E um teste antigo quebrou por causa da mudança em "imóveis parecidos" (chamada sem parâmetros). Foi corrigido, e a suíte voltou a 93/93.

Na revisão, a suíte de banco passou a cobrir a publicação concorrente com descarte, o primeiro endereço escolhido após uma publicação sem slug e o salvamento após a saída de um integrante. Para novas capas, a API confere o endereço do armazenamento configurado, o identificador da empresa no nome do arquivo e a existência do arquivo. A capa já cadastrada nas configurações da empresa pode continuar em uso.

No Edge, com 209 imóveis publicados e um destaque retirado do ar, foi possível selecionar o imóvel mais antigo na nona página e salvá-lo. A prévia exibiu a seleção sem repetir consultas pelo destaque retirado. Os controles ficaram bloqueados durante um salvamento com atraso simulado. Na janela de celular, o filtro de preço ofereceu apenas compra para uma empresa com estoque exclusivamente de venda.

---

## 8. Impacto no banco e nas imagens

- **2 tabelas novas, nenhuma alteração nas existentes** (duas migrações, só adicionam):
  - `OrganizationShowcase`: **no máximo 1 linha por empresa**, criada só quando alguém salva a vitrine. O rascunho e o publicado ficam em JSON de poucos KB.
  - `ShowcaseDailyStat`: **no máximo 2 linhas por empresa por dia** (visualizações e cliques), cada uma com um número.
- A migração complementar acrescenta `slugPublished` à tabela nova `OrganizationShowcase`. O endereço continua reservado pela mesma restrição de unicidade.
- **Imagens:** só as capas que a empresa enviar (WebP, mesmo tratamento das fotos atuais). Nenhuma imagem é apagada ao trocar a capa, então a versão publicada nunca fica sem imagem.
- **Sem cache público:** publicar ou mudar o estoque aparece na hora.

---

## 9. Como validar você mesmo (no computador, antes de publicar)

1. Suba a API e o site locais como de costume.
2. Entre com um usuário **proprietário** de uma imobiliária e abra **Gestão › Minha vitrine**.
3. Troque o título e veja a prévia mudar. Clique em **Salvar rascunho**.
4. Abra o link antigo da empresa (`/imobiliaria/...`) numa janela anônima: **ainda deve aparecer a versão anterior**.
5. Na aba **Divulgação**, escolha um endereço curto e clique em **Publicar alterações**.
6. Na janela anônima, abra `/i/seu-endereco` e também o link antigo: as duas mostram a versão nova.
7. Clique num destaque: o anúncio mostra "Voltar para a vitrine".
8. Clique em WhatsApp na vitrine; depois, no painel, os números mostram 1 clique.
9. Entre como **corretor**: "Minha vitrine" não aparece no menu.

---

## 10. Como publicar (quando aprovado) e como desfazer

> Não executei nada disso. A ordem importa: **backend primeiro**.

**Publicar**
1. **Backend (`hotelapp`)**: fazer o commit e enviar ao GitHub. Na VPS, rodar o `atualizar.sh` de sempre. Ele reconstrói o contêiner e roda `prisma migrate deploy`, que aplica as duas migrações novas.
2. Conferir se a API respondeu (`/hello`) e se `GET /public/showcases/by-user/{id de um proprietário}` devolve a página padrão.
3. **Site (`zhivago-web`)**: fazer o commit e enviar ao GitHub. O Netlify publica sozinho.

**Desfazer**
1. Site: no Netlify, voltar para o deploy anterior (ou reverter o commit). Os links antigos voltam ao perfil de antes.
2. Backend: reverter o commit e rodar o `atualizar.sh`. As tabelas novas podem ficar no banco sem atrapalhar nada.
3. Opcional, só se quiser apagar de vez (perde as vitrines salvas):
   ```sql
   DROP TABLE "ShowcaseDailyStat";
   DROP TABLE "OrganizationShowcase";
   ```

---

## 11. Limitações e escolhas conscientes

- **Só para imobiliárias com cadastro de empresa (Organization).** Contas antigas de imobiliária sem empresa continuam com a página antiga e com Configurações › Imobiliária.
- **"Chat" não é opção de botão principal**, porque o chat do Zhivago é sempre sobre um anúncio. A página explica: "para falar de um imóvel, abra o anúncio".
- **O endereço curto fica fixo quando é publicado pela primeira vez.** Isso preserva os links divulgados.
- O endereço inexistente mostra "Vitrine não encontrada" e fica fora do Google (`noindex`), mas o servidor responde 200 em vez de 404. É o comportamento do Next.js quando há tela de carregamento, o mesmo que já ocorre no link antigo.
- Visualizações contam uma vez por aba, por empresa, por dia (evita contar recarregamentos).
- Nenhuma integração com WhatsApp (Baileys, API oficial, webhooks) foi feita, conforme o pedido.

## 12. Ideias para depois (não implementadas)

Endereço curto com redirecionamento ao trocar de nome; agendamento de publicação; histórico de versões publicadas; mais modelos de layout; números por origem (Instagram, Google), sem guardar dado pessoal; vitrine para contas de imobiliária sem empresa.
