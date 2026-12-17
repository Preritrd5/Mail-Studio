import { Router } from 'express';
import multer from 'multer';
import { requireAdminAuth } from '../middleware/auth.js';
import {
  getQueueStatusHandler,
  getWorkerHealthHandler,
  getQuotaStatusHandler,
  updateQuotaPolicyHandler,
  listQueueCampaignsHandler,
  getCampaignDetailsHandler,
  listCampaignRecipientsHandler,
  getRecipientDetailsHandler,
  addCampaignRecipientHandler,
  importCampaignRecipientsHandler,
  deleteCampaignRecipientsHandler,
  updateCampaignRecipientHandler,
  retryFailedCampaignRecipientsHandler,
  updateCampaignContentHandler,
  previewCampaignContentHandler,
  cloneCampaignRevisionHandler,
  startCampaignHandler,
  pauseCampaignHandler,
  resumeCampaignHandler,
  cancelCampaignHandler,
  resolveOutcomeUnknownHandler,
  executeStepHandler,
} from '../controllers/queueController.js';

export const queueRouter = Router();

const uploadMore = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 1,
  },
});

// All queue endpoints require administrator authentication
queueRouter.use(requireAdminAuth);

// Status, worker health & quota policy
queueRouter.get('/queue', getQueueStatusHandler);
queueRouter.get('/queue/worker/health', getWorkerHealthHandler);
queueRouter.get('/queue/quota', getQuotaStatusHandler);
queueRouter.put('/queue/quota/policy', updateQuotaPolicyHandler);

// Campaign listing & details
queueRouter.get('/queue/campaigns', listQueueCampaignsHandler);
queueRouter.get('/queue/campaigns/:id', getCampaignDetailsHandler);

// Dedicated Campaign Recipient Management endpoints
queueRouter.get('/queue/campaigns/:id/recipients', listCampaignRecipientsHandler);
queueRouter.get('/queue/campaigns/:id/recipients/:recipientId', getRecipientDetailsHandler);
queueRouter.post('/queue/campaigns/:id/recipients', addCampaignRecipientHandler);
queueRouter.post('/queue/campaigns/:id/recipients/import', uploadMore.single('file'), importCampaignRecipientsHandler);
queueRouter.patch('/queue/campaigns/:id/recipients/:recipientId', updateCampaignRecipientHandler);
queueRouter.delete('/queue/campaigns/:id/recipients', deleteCampaignRecipientsHandler);
queueRouter.post('/queue/campaigns/:id/retry-failed', retryFailedCampaignRecipientsHandler);

// Editable Campaign Content & Snapshot Revision endpoints
queueRouter.patch('/queue/campaigns/:id/content', updateCampaignContentHandler);
queueRouter.post('/queue/campaigns/:id/preview', previewCampaignContentHandler);
queueRouter.post('/queue/campaigns/:id/clone-revision', cloneCampaignRevisionHandler);

// Lifecycle controls
queueRouter.post('/queue/campaigns/:id/start', startCampaignHandler);
queueRouter.post('/queue/campaigns/:id/pause', pauseCampaignHandler);
queueRouter.post('/queue/campaigns/:id/resume', resumeCampaignHandler);
queueRouter.post('/queue/campaigns/:id/cancel', cancelCampaignHandler);

// Outcome Unknown resolution
queueRouter.post('/queue/recipients/:id/resolve-outcome', resolveOutcomeUnknownHandler);

// Step execution
queueRouter.post('/queue/step', executeStepHandler);
