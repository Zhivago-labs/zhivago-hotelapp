import type { Prisma } from '@prisma/client';
import { prisma } from './prisma.js';

/**
 * Fila persistida (outbox) no Postgres para os efeitos colaterais de uma decisão comercial:
 * publicar mensagens no chat em tempo real e enviar notificações. A decisão (reserva, proposta,
 * aceite) e o evento pendente são gravados na MESMA transação; este processador publica depois,
 * com retentativas. Assim, uma falha de push/socket nunca transforma uma operação gravada em erro
 * para o usuário — e nada se perde se o servidor reiniciar no meio.
 */

export type OutboxEvent =
  /** Publica uma mensagem já gravada para os participantes (e para a moderação, se for caso). */
  | { type: 'EMIT_MESSAGE'; payload: { messageId: string } }
  /** Publica o estado atual de uma negociação (cards de proposta). */
  | { type: 'EMIT_NEGOTIATION'; payload: { negotiationId: string; userIds: string[] } }
  /** Evento simples de socket para salas de usuários (ex.: conversationUpdated, messageUpdated). */
  | { type: 'EMIT_EVENT'; payload: { userIds: string[]; event: string; data: unknown } }
  /** Notificação no app (+ push, se houver aparelho). Um destinatário por evento. */
  | { type: 'NOTIFY'; payload: { userId: string; title: string; message: string; kind: string } };

type Tx = Prisma.TransactionClient | typeof prisma;

export async function enqueue(tx: Tx, events: OutboxEvent | OutboxEvent[]): Promise<void> {
  const list = Array.isArray(events) ? events : [events];
  if (!list.length) return;
  await tx.outboxEvent.createMany({
    data: list.map((e) => ({ type: e.type, payload: e.payload as Prisma.InputJsonValue })),
  });
}

/** Notificações para vários destinatários (um evento por pessoa, retentativa independente). */
export function notifyEvents(userIds: Iterable<string>, title: string, message: string, kind: string): OutboxEvent[] {
  return [...new Set(userIds)].map((userId) => ({ type: 'NOTIFY' as const, payload: { userId, title, message, kind } }));
}

// ─── Processador ────────────────────────────────────────────────────────────────────────────

const BATCH = 25;
const MAX_ATTEMPTS = 8;
const LEASE_SECONDS = 60;
const POLL_MS = 2000;

let started = false;
let running = false;
let rerun = false;
let timer: NodeJS.Timeout | null = null;

type Handler = (payload: any) => Promise<void>;
let handlers: Record<string, Handler> | null = null;

/** Carregado sob demanda: os handlers importam socket/notificações (evita import circular). */
async function loadHandlers(): Promise<Record<string, Handler>> {
  if (handlers) return handlers;
  const { outboxHandlers } = await import('./outbox-handlers.js');
  handlers = outboxHandlers;
  return handlers;
}

interface ClaimedRow { id: string; type: string; payload: unknown; attempts: number }

/** Processa um lote. Exportado para testes e scripts; em produção roda pelo timer. */
export async function processOutboxBatch(): Promise<number> {
  const map = await loadHandlers();
  // Reivindica com lease: um evento "PROCESSING" cujo lease venceu (servidor caiu no meio) volta
  // a ser elegível. SKIP LOCKED permite mais de uma instância sem processar em dobro.
  // As colunas guardam UTC sem fuso (padrão do Prisma): compara com now() em UTC, senão um banco
  // configurado em outro fuso enxergaria os eventos horas "no futuro".
  const rows = await prisma.$queryRaw<ClaimedRow[]>`
    UPDATE "OutboxEvent" SET "status" = 'PROCESSING', "attempts" = "attempts" + 1,
      "nextAttemptAt" = (now() AT TIME ZONE 'UTC') + make_interval(secs => ${LEASE_SECONDS})
    WHERE "id" IN (
      SELECT "id" FROM "OutboxEvent"
      WHERE "status" IN ('PENDING', 'PROCESSING') AND "nextAttemptAt" <= (now() AT TIME ZONE 'UTC')
      ORDER BY "createdAt" LIMIT ${BATCH}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING "id", "type", "payload", "attempts"`;

  for (const row of rows) {
    try {
      const handler = map[row.type];
      if (!handler) throw new Error(`Tipo de evento desconhecido: ${row.type}`);
      await handler(row.payload);
      await prisma.outboxEvent.update({ where: { id: row.id }, data: { status: 'DONE', processedAt: new Date(), lastError: null } });
    } catch (error) {
      const failed = row.attempts >= MAX_ATTEMPTS;
      const backoffSeconds = Math.min(600, 2 ** row.attempts);
      await prisma.outboxEvent.update({
        where: { id: row.id },
        data: {
          status: failed ? 'FAILED' : 'PENDING',
          nextAttemptAt: new Date(Date.now() + backoffSeconds * 1000),
          lastError: String(error instanceof Error ? error.message : error).slice(0, 1000),
        },
      }).catch(() => {});
      if (failed) console.error(`[outbox] evento ${row.id} (${row.type}) falhou ${row.attempts}x e foi parado:`, error);
    }
  }
  return rows.length;
}

async function drain(): Promise<void> {
  if (running) { rerun = true; return; }
  running = true;
  try {
    do {
      rerun = false;
      while ((await processOutboxBatch()) === BATCH) { /* lote cheio: continua */ }
    } while (rerun);
  } catch (error) {
    console.error('[outbox] erro ao processar a fila:', error);
  } finally {
    running = false;
  }
}

/** Pede processamento imediato (depois de gravar um evento). Sem processador ativo, não faz nada. */
export function kickOutbox(): void {
  if (started) setImmediate(() => { void drain(); });
}

export function startOutboxProcessor(): void {
  if (started) return;
  started = true;
  timer = setInterval(() => { void drain(); }, POLL_MS);
  timer.unref?.();
  void drain();
}

export function stopOutboxProcessor(): void {
  started = false;
  if (timer) clearInterval(timer);
  timer = null;
}
