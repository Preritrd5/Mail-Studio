import { queueRepository } from './queueRepository.js';
import { smtpDispatchCoordinator } from '../services/smtpDispatchCoordinator.js';
import { sendEmailViaSmtp } from '../services/smtpService.js';
import { globalWorkerLock } from './workerLock.js';
import { renderTemplateText, renderTemplateHtml, htmlToPlainTextFallback } from '../services/templateRenderer.js';
import { quotaService } from '../services/quotaService.js';
import { config } from '../config/env.js';

/**
 * Replace placeholders in template text with recipient-specific and contextual data
 * using the centralized template renderer.
 */
export function substituteQueuePlaceholders(templateText, context = {}, isHtml = false) {
  if (!templateText) return '';

  const queueTokens = {
    campaign_name: context.campaign_name || 'Announcement',
    organization_name: 'SNPSUNEXUS',
    brand_name: 'SNPSUNEXUS',
    university_name: 'SNPSUNEXUS',
    system_date: new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }),
    unsubscribe_link: context.unsubscribe_link || '#',
  };

  let prepared = templateText;
  for (const [key, val] of Object.entries(queueTokens)) {
    const regex = new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'gi');
    prepared = prepared.replace(regex, String(val));
  }

  const mergedContext = {
    recipient_name: context.recipient_name || 'Recipient',
    recipient_email: context.recipient_email || '',
    institution_name: 'SNPSUNEXUS',
    designation: context.designation || 'Member',
    activation_link: context.activation_link || 'https://snpsunexus.vercel.app/verify',
    current_year: String(new Date().getFullYear()),
  };

  return isHtml
    ? renderTemplateHtml(prepared, mergedContext, { strict: false })
    : renderTemplateText(prepared, mergedContext, { strict: false });
}

export class QueueService {
  constructor() {
    this.activeStepPromise = null;
  }

  getDefaultAutoWorkerId() {
    return config.isServerless ? 'vercel-auto-dispatcher' : 'api-auto-dispatcher';
  }

  /**
   * Process a single claimed recipient through SMTP and finalize with per-phase timing + quota classification
   */
  async processClaimedRecipient(claim, workerId, meta = {}) {
    const { campaign, recipient, attempt_id: attemptId } = claim;
    const claimDurationMs = Number(meta.claimDurationMs || 0);
    const intervalWaitMs = Number(meta.intervalWaitMs || 5000);

    // 1. Resolve immutable campaign snapshot / stored content
    const renderStartMs = Date.now();
    const snapshot = campaign.template_snapshot && typeof campaign.template_snapshot === 'object'
      ? campaign.template_snapshot
      : {};
    const rawHtml =
      campaign.html_content ||
      snapshot.html_content ||
      `<p>Hello <strong>{{recipient_name}}</strong>,</p><p>Notification from ${campaign.campaign_name}</p>`;
    const rawText =
      campaign.text_content ||
      snapshot.text_content ||
      `Hello {{recipient_name}},\n\nNotification from ${campaign.campaign_name}`;
    const rawSubject = campaign.subject || snapshot.subject || 'Important Notice';

    // 2. Render placeholders
    const context = {
      recipient_name: recipient.recipient_name,
      recipient_email: recipient.recipient_email,
      campaign_name: campaign.campaign_name,
    };

    const finalSubject = substituteQueuePlaceholders(rawSubject, context, false);
    const finalHtml = substituteQueuePlaceholders(rawHtml, context, true);
    const finalText = rawText
      ? substituteQueuePlaceholders(rawText, context, false)
      : htmlToPlainTextFallback(finalHtml);
    const renderDurationMs = Date.now() - renderStartMs;

    // 3. Acquire exclusive SMTP dispatch reservation
    const dispatchLock = await smtpDispatchCoordinator.acquireDispatch('bulk_worker', {
      workerId,
      campaignId: campaign.id,
      recipientId: recipient.id,
      recipientEmail: recipient.recipient_email,
    });

    let smtpResult;
    if (!dispatchLock.success) {
      await new Promise((r) => setTimeout(r, 1000));
      const retryLock = await smtpDispatchCoordinator.acquireDispatch('bulk_worker', {
        workerId,
        campaignId: campaign.id,
        recipientId: recipient.id,
        recipientEmail: recipient.recipient_email,
      });

      if (!retryLock.success) {
        throw new Error(`Failed to acquire SMTP dispatch lock: ${retryLock.reason}`);
      }
    }

    const smtpStartMs = Date.now();
    try {
      smtpResult = await sendEmailViaSmtp({
        to: recipient.recipient_email,
        toName: recipient.recipient_name,
        subject: finalSubject,
        html: finalHtml,
        text: finalText,
      });
    } catch (err) {
      smtpResult = {
        outcomeType: 'outcome_unknown',
        failureReason: err.message,
        messageId: null,
        smtpDurationMs: null,
      };
    } finally {
      smtpDispatchCoordinator.releaseDispatch('bulk_worker');
    }

    const smtpDurationMs =
      smtpResult.outcomeType === 'outcome_unknown'
        ? null
        : typeof smtpResult.smtpDurationMs === 'number'
        ? Math.max(0, Math.round(smtpResult.smtpDurationMs))
        : Math.max(0, Date.now() - smtpStartMs);

    // 4. Handle provider daily sending limit exhaustion cleanly (DO NOT fail remaining recipients!)
    if (smtpResult.outcomeType === 'quota_blocked' || smtpResult.isQuotaLimit) {
      const blockedState = await quotaService.recordQuotaBlock({
        senderEmail: config.gmailUser || 'unconfigured',
        reason: smtpResult.failureReason,
        smtpResponse: smtpResult.rawResponse || smtpResult.failureReason,
      });

      await queueRepository.pauseEligibleCampaignsForQuota({
        triggeringCampaignId: campaign.id,
        triggeringRecipientId: recipient.id,
        attemptId,
        workerId,
        reason: blockedState.blocked_reason,
        nextEligibleSendAt: blockedState.next_eligible_send_at,
        isEstimatedReset: blockedState.is_estimated_reset,
      });

      return {
        attemptId,
        outcome: 'quota_blocked',
        failureReason: blockedState.blocked_reason,
        nextSendAllowedAt: blockedState.next_eligible_send_at,
        quotaState: blockedState,
      };
    }

    // 5. Finalize attempt in database (enforces exact 5-second interval starting right after SMTP ends)
    const finalized = await queueRepository.finalizeAttempt({
      attemptId,
      outcome: smtpResult.outcomeType,
      smtpMessageId: smtpResult.messageId,
      failureReason: smtpResult.failureReason,
      workerId,
      campaignId: campaign.id,
      recipientId: recipient.id,
      timings: {
        claim_duration_ms: claimDurationMs,
        render_duration_ms: renderDurationMs,
        smtp_duration_ms: smtpDurationMs,
        interval_wait_ms: intervalWaitMs,
      },
    });

    return {
      attemptId,
      outcome: smtpResult.outcomeType,
      messageId: smtpResult.messageId,
      failureReason: smtpResult.failureReason,
      nextSendAllowedAt: finalized?.next_send_allowed_at,
      timings: finalized?.timings,
    };
  }

  /**
   * Run a single sequential step atomically:
   * checks active lock -> recovers stale slots -> enforces quota block & 5s cooldown -> claims -> dispatches
   */
  async executeSingleQueueStep(workerId = this.getDefaultAutoWorkerId()) {
    if (this.activeStepPromise) {
      return {
        status: 'in_progress',
        remainingMs: 1000,
        message: 'A sequential recipient transmission is already in progress.',
      };
    }

    const runner = async () => {
      const effectiveWorkerId = workerId || this.getDefaultAutoWorkerId();

      // Check sender-level provider quota block first
      const quota = await quotaService.getSenderQuotaState(config.gmailUser || 'unconfigured');
      if (quota.is_cooldown_active) {
        return {
          status: 'quota_blocked',
          remainingMs: quota.remaining_cooldown_ms || 60000,
          nextEligibleSendAt: quota.next_eligible_send_at,
          message: quota.blocked_reason || 'Daily sending limit reached on authenticated provider.',
          quota,
        };
      }

      const state = await queueRepository.getWorkerState();

      if (state) {
        const heartbeatMs = state.heartbeat_at ? new Date(state.heartbeat_at).getTime() : 0;
        const heartbeatAgeMs = heartbeatMs ? Date.now() - heartbeatMs : Infinity;

        if (state.worker_status === 'active' && heartbeatAgeMs < 30000) {
          return {
            status: 'in_progress',
            remainingMs: 1000,
            message: 'Another sequential recipient transmission is currently in progress.',
          };
        }

        if (state.worker_status === 'active' && heartbeatAgeMs >= 45000) {
          await queueRepository.recoverAbandonedAttempts(effectiveWorkerId, 45000);
          await queueRepository.releaseStepSlot(effectiveWorkerId, 'idle');
        }

        if (state.next_send_allowed_at) {
          const allowedTime = new Date(state.next_send_allowed_at).getTime();
          const remainingMs = allowedTime - Date.now();
          if (remainingMs > 0) {
            return {
              status: 'waiting_interval',
              remainingMs,
              nextSendAllowedAt: state.next_send_allowed_at,
            };
          }
        }

        const reservation = await queueRepository.tryReserveStepSlot(effectiveWorkerId, state.lock_generation);
        if (!reservation.acquired) {
          return {
            status: 'in_progress',
            remainingMs: 1000,
            message: 'Concurrent step claim detected; yielding to active dispatch.',
          };
        }
      }

      let finalizedOrIdle = false;
      try {
        const claimStart = Date.now();
        const claim = await queueRepository.claimNextRecipient(effectiveWorkerId);
        const claimDurationMs = Date.now() - claimStart;

        if (!claim || !claim.has_work) {
          await queueRepository.releaseStepSlot(effectiveWorkerId, 'idle', {
            current_campaign_id: null,
          });
          finalizedOrIdle = true;
          return {
            status: claim?.quota_blocked ? 'quota_blocked' : 'idle',
            message: claim?.quota_blocked ? 'Daily sending limit active.' : 'No queued bulk emails pending.',
          };
        }

        const result = await this.processClaimedRecipient(claim, effectiveWorkerId, {
          claimDurationMs,
          intervalWaitMs: 5000,
        });
        finalizedOrIdle = true;

        if (result.outcome === 'quota_blocked') {
          return {
            status: 'quota_blocked',
            result,
            nextEligibleSendAt: result.nextSendAllowedAt,
            message: result.failureReason,
          };
        }

        return {
          status: 'processed',
          result,
          nextSendAllowedAt: result.nextSendAllowedAt,
          policy: {
            mandatory_interval_seconds: 5,
          },
        };
      } finally {
        if (!finalizedOrIdle) {
          try {
            await queueRepository.releaseStepSlot(effectiveWorkerId, 'waiting_interval', {
              next_send_allowed_at: new Date(Date.now() + 5000).toISOString(),
            });
          } catch {
            // Preserve original exception
          }
        }
      }
    };

    this.activeStepPromise = runner();
    try {
      return await this.activeStepPromise;
    } finally {
      this.activeStepPromise = null;
    }
  }

  /**
   * Health and monitoring status of queue engine strictly from persisted DB state
   */
  async getQueueHealth() {
    const [workerState, quotaState] = await Promise.all([
      queueRepository.getWorkerState(),
      quotaService.getSenderQuotaState(config.gmailUser || 'unconfigured').catch(() => null),
    ]);
    const dispatchState = smtpDispatchCoordinator.getState();

    const assignedWorkerId =
      workerState?.worker_id && workerState.worker_id !== 'unassigned' ? workerState.worker_id : null;

    let isWorkerHealthy = false;
    let isDedicatedWorker = false;
    let secondsSinceHeartbeat = null;

    if (workerState && assignedWorkerId && workerState.heartbeat_at) {
      secondsSinceHeartbeat = Math.floor((Date.now() - new Date(workerState.heartbeat_at).getTime()) / 1000);
      isWorkerHealthy =
        secondsSinceHeartbeat <= 30 &&
        ['active', 'waiting_interval', 'idle', 'paused'].includes(workerState.worker_status);
      isDedicatedWorker = isWorkerHealthy && (assignedWorkerId.startsWith('worker-') || assignedWorkerId.startsWith('local-server-'));
    }

    return {
      healthy: isWorkerHealthy,
      worker_id: assignedWorkerId,
      worker_status: isWorkerHealthy ? workerState.worker_status : 'offline',
      dispatch_mode: isDedicatedWorker
        ? 'dedicated_worker'
        : config.isServerless
        ? 'serverless_auto'
        : 'api_auto',
      auto_dispatch_supported: true,
      background_worker_active: isDedicatedWorker,
      is_persistent_worker: isDedicatedWorker,
      heartbeat_at: assignedWorkerId ? workerState?.heartbeat_at || null : null,
      seconds_since_heartbeat: secondsSinceHeartbeat,
      next_send_allowed_at: workerState?.next_send_allowed_at || null,
      lock_generation: isWorkerHealthy ? (workerState?.lock_generation || null) : null,
      active_workers_count: isWorkerHealthy ? 1 : 0,
      active_campaign_id: workerState?.current_campaign_id || null,
      active_recipient_id: workerState?.current_recipient_id || null,
      quota: quotaState,
      policy: {
        mandatory_interval_seconds: 5,
        concurrency_limit: 1,
        smtp_tls_strict: Boolean(config.gmailUser && config.gmailAppPassword),
      },
      smtp_dispatch: dispatchState,
    };
  }

  async getCampaigns(options) {
    return queueRepository.getCampaigns(options);
  }

  async getCampaignDetails(campaignId) {
    return queueRepository.getCampaignDetails(campaignId);
  }

  async listCampaignRecipients(campaignId, options) {
    return queueRepository.listCampaignRecipients(campaignId, options);
  }

  async getRecipientDetails(campaignId, recipientId) {
    return queueRepository.getRecipientDetails(campaignId, recipientId);
  }

  async addCampaignRecipient(campaignId, payload) {
    return queueRepository.addCampaignRecipient(campaignId, payload);
  }

  async importRecipientsIntoCampaign(campaignId, rawRows, emailCol, nameCol, adminId) {
    return queueRepository.importRecipientsIntoCampaign(campaignId, rawRows, emailCol, nameCol, adminId);
  }

  async deleteOrCancelCampaignRecipients(campaignId, recipientIds, adminId) {
    return queueRepository.deleteOrCancelCampaignRecipients(campaignId, recipientIds, adminId);
  }

  async updateCampaignRecipient(campaignId, recipientId, payload) {
    return queueRepository.updateCampaignRecipient(campaignId, recipientId, payload);
  }

  async retryFailedCampaignRecipients(campaignId, adminId) {
    return queueRepository.retryFailedCampaignRecipients(campaignId, adminId);
  }

  async updateCampaignContent(campaignId, payload) {
    return queueRepository.updateCampaignContent(campaignId, payload);
  }

  async cloneCampaignRevision(campaignId, payload) {
    return queueRepository.cloneCampaignRevision(campaignId, payload);
  }

  async startCampaign(campaignId, adminUserId) {
    const quota = await quotaService.getSenderQuotaState(config.gmailUser || 'unconfigured');
    if (quota.is_cooldown_active) {
      const err = new Error(
        `Daily sending limit reached. Sending can resume after ${new Date(quota.next_eligible_send_at).toLocaleString()}.`
      );
      err.statusCode = 409;
      err.code = 'QUOTA_COOLDOWN_ACTIVE';
      err.details = quota;
      throw err;
    }
    return queueRepository.startCampaign(campaignId, adminUserId);
  }

  async pauseCampaign(campaignId, adminUserId) {
    return queueRepository.pauseCampaign(campaignId, adminUserId);
  }

  async resumeCampaign(campaignId, adminUserId) {
    const quota = await quotaService.getSenderQuotaState(config.gmailUser || 'unconfigured');
    if (quota.is_cooldown_active) {
      const err = new Error(
        `Daily sending limit cooldown is still active until ${new Date(quota.next_eligible_send_at).toLocaleString()}. Resume is locked until then to prevent repeated quota failures.`
      );
      err.statusCode = 409;
      err.code = 'QUOTA_COOLDOWN_ACTIVE';
      err.details = quota;
      throw err;
    }
    if (quota.is_quota_blocked) {
      // Cooldown has expired: perform safe reset before resuming from next pending recipient
      await quotaService.clearQuotaBlock(quota.sender_email);
    }
    return queueRepository.resumeCampaign(campaignId, adminUserId);
  }

  async cancelCampaign(campaignId, adminUserId) {
    return queueRepository.cancelCampaign(campaignId, adminUserId);
  }

  async resolveOutcomeUnknown(params) {
    return queueRepository.resolveOutcomeUnknown(params);
  }
}

export const queueService = new QueueService();
