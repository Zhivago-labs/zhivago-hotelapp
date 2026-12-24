import { Prisma } from '@prisma/client';

type AdapterCause = { kind?: string; originalCode?: string } | undefined;

// 40001 = serialization_failure; 40P01 = deadlock_detected (PostgreSQL). Repetir resolve.
function isConflictCause(cause: AdapterCause): boolean {
  return cause?.kind === 'TransactionWriteConflict' || cause?.originalCode === '40001' || cause?.originalCode === '40P01';
}

/**
 * Conflito entre transações (Serializable) ou deadlock — a operação pode ser repetida.
 *
 * No Prisma 7 (adaptador `pg`) o MESMO conflito chega em três formatos, conforme onde acontece:
 * - numa operação de modelo: `PrismaClientKnownRequestError` P2034 (como no Prisma 6);
 * - num `$queryRaw`/`$executeRaw`: P2010 com a causa em `meta.driverAdapterError`;
 * - no COMMIT da transação interativa: `DriverAdapterError` cru, fora das classes do Prisma.
 * Antes só o primeiro era reconhecido; o terceiro virava "erro 500" em vez de nova tentativa.
 */
export function isWriteConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2034') return true;
    const meta = error.meta as { driverAdapterError?: { cause?: AdapterCause } } | undefined;
    return isConflictCause(meta?.driverAdapterError?.cause);
  }
  if (error instanceof Error && error.name === 'DriverAdapterError') {
    return isConflictCause((error as Error & { cause?: AdapterCause }).cause);
  }
  return false;
}

/** Violação de índice único: outra requisição gravou o mesmo registro primeiro. */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}
