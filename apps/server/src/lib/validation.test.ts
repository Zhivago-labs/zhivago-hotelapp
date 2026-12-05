import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { validationIssues } from './validation.js';

test('validação: só código, campo e mensagem (sem detalhes internos do zod 4)', () => {
  const r = z.object({ email: z.string().email('E-mail inválido'), startDate: z.string().datetime() }).safeParse({ email: 'x', startDate: 'y' });
  assert.equal(r.success, false);
  const issues = validationIssues(r.error!);
  assert.deepEqual(issues.map((i) => Object.keys(i).sort()), [['code', 'message', 'path'], ['code', 'message', 'path']]);
  assert.deepEqual(issues[0], { code: 'invalid_format', path: ['email'], message: 'E-mail inválido' });
  assert.deepEqual(issues[1]!.path, ['startDate']);
});
