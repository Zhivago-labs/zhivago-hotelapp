# Correções do QA de 22/12/2026

Origem: `Zhivago-QA-Correcoes-2026-12-22.md` (teste manual em produção). Tudo foi reproduzido localmente
antes de corrigir, com site em modo produção, banco local e Edge automatizado.

| Item | Causa confirmada | Correção |
|---|---|---|
| 3.1 CNPJ inválido | Cadastro, onboarding do Google e `POST /organizations` só exigiam texto não vazio | Dígitos verificadores na API (`lib/tax-document.ts`) e aviso no campo. Aceita CPF, CNPJ e CNPJ alfanumérico; grava sem pontuação. Contas existentes não mudam |
| 3.2 Anúncio enviado sozinho | O React reaproveitava o botão "Continuar" como o de publicar; ele virava `submit` durante o clique | `key` distintas, e anúncio novo só sai pelo botão da revisão (Enter em outra etapa equivale a "Continuar") |
| 3.3 Menu ausente | Layout e página chamavam `GET /organizations/me` juntos no 1º acesso; as duas tentavam criar a imobiliária e quem perdia recebia 404 ou 500 | Quem perde a corrida lê o vínculo já criado |
| 3.4 Prévia desktop com capa mobile | A vitrine responde à largura do bloco, e o painel do editor tem menos de 600px em telas comuns | A prévia desktop é desenhada a 1200px e reduzida para caber. A página pública não tinha o problema |
| 3.5 Atalho do logo | Entre ~1200 e 1366px o link quebrava em duas linhas e o centro dele caía fora do texto | Link em uma linha só. Também passou a pedir confirmação ao sair com alterações não salvas (antes se perdiam sem aviso) |
| 3.6 Gravação lenta | Não reproduzido: ~0,15 s local (3 amostras) | Nenhuma mudança; falta medir em produção |
| 3.7 Textos | — | Papéis em português no responsável do anúncio; painel vazio diz "Nenhum novo atendimento recebido" |
| Extra | O menu lateral cobria o botão "Voltar" do anúncio entre ~1024 e 1366px | A barra inferior começa onde o menu termina |

Teste novo: `tests/agency-signup.db.ts` (em `npm run test:db`) e `lib/tax-document.test.ts`.

## Decisões do usuário (24/12/2026)

- **Responsável na vitrine:** feito. Minha vitrine › Aparência › Responsável mostra ou oculta o nome no topo
  (`appearance.showResponsible`, segue rascunho → publicação; vitrines antigas continuam mostrando). Oculto, o
  nome sai também da resposta pública da vitrine. A lista da equipe é configurada à parte.
- **Confirmação de e-mail no cadastro:** não fazer.
- **Registros de QA em produção:** manter, não apagar.
