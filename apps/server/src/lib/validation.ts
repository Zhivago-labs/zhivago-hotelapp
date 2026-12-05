import type { z } from 'zod';

/**
 * Erros de validação no formato enviado ao site/app: `[{ code, path, message }]` (o site lê
 * `error[0].message`). O zod 4 acrescenta campos internos às falhas — por exemplo, a expressão
 * regular inteira de e-mail/data em `pattern` — que não devem sair na resposta.
 */
export function validationIssues(error: z.ZodError): { code: string; path: (string | number)[]; message: string }[] {
  return error.issues.map(({ code, path, message }) => ({
    code,
    path: path.map((p) => (typeof p === 'symbol' ? String(p) : p)),
    message,
  }));
}
