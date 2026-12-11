import type { FastifyInstance } from 'fastify';
import { authenticate } from '../middlewares/authenticate.js';
import {
  listInterestForms,
  createInterestForm,
  cancelInterestForm,
  getPublicInterestForm,
  submitPublicInterestForm,
} from '../controllers/interest-forms.controller.js';

export async function interestFormsRoutes(app: FastifyInstance): Promise<void> {
  // Equipe da imobiliária.
  app.get('/interest-forms', { preHandler: [authenticate] }, listInterestForms);
  app.post('/interest-forms', { preHandler: [authenticate], config: { rateLimit: { max: 60, timeWindow: '15 minutes' } } }, createInterestForm);
  app.post('/interest-forms/:id/cancel', { preHandler: [authenticate] }, cancelInterestForm);

  // Cliente, sem login: só o token do link. Limites por IP mais apertados no envio.
  app.get('/public/interest-forms/:token', { config: { rateLimit: { max: 60, timeWindow: '15 minutes' } } }, getPublicInterestForm);
  app.post('/public/interest-forms/:token', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, submitPublicInterestForm);
}
