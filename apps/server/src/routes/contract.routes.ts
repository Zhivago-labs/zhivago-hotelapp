import type { FastifyInstance } from 'fastify';
import { API_CONTRACT, API_CONTRACT_HEADER, API_CONTRACT_VERSION } from '../lib/api-contract.js';

/**
 * Contrato publicado para os clientes (ver lib/api-contract.ts). Registrado direto na instância
 * raiz (não como plugin encapsulado) para o cabeçalho de versão valer em todas as rotas.
 */
export function registerContract(app: FastifyInstance) {
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header(API_CONTRACT_HEADER, String(API_CONTRACT_VERSION));
    return payload;
  });
  app.get('/contract', async (_request, reply) => {
    reply.header('Cache-Control', 'public, max-age=300');
    return API_CONTRACT;
  });
}
