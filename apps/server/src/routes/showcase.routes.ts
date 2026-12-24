import type { FastifyInstance } from 'fastify';
import { authenticate } from '../middlewares/authenticate.js';
import { requireOrgRole } from '../lib/organizations.js';
import {
  discardShowcaseDraft,
  getShowcaseByUser,
  getShowcaseBySlug,
  getShowcaseEditor,
  getShowcaseStats,
  publishShowcase,
  recordShowcaseEvent,
  saveShowcaseDraft,
  previewShowcase,
  restoreShowcaseVersion,
  createShowcaseCampaign,
  deleteShowcaseCampaign,
  submitShowcaseLead,
} from '../controllers/showcase.controller.js';

export async function showcaseRoutes(app: FastifyInstance): Promise<void> {
  // Painel "Minha vitrine": só OWNER/ADMIN ativo; a empresa vem do vínculo, nunca do navegador.
  const manage = { preHandler: [authenticate, requireOrgRole('OWNER', 'ADMIN')] };
  app.get('/organizations/showcase', manage, getShowcaseEditor);
  app.put('/organizations/showcase/draft', { ...manage, config: { rateLimit: { max: 60, timeWindow: '15 minutes' } } }, saveShowcaseDraft);
  app.post('/organizations/showcase/publish', { ...manage, config: { rateLimit: { max: 30, timeWindow: '15 minutes' } } }, publishShowcase);
  app.post('/organizations/showcase/discard', manage, discardShowcaseDraft);
  app.post('/organizations/showcase/preview', { ...manage, config: { rateLimit: { max: 900, timeWindow: '15 minutes' } } }, previewShowcase);
  app.post('/organizations/showcase/restore', { ...manage, config: { rateLimit: { max: 30, timeWindow: '15 minutes' } } }, restoreShowcaseVersion);
  app.post('/organizations/showcase/campaigns', { ...manage, config: { rateLimit: { max: 60, timeWindow: '15 minutes' } } }, createShowcaseCampaign);
  app.delete('/organizations/showcase/campaigns/:code', manage, deleteShowcaseCampaign);
  app.get('/organizations/showcase/stats', manage, getShowcaseStats);

  // Página pública (só campos públicos) e contadores agregados, com limite por IP.
  app.get('/public/showcases/by-user/:userId', getShowcaseByUser);
  app.get('/public/showcases/:slug', getShowcaseBySlug);
  app.post('/public/showcases/:organizationId/leads', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, submitShowcaseLead);
  app.post('/public/showcases/:organizationId/events/:event', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, recordShowcaseEvent);
}
