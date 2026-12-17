import { queueService } from '../queue/queueService.js';
import { quotaService, PROVIDER_QUOTA_POLICIES } from '../services/quotaService.js';
import { renderTemplateHtml, renderTemplateText, htmlToPlainTextFallback } from '../services/templateRenderer.js';
import { parseSpreadsheet } from '../services/fileParser.js';
import { config } from '../config/env.js';

export async function getQueueStatusHandler(req, res, next) {
  try {
    const [health, campaigns] = await Promise.all([
      queueService.getQueueHealth(),
      queueService.getCampaigns({ page: 1, limit: 20 }),
    ]);

    res.json({
      success: true,
      data: {
        worker: health,
        quota: health.quota,
        active_campaigns: campaigns.campaigns,
        total_campaigns: campaigns.total,
        server_timestamp: new Date().toISOString(),
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function getWorkerHealthHandler(req, res, next) {
  try {
    const health = await queueService.getQueueHealth();
    res.json({
      success: true,
      data: health,
    });
  } catch (err) {
    next(err);
  }
}

export async function getQuotaStatusHandler(req, res, next) {
  try {
    const quota = await quotaService.getSenderQuotaState(config.gmailUser || 'unconfigured');
    res.json({
      success: true,
      data: {
        ...quota,
        available_policies: Object.values(PROVIDER_QUOTA_POLICIES),
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function updateQuotaPolicyHandler(req, res, next) {
  try {
    const { provider_type, daily_limit, window_hours } = req.body || {};
    if (provider_type && !PROVIDER_QUOTA_POLICIES[provider_type]) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_PROVIDER_TYPE', message: 'Unsupported SMTP provider policy type.' },
      });
    }
    const updated = await quotaService.updateQuotaPolicy({
      senderEmail: config.gmailUser || 'unconfigured',
      providerType: provider_type,
      dailyLimit: daily_limit,
      windowHours: window_hours,
    });
    res.json({
      success: true,
      message: 'Sender quota policy updated.',
      data: updated,
    });
  } catch (err) {
    next(err);
  }
}

export async function listQueueCampaignsHandler(req, res, next) {
  try {
    const status = req.query.status || 'all';
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 20;

    const result = await queueService.getCampaigns({ status, page, limit });
    res.json({
      success: true,
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

export async function getCampaignDetailsHandler(req, res, next) {
  try {
    const { id } = req.params;
    const details = await queueService.getCampaignDetails(id);
    res.json({
      success: true,
      data: details,
    });
  } catch (err) {
    next(err);
  }
}

export async function listCampaignRecipientsHandler(req, res, next) {
  try {
    const { id } = req.params;
    const result = await queueService.listCampaignRecipients(id, req.query);
    res.json({
      success: true,
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

export async function getRecipientDetailsHandler(req, res, next) {
  try {
    const { id, recipientId } = req.params;
    const result = await queueService.getRecipientDetails(id, recipientId);
    res.json({
      success: true,
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

export async function addCampaignRecipientHandler(req, res, next) {
  try {
    const { id } = req.params;
    const { recipient_name, recipient_email } = req.body || {};
    const result = await queueService.addCampaignRecipient(id, {
      recipient_name,
      recipient_email,
      adminId: req.user?.id || null,
    });
    res.status(201).json({
      success: true,
      message: 'Recipient added to campaign.',
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

export async function importCampaignRecipientsHandler(req, res, next) {
  try {
    const { id } = req.params;
    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: { code: 'FILE_REQUIRED', message: 'Upload a CSV, XLSX, or XLS spreadsheet containing Full Name and Email Address.' },
      });
    }

    const parsed = parseSpreadsheet(req.file.buffer, req.file.originalname, {
      worksheet_name: req.body?.worksheet_name || null,
      header_row: req.body?.header_row ? parseInt(req.body.header_row, 10) : 1,
      email_column: req.body?.email_column || null,
      name_column: req.body?.name_column || null,
    });

    const emailCol = parsed.mappingConfig.emailColumn;
    const nameCol = parsed.mappingConfig.nameColumn;
    if (!emailCol || !nameCol || emailCol === nameCol) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'COLUMN_MAPPING_REQUIRED',
          message: 'Spreadsheet must contain recognizable Full Name and Email Address columns.',
        },
      });
    }

    const result = await queueService.importRecipientsIntoCampaign(
      id,
      parsed.rawRows,
      emailCol,
      nameCol,
      req.user?.id || null
    );

    res.status(200).json({
      success: true,
      message: `Imported ${result.added_count} new recipient(s).`,
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

export async function deleteCampaignRecipientsHandler(req, res, next) {
  try {
    const { id } = req.params;
    const { recipientIds } = req.body || {};
    const result = await queueService.deleteOrCancelCampaignRecipients(id, recipientIds, req.user?.id || null);
    res.json({
      success: true,
      message: `${result.affected_count} recipient(s) ${result.action}.`,
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

export async function updateCampaignRecipientHandler(req, res, next) {
  try {
    const { id, recipientId } = req.params;
    const { recipient_name, recipient_email } = req.body || {};
    const result = await queueService.updateCampaignRecipient(id, recipientId, {
      recipient_name,
      recipient_email,
      adminId: req.user?.id || null,
    });
    res.json({
      success: true,
      message: 'Campaign recipient updated.',
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

export async function retryFailedCampaignRecipientsHandler(req, res, next) {
  try {
    const { id } = req.params;
    const result = await queueService.retryFailedCampaignRecipients(id, req.user?.id || null);
    res.json({
      success: true,
      message: `${result.requeued_count} failed recipient(s) requeued for sequential dispatch.`,
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

export async function updateCampaignContentHandler(req, res, next) {
  try {
    const { id } = req.params;
    const updated = await queueService.updateCampaignContent(id, {
      ...req.body,
      adminId: req.user?.id || null,
    });
    res.json({
      success: true,
      message: `Campaign content saved (Revision ${updated.content_version || 1}).`,
      data: updated,
    });
  } catch (err) {
    next(err);
  }
}

export async function previewCampaignContentHandler(req, res, next) {
  try {
    const { id } = req.params;
    const details = await queueService.getCampaignDetails(id);
    const campaign = details.campaign;
    const body = req.body || {};

    const draftSubject = typeof body.subject === 'string' ? body.subject : campaign.subject;
    const draftHtml = typeof body.html_content === 'string' ? body.html_content : campaign.html_content;
    const draftText = typeof body.text_content === 'string' ? body.text_content : campaign.text_content;

    const sampleRecipient =
      (body.recipient_id && details.recipients.find((r) => r.id === body.recipient_id)) ||
      details.recipients[0] ||
      null;

    const context = {
      recipient_name: body.recipient_name || sampleRecipient?.recipient_name || 'Sample Recipient',
      recipient_email: body.recipient_email || sampleRecipient?.recipient_email || 'recipient@example.com',
      institution_name: 'SNPSUNEXUS',
      campaign_name: body.campaign_name || campaign.campaign_name,
      current_year: String(new Date().getFullYear()),
      activation_link: 'https://snpsunexus.vercel.app',
    };

    const renderedSubject = renderTemplateText(draftSubject || '', context, { strict: false });
    const renderedHtml = draftHtml ? renderTemplateHtml(draftHtml, context, { strict: false }) : '';
    const renderedText = draftText && draftText.trim()
      ? renderTemplateText(draftText, context, { strict: false })
      : htmlToPlainTextFallback(renderedHtml);

    res.json({
      success: true,
      data: {
        rendered_subject: renderedSubject,
        rendered_html: renderedHtml,
        rendered_text: renderedText,
        preview_recipient: {
          name: context.recipient_name,
          email: context.recipient_email,
          is_real_staged_recipient: Boolean(sampleRecipient && !body.recipient_name),
        },
        sender_identity: {
          name: config.senderName,
          email: config.gmailUser || null,
        },
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function cloneCampaignRevisionHandler(req, res, next) {
  try {
    const { id } = req.params;
    const created = await queueService.cloneCampaignRevision(id, {
      ...req.body,
      adminId: req.user?.id || null,
    });
    res.status(201).json({
      success: true,
      message: `Created revision campaign "${created.campaign_name}" with ${created.pending_count} remaining recipient(s).`,
      data: created,
    });
  } catch (err) {
    next(err);
  }
}

export async function startCampaignHandler(req, res, next) {
  try {
    const { id } = req.params;
    const campaign = await queueService.startCampaign(id, req.user?.id || null);
    res.json({
      success: true,
      message: 'Campaign content snapshot locked and queued for sequential delivery.',
      data: campaign,
    });
  } catch (err) {
    next(err);
  }
}

export async function pauseCampaignHandler(req, res, next) {
  try {
    const { id } = req.params;
    const campaign = await queueService.pauseCampaign(id, req.user?.id || null);
    res.json({
      success: true,
      message: 'Campaign execution paused.',
      data: campaign,
    });
  } catch (err) {
    next(err);
  }
}

export async function resumeCampaignHandler(req, res, next) {
  try {
    const { id } = req.params;
    const campaign = await queueService.resumeCampaign(id, req.user?.id || null);
    res.json({
      success: true,
      message: 'Campaign execution resumed from next unsent recipient.',
      data: campaign,
    });
  } catch (err) {
    next(err);
  }
}

export async function cancelCampaignHandler(req, res, next) {
  try {
    const { id } = req.params;
    const campaign = await queueService.cancelCampaign(id, req.user?.id || null);
    res.json({
      success: true,
      message: 'Campaign execution cancelled.',
      data: campaign,
    });
  } catch (err) {
    next(err);
  }
}

export async function resolveOutcomeUnknownHandler(req, res, next) {
  try {
    const { id } = req.params;
    const { resolution, notes } = req.body;

    if (!resolution || !['sent', 'failed'].includes(resolution)) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_RESOLUTION', message: "Resolution must be either 'sent' or 'failed'." },
      });
    }

    const updated = await queueService.resolveOutcomeUnknown({
      recipientId: id,
      resolution,
      notes,
      adminUserId: req.user?.id || null,
    });

    res.json({
      success: true,
      message: `Recipient marked as '${resolution}'.`,
      data: updated,
    });
  } catch (err) {
    next(err);
  }
}

export async function executeStepHandler(req, res, next) {
  try {
    const workerId = queueService.getDefaultAutoWorkerId();
    const result = await queueService.executeSingleQueueStep(workerId);
    const worker = await queueService.getQueueHealth();
    res.json({
      success: true,
      data: {
        ...result,
        worker,
        server_timestamp: new Date().toISOString(),
      },
    });
  } catch (err) {
    next(err);
  }
}
