import type { FastifyInstance } from 'fastify';
import { authenticate } from '../middlewares/authenticate.js';
import { requireOrgRole } from '../lib/organizations.js';
import {
  getOrganizationLeads,
  getMyLeads,
  assignLeadHandler,
  updateLeadStatusHandler,
  reopenLeadHandler,
  getLeadDetail,
  addInteractionHandler,
  scheduleVisitHandler,
  updateVisitStatusHandler,
  addTaskHandler,
  updateTaskHandler,
  getUnassignedQueue,
  getLeadAssignees,
  getTransferPreview,
  claimLeadHandler,
  bulkAssignHandler,
  autoDistributeHandler,
  registerLeadHandler,
  recordChannelIntentHandler,
} from '../controllers/leads.controller.js';
import {
  listExternalContacts,
  createExternalContact,
  updateExternalContact,
  previewExternalContactLink,
  confirmExternalContactLink,
} from '../controllers/external-contacts.controller.js';

export async function leadsRoutes(app: FastifyInstance): Promise<void> {
  const manage = { preHandler: [authenticate, requireOrgRole('OWNER', 'ADMIN', 'MANAGER')] };

  // Carteira com escopo por papel (Kanban) — mesmos filtros de Contatos.
  app.get('/leads/workspace', { preHandler: [authenticate] }, getOrganizationLeads);
  // GET /leads — visão ampla (OWNER/ADMIN/MANAGER/ASSISTANT)
  app.get('/leads', { preHandler: [authenticate, requireOrgRole('OWNER', 'ADMIN', 'MANAGER', 'ASSISTANT')] }, getOrganizationLeads);
  app.get('/leads/mine', { preHandler: [authenticate] }, getMyLeads);

  // Fila "Sem responsável" (gestão e corretores veem; assistente lê) e responsáveis elegíveis.
  app.get('/leads/queue', { preHandler: [authenticate] }, getUnassignedQueue);
  app.get('/leads/assignees', { preHandler: [authenticate] }, getLeadAssignees);

  // Registro de entrada pela equipe e intenção por canal externo (cliente logado).
  // Busca de conta por e-mail/telefone: limite por pessoa (a chave do limite é o usuário logado).
  const lookupLimit = { rateLimit: { max: 60, timeWindow: '1 hour' } };
  app.post('/leads', { preHandler: [authenticate], config: lookupLimit }, registerLeadHandler);
  app.post('/leads/intent', { preHandler: [authenticate], config: { rateLimit: { max: 30, timeWindow: '15 minutes' } } }, recordChannelIntentHandler);
  app.post('/leads/bulk-assign', manage, bulkAssignHandler);
  app.post('/leads/auto-distribute', manage, autoDistributeHandler);

  // Atribuição / transferência (motivo obrigatório ao trocar) / assumir da fila.
  app.patch('/leads/:id/assign', manage, assignLeadHandler);
  app.get('/leads/:id/transfer-preview', manage, getTransferPreview);
  // Pegar da fila: qualquer membro elegível para receber leads (corretor incluído).
  app.post('/leads/:id/claim', { preHandler: [authenticate] }, claimLeadHandler);

  // Etapa (LOST exige motivo; sair de WON/LOST só por /reopen).
  app.patch('/leads/:id/status', { preHandler: [authenticate] }, updateLeadStatusHandler);
  app.post('/leads/:id/reopen', { preHandler: [authenticate] }, reopenLeadHandler);

  app.get('/leads/:id', { preHandler: [authenticate] }, getLeadDetail);
  app.post('/leads/:id/interactions', { preHandler: [authenticate] }, addInteractionHandler);
  app.post('/leads/:id/visits', { preHandler: [authenticate] }, scheduleVisitHandler);
  app.patch('/visits/:id/status', { preHandler: [authenticate] }, updateVisitStatusHandler);
  app.post('/leads/:id/tasks', { preHandler: [authenticate] }, addTaskHandler);
  app.patch('/tasks/:id', { preHandler: [authenticate] }, updateTaskHandler);

  // Contatos de fora do site: sem conta nem imóvel; vínculo com uma conta em dois passos (procurar → confirmar).
  app.get('/external-contacts', { preHandler: [authenticate] }, listExternalContacts);
  app.post('/external-contacts', { preHandler: [authenticate] }, createExternalContact);
  app.patch('/external-contacts/:id', { preHandler: [authenticate] }, updateExternalContact);
  app.post('/external-contacts/:id/link-preview', { preHandler: [authenticate], config: lookupLimit }, previewExternalContactLink);
  app.post('/external-contacts/:id/link', { preHandler: [authenticate], config: lookupLimit }, confirmExternalContactLink);
}
