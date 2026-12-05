import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Prisma } from '@prisma/client';
import { isWriteConflict } from './db-errors.js';

const known = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError('x', { code, clientVersion: '7', ...(meta ? { meta } : {}) });
const adapterCause = (kind: string, originalCode: string) => ({ driverAdapterError: { name: 'DriverAdapterError', cause: { kind, originalCode } } });

test('conflito: os três formatos do Prisma 7 são reconhecidos', () => {
  assert.equal(isWriteConflict(known('P2034')), true, 'operação de modelo');
  assert.equal(isWriteConflict(known('P2010', adapterCause('TransactionWriteConflict', '40001'))), true, 'SQL direto');
  const commit = Object.assign(new Error('x'), { name: 'DriverAdapterError', cause: { kind: 'TransactionWriteConflict', originalCode: '40001' } });
  assert.equal(isWriteConflict(commit), true, 'no commit');
  assert.equal(isWriteConflict(known('P2010', adapterCause('Other', '40P01'))), true, 'deadlock');
});

test('conflito: outros erros não são repetidos', () => {
  assert.equal(isWriteConflict(known('P2002')), false);
  assert.equal(isWriteConflict(known('P2010', adapterCause('UnsupportedNativeDataType', 'N/A'))), false);
  assert.equal(isWriteConflict(new Error('OVERLAP')), false);
  assert.equal(isWriteConflict(null), false);
});
