import type { FastifyInstance } from 'fastify';
import { authenticate } from '../middlewares/authenticate.js';
import {
  createOffer,
  createNegotiationRound,
  getConversationNegotiations,
  acceptOffer,
  rejectOffer,
  withdrawOffer,
  closeDeal,
  undoDeal,
} from '../controllers/offers.controller.js';

export async function offersRoutes(app: FastifyInstance): Promise<void> {
  // Negociação de valor no chat (lib/negotiations.ts)
  app.get('/conversations/:id/negotiations', { preHandler: [authenticate] }, getConversationNegotiations);
  // Limite de propostas por pessoa: sem ele, dava para descobrir o piso sigiloso testando valores.
  app.post('/conversations/:id/negotiations/rounds', { preHandler: [authenticate], config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, createNegotiationRound);
  app.patch('/offers/:id/accept', { preHandler: [authenticate] }, acceptOffer);
  app.patch('/offers/:id/withdraw', { preHandler: [authenticate] }, withdrawOffer);
  // Acordo × fechamento: aceitar valor não encerra o negócio; fechar e desfazer são explícitos.
  app.post('/negotiations/:id/close', { preHandler: [authenticate] }, closeDeal);
  app.post('/negotiations/:id/undo', { preHandler: [authenticate] }, undoDeal);

  // Fluxo antigo (app mobile) — mesmas regras, via proposeRound/respondToRound.
  app.post('/listings/:id/offers', { preHandler: [authenticate] }, createOffer);
  app.patch('/offers/:id/approve', { preHandler: [authenticate] }, acceptOffer);
  app.patch('/offers/:id/reject', { preHandler: [authenticate] }, rejectOffer);
}
