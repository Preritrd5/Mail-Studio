import crypto from 'node:crypto';
import { supabaseAdmin, createDatabaseError } from '../config/supabase.js';
import { getTemplateById } from '../repositories/templateRepository.js';
import { sanitizeEmailHtml } from '../utils/emailHtmlSanitizer.js';
import { validateBatchRows } from '../services/recipientValidator.js';

function isMissingRpcError(error) {
  return error?.code === 'PGRST202' || String(error?.message || '').includes('Could not find the function');
}

let attemptTimingColumnsMissingUntil = 0;

function isSchemaFallbackError(error) {
  const msg = String(error?.message || '');
  return (
    error?.code === '42703' ||
    error?.code === '42P01' ||
    error?.code === 'PGRST204' ||
    error?.code === 'PGRST205' ||
    error?.code === '23514' ||
    msg.includes('does not exist') ||
    msg.includes('Could not find the') ||
    msg.includes('campaigns_status_check')
  );
}

const EMAIL_SYNTAX_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Normalizes a campaign row cleanly whether Migration 11 columns exist natively
 * or state was mirrored inside template_snapshot for schema backward-compatibility.
 */
export function hydrateCampaignRecord(row) {
  if (!row) return null;
  const snap = row.template_snapshot && typeof row.template_snapshot === 'object' ? row.template_snapshot : null;
  const quotaMeta = snap?.quota_state && typeof snap.quota_state === 'object' ? snap.quota_state : null;

  const rawStatus = row.status;
  const effectiveStatus =
    rawStatus === 'paused' && quotaMeta?.status === 'paused_daily_limit' ? 'paused_daily_limit' : rawStatus;

  return {
    ...row,
    status: effectiveStatus,
    html_content: row.html_content ?? snap?.html_content ?? '',
    text_content: row.text_content ?? snap?.text_content ?? '',
    content_version: row.content_version ?? snap?.content_version ?? 1,
    snapshot_locked_at: row.snapshot_locked_at ?? snap?.snapshot_locked_at ?? null,
    pause_reason: row.pause_reason ?? quotaMeta?.pause_reason ?? null,
    quota_blocked_at: row.quota_blocked_at ?? quotaMeta?.quota_blocked_at ?? null,
    next_eligible_send_at: row.next_eligible_send_at ?? quotaMeta?.next_eligible_send_at ?? null,
    cancelled_count: row.cancelled_count ?? 0,
  };
}

/**
 * QueueRepository
 * Strict Supabase PostgreSQL persistence layer for Sequential Sending Queue,
 * Recipient Management, Campaign Content Editing & Snapshots, Performance Timing,
 * and Provider Quota State.
 */
export class QueueRepository {
  async getWorkerState() {
    const { data, error } = await supabaseAdmin
      .from('queue_worker_state')
      .select('*')
      .eq('id', '00000000-0000-0000-0000-000000000001')
      .maybeSingle();

    if (error) {
      throw createDatabaseError('QueueRepository.getWorkerState', error);
    }

    return data || null;
  }

  async updateWorkerState(fields) {
    const { data, error } = await supabaseAdmin
      .from('queue_worker_state')
      .update({
        ...fields,
        updated_at: new Date().toISOString(),
      })
      .eq('id', '00000000-0000-0000-0000-000000000001')
      .select()
      .single();

    if (error) {
      throw createDatabaseError('QueueRepository.updateWorkerState', error);
    }

    return data;
  }

  async tryReserveStepSlot(workerId, expectedLockGeneration) {
    const nowIso = new Date().toISOString();
    const nextGeneration = Number(expectedLockGeneration || 0) + 1;

    let query = supabaseAdmin
      .from('queue_worker_state')
      .update({
        worker_id: workerId,
        lock_generation: nextGeneration,
        worker_status: 'active',
        heartbeat_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', '00000000-0000-0000-0000-000000000001');

    if (expectedLockGeneration !== null && expectedLockGeneration !== undefined) {
      query = query.eq('lock_generation', expectedLockGeneration);
    }

    const { data, error } = await query.select();
    if (error) {
      throw createDatabaseError('QueueRepository.tryReserveStepSlot', error);
    }

    const updatedRow = Array.isArray(data) ? data[0] : data;
    return updatedRow ? { acquired: true, state: updatedRow } : { acquired: false, state: null };
  }

  async releaseStepSlot(workerId, status = 'idle', extraFields = {}) {
    const nowIso = new Date().toISOString();
    const { data, error } = await supabaseAdmin
      .from('queue_worker_state')
      .update({
        worker_id: workerId,
        worker_status: status,
        current_recipient_id: null,
        current_attempt_id: null,
        heartbeat_at: nowIso,
        updated_at: nowIso,
        ...extraFields,
      })
      .eq('id', '00000000-0000-0000-0000-000000000001')
      .select()
      .maybeSingle();

    if (error) {
      throw createDatabaseError('QueueRepository.releaseStepSlot', error);
    }

    return data || null;
  }

  async hasPendingBulkWork() {
    const { data, error } = await supabaseAdmin
      .from('campaigns')
      .select('id')
      .eq('campaign_type', 'bulk')
      .in('status', ['queued', 'running'])
      .gt('pending_count', 0)
      .limit(1);

    if (error) {
      throw createDatabaseError('QueueRepository.hasPendingBulkWork', error);
    }

    return Array.isArray(data) && data.length > 0;
  }

  /**
   * Recomputes exact campaign recipient counters from campaign_recipients
   * using parallel head counts so even 1,000+ recipients never download large payloads.
   */
  async recalculateCampaignCounters(campaignId) {
    const statuses = ['pending', 'sending', 'sent', 'failed', 'outcome_unknown', 'cancelled'];
    const countsPromise = Promise.all([
      supabaseAdmin
        .from('campaign_recipients')
        .select('id', { count: 'exact', head: true })
        .eq('campaign_id', campaignId),
      ...statuses.map((st) =>
        supabaseAdmin
          .from('campaign_recipients')
          .select('id', { count: 'exact', head: true })
          .eq('campaign_id', campaignId)
          .eq('status', st)
      ),
    ]);

    const results = await countsPromise;
    for (const r of results) {
      if (r.error) {
        throw createDatabaseError('QueueRepository.recalculateCampaignCounters.count', r.error);
      }
    }

    const [totalRes, pendingRes, sendingRes, sentRes, failedRes, unknownRes, cancelledRes] = results;
    const totalCount = totalRes.count || 0;
    const pendingCount = (pendingRes.count || 0) + (sendingRes.count || 0);
    const sentCount = sentRes.count || 0;
    const failedCount = failedRes.count || 0;
    const unknownCount = unknownRes.count || 0;
    const cancelledCount = cancelledRes.count || 0;

    const baseUpdate = {
      total_recipients: totalCount,
      pending_count: pendingCount,
      sent_count: sentCount,
      failed_count: failedCount,
      outcome_unknown_count: unknownCount,
    };

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('campaigns')
      .update({
        ...baseUpdate,
        cancelled_count: cancelledCount,
      })
      .eq('id', campaignId)
      .select('*')
      .maybeSingle();

    if (updErr && isSchemaFallbackError(updErr)) {
      const { data: fallbackUpdated, error: fbErr } = await supabaseAdmin
        .from('campaigns')
        .update(baseUpdate)
        .eq('id', campaignId)
        .select('*')
        .maybeSingle();
      if (fbErr) throw createDatabaseError('QueueRepository.recalculateCampaignCounters.fallback', fbErr);
      return hydrateCampaignRecord(fallbackUpdated);
    }

    if (updErr) {
      throw createDatabaseError('QueueRepository.recalculateCampaignCounters.update', updErr);
    }

    return hydrateCampaignRecord(updated);
  }

  /**
   * Atomically claim the next pending recipient across queued/running bulk campaigns
   */
  async claimNextRecipient(workerId) {
    const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc('claim_next_queue_recipient', {
      p_worker_id: workerId,
    });

    if (!rpcError && rpcData) {
      return rpcData;
    }
    if (rpcError && !isMissingRpcError(rpcError)) {
      throw createDatabaseError('QueueRepository.claimNextRecipient.rpc', rpcError);
    }

    const now = new Date().toISOString();
    const { data: campaigns, error: campErr } = await supabaseAdmin
      .from('campaigns')
      .select('*')
      .in('status', ['running', 'queued'])
      .eq('campaign_type', 'bulk')
      .gt('pending_count', 0)
      .order('created_at', { ascending: true })
      .limit(1);

    if (campErr) {
      throw createDatabaseError('QueueRepository.claimNextRecipient.campaigns', campErr);
    }

    if (!campaigns || campaigns.length === 0) {
      return { has_work: false };
    }

    const campaign = hydrateCampaignRecord(campaigns[0]);
    if (campaign.status === 'queued' || !campaign.snapshot_locked_at) {
      const snap = campaign.template_snapshot && typeof campaign.template_snapshot === 'object'
        ? { ...campaign.template_snapshot, snapshot_locked_at: campaign.template_snapshot.snapshot_locked_at || now }
        : campaign.template_snapshot;

      const campStartUpdate = {
        status: 'running',
        started_at: campaign.started_at || now,
        snapshot_locked_at: campaign.snapshot_locked_at || now,
        template_snapshot: snap,
      };

      const { error: startErr } = await supabaseAdmin
        .from('campaigns')
        .update(campStartUpdate)
        .eq('id', campaign.id);

      if (startErr && isSchemaFallbackError(startErr)) {
        await supabaseAdmin
          .from('campaigns')
          .update({
            status: 'running',
            started_at: campaign.started_at || now,
            template_snapshot: snap,
          })
          .eq('id', campaign.id);
      } else if (startErr) {
        throw createDatabaseError('QueueRepository.claimNextRecipient.startCampaign', startErr);
      }

      if (campaign.status === 'queued') {
        await this.recordEvent(campaign.id, null, workerId, 'campaign_started', {
          campaign_name: campaign.campaign_name,
        });
      }
    }

    const { data: recipients, error: recipErr } = await supabaseAdmin
      .from('campaign_recipients')
      .select('id, recipient_name, recipient_email, attempt_count')
      .eq('campaign_id', campaign.id)
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .limit(1);

    if (recipErr) {
      throw createDatabaseError('QueueRepository.claimNextRecipient.recipients', recipErr);
    }

    if (!recipients || recipients.length === 0) {
      return { has_work: false };
    }

    const recipient = recipients[0];
    const attemptNumber = (recipient.attempt_count || 0) + 1;

    const { data: attempt, error: attErr } = await supabaseAdmin
      .from('email_attempts')
      .insert({
        campaign_id: campaign.id,
        recipient_id: recipient.id,
        attempt_number: attemptNumber,
        status: 'sending',
        worker_id: workerId,
        started_at: now,
      })
      .select('id')
      .single();

    if (attErr) {
      throw createDatabaseError('QueueRepository.claimNextRecipient.attempt', attErr);
    }

    const attemptId = attempt.id;

    // Update recipient & worker state concurrently to cut sequential DB latency in half
    const [claimRes] = await Promise.all([
      supabaseAdmin
        .from('campaign_recipients')
        .update({
          status: 'sending',
          attempt_count: attemptNumber,
          claimed_at: now,
          claimed_by_worker: workerId,
          updated_at: now,
        })
        .eq('id', recipient.id),
      this.updateWorkerState({
        worker_status: 'active',
        current_campaign_id: campaign.id,
        current_recipient_id: recipient.id,
        current_attempt_id: attemptId,
        heartbeat_at: now,
      }),
    ]);

    if (claimRes.error) {
      throw createDatabaseError('QueueRepository.claimNextRecipient.markSending', claimRes.error);
    }

    await this.recordEvent(campaign.id, recipient.id, workerId, 'recipient_claimed', {
      attempt_id: attemptId,
      attempt_number: attemptNumber,
      recipient_email: recipient.recipient_email,
    });

    return {
      has_work: true,
      campaign: {
        id: campaign.id,
        campaign_name: campaign.campaign_name,
        subject: campaign.subject,
        html_content: campaign.html_content,
        text_content: campaign.text_content,
        content_version: campaign.content_version,
        snapshot_locked_at: campaign.snapshot_locked_at || now,
        template_id: campaign.template_id,
        template_version: campaign.template_version,
        template_snapshot: campaign.template_snapshot,
      },
      recipient: {
        id: recipient.id,
        recipient_name: recipient.recipient_name,
        recipient_email: recipient.recipient_email,
      },
      attempt_id: attemptId,
      attempt_number: attemptNumber,
    };
  }

  /**
   * Persist measured per-phase attempt duration cleanly (falls back gracefully if Migration 11 not applied yet).
   */
  async recordAttemptTimings(attemptId, timings = {}) {
    if (!attemptId) return;
    if (Date.now() < attemptTimingColumnsMissingUntil) return;
    const payload = {
      claim_duration_ms: timings.claim_duration_ms ?? null,
      render_duration_ms: timings.render_duration_ms ?? null,
      smtp_duration_ms: timings.smtp_duration_ms ?? null,
      finalize_duration_ms: timings.finalize_duration_ms ?? null,
      total_duration_ms: timings.total_duration_ms ?? null,
      interval_wait_ms: timings.interval_wait_ms ?? null,
    };
    const { error } = await supabaseAdmin.from('email_attempts').update(payload).eq('id', attemptId);
    if (error) {
      if (isSchemaFallbackError(error)) {
        attemptTimingColumnsMissingUntil = Date.now() + 5 * 60 * 1000;
      } else {
        console.warn('[QueueRepository] Failed updating attempt timings:', error.message);
      }
    }
  }

  /**
   * Finalize queue email attempt and persist mandatory 5-second interval starting from SMTP completion.
   */
  async finalizeAttempt({
    attemptId,
    outcome,
    smtpMessageId,
    failureReason,
    workerId,
    campaignId,
    recipientId,
    timings = {},
  }) {
    const finStartMs = Date.now();
    const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc('finalize_queue_attempt', {
      p_attempt_id: attemptId,
      p_outcome: outcome,
      p_smtp_message_id: smtpMessageId || null,
      p_failure_reason: failureReason || null,
      p_worker_id: workerId,
    });

    if (!rpcError && rpcData) {
      const finalizeDurationMs = Date.now() - finStartMs;
      const mergedTimings = {
        ...timings,
        finalize_duration_ms: finalizeDurationMs,
        total_duration_ms:
          (timings.claim_duration_ms || 0) +
          (timings.render_duration_ms || 0) +
          (timings.smtp_duration_ms || 0) +
          finalizeDurationMs,
      };
      await this.recordAttemptTimings(attemptId, mergedTimings);
      return {
        ...rpcData,
        timings: mergedTimings,
      };
    }
    if (rpcError && !isMissingRpcError(rpcError)) {
      throw createDatabaseError('QueueRepository.finalizeAttempt.rpc', rpcError);
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const nextAllowedIso = new Date(now.getTime() + 5000).toISOString();

    const attemptUpdate = {
      status: outcome,
      completed_at: nowIso,
      smtp_message_id: smtpMessageId || null,
      failure_reason: failureReason || null,
    };

    const recipientUpdate = {
      status: outcome,
      sent_at: outcome === 'sent' ? nowIso : undefined,
      failure_reason: failureReason || null,
      deferred_reason: null,
      updated_at: nowIso,
    };
    if (recipientUpdate.sent_at === undefined) delete recipientUpdate.sent_at;

    // Execute attempt + recipient updates in parallel
    const mutations = [];
    if (attemptId) {
      mutations.push(supabaseAdmin.from('email_attempts').update(attemptUpdate).eq('id', attemptId));
    }
    if (recipientId) {
      mutations.push(
        supabaseAdmin
          .from('campaign_recipients')
          .update(recipientUpdate)
          .eq('id', recipientId)
          .then(async (res) => {
            if (res.error && isSchemaFallbackError(res.error)) {
              const { deferred_reason, ...cleanUpd } = recipientUpdate;
              return supabaseAdmin.from('campaign_recipients').update(cleanUpd).eq('id', recipientId);
            }
            return res;
          })
      );
    }

    const mutResults = await Promise.all(mutations);
    for (const mr of mutResults) {
      if (mr.error) {
        throw createDatabaseError('QueueRepository.finalizeAttempt.mutation', mr.error);
      }
    }

    if (campaignId) {
      const updatedCamp = await this.recalculateCampaignCounters(campaignId);
      const pendingCount = updatedCamp?.pending_count || 0;
      const unknownCount = updatedCamp?.outcome_unknown_count || 0;

      let newStatus = null;
      if (outcome === 'outcome_unknown' || unknownCount > 0) {
        newStatus = 'needs_review';
      } else if (pendingCount === 0) {
        newStatus = 'completed';
      }

      if (newStatus && newStatus !== updatedCamp?.status) {
        const campPatch = { status: newStatus };
        if (newStatus === 'completed') campPatch.completed_at = nowIso;
        const { error: campErr } = await supabaseAdmin.from('campaigns').update(campPatch).eq('id', campaignId);
        if (campErr) {
          throw createDatabaseError('QueueRepository.finalizeAttempt.campaignStatus', campErr);
        }
      }
    }

    await this.updateWorkerState({
      worker_status: 'waiting_interval',
      current_recipient_id: null,
      current_attempt_id: null,
      last_attempt_completed_at: nowIso,
      next_send_allowed_at: nextAllowedIso,
      heartbeat_at: nowIso,
    });

    const finalizeDurationMs = Date.now() - finStartMs;
    const totalDurationMs =
      (timings.claim_duration_ms || 0) +
      (timings.render_duration_ms || 0) +
      (timings.smtp_duration_ms || 0) +
      finalizeDurationMs;

    await this.recordAttemptTimings(attemptId, {
      ...timings,
      finalize_duration_ms: finalizeDurationMs,
      total_duration_ms: totalDurationMs,
    });

    const eventType =
      outcome === 'sent'
        ? 'email_accepted_smtp'
        : outcome === 'failed'
        ? 'email_rejected_smtp'
        : 'email_outcome_unknown';

    await this.recordEvent(campaignId, recipientId, workerId, eventType, {
      attempt_id: attemptId,
      smtp_message_id: smtpMessageId,
      failure_reason: failureReason,
      next_send_allowed_at: nextAllowedIso,
      timings: {
        ...timings,
        finalize_duration_ms: finalizeDurationMs,
        total_duration_ms: totalDurationMs,
      },
    });

    return {
      success: true,
      next_send_allowed_at: nextAllowedIso,
      timings: {
        ...timings,
        finalize_duration_ms: finalizeDurationMs,
        total_duration_ms: totalDurationMs,
      },
    };
  }

  /**
   * Handles explicit provider daily sending quota exhaustion cleanly:
   * - Never marks current or remaining pending recipients as 'failed'
   * - Reverts current recipient cleanly back to 'pending' with deferred_reason
   * - Pauses ALL active/queued bulk campaigns into paused_daily_limit cleanly
   * - Releases worker lock cleanly to 'paused'
   */
  async pauseEligibleCampaignsForQuota({
    triggeringCampaignId,
    triggeringRecipientId,
    attemptId,
    workerId,
    reason,
    nextEligibleSendAt,
    isEstimatedReset = true,
  }) {
    const nowIso = new Date().toISOString();

    if (attemptId) {
      await supabaseAdmin
        .from('email_attempts')
        .update({
          status: 'failed',
          completed_at: nowIso,
          failure_reason: `QUOTA_DEFERRED: ${reason}`,
        })
        .eq('id', attemptId);
    }

    if (triggeringRecipientId) {
      const recipPatch = {
        status: 'pending',
        claimed_at: null,
        claimed_by_worker: null,
        failure_reason: null,
        deferred_reason: reason,
        updated_at: nowIso,
      };
      const { error: recErr } = await supabaseAdmin
        .from('campaign_recipients')
        .update(recipPatch)
        .eq('id', triggeringRecipientId);
      if (recErr && isSchemaFallbackError(recErr)) {
        const { deferred_reason, ...cleanPatch } = recipPatch;
        await supabaseAdmin.from('campaign_recipients').update(cleanPatch).eq('id', triggeringRecipientId);
      }
    }

    // Pause triggering + any other running/queued bulk campaigns sharing the sender identity
    const { data: activeCampaigns } = await supabaseAdmin
      .from('campaigns')
      .select('id, template_snapshot')
      .eq('campaign_type', 'bulk')
      .in('status', ['running', 'queued']);

    const idsToPause = Array.from(
      new Set([triggeringCampaignId, ...(activeCampaigns || []).map((c) => c.id)].filter(Boolean))
    );

    for (const campId of idsToPause) {
      const existing = (activeCampaigns || []).find((c) => c.id === campId);
      const snap = existing?.template_snapshot && typeof existing.template_snapshot === 'object'
        ? { ...existing.template_snapshot }
        : {};
      snap.quota_state = {
        status: 'paused_daily_limit',
        pause_reason: reason,
        quota_blocked_at: nowIso,
        next_eligible_send_at: nextEligibleSendAt,
        is_estimated_reset: isEstimatedReset,
      };

      const fullPatch = {
        status: 'paused_daily_limit',
        paused_at: nowIso,
        pause_reason: reason,
        quota_blocked_at: nowIso,
        next_eligible_send_at: nextEligibleSendAt,
        template_snapshot: snap,
      };

      const { error: updErr } = await supabaseAdmin.from('campaigns').update(fullPatch).eq('id', campId);
      if (updErr && isSchemaFallbackError(updErr)) {
        await supabaseAdmin
          .from('campaigns')
          .update({
            status: 'paused',
            paused_at: nowIso,
            template_snapshot: snap,
          })
          .eq('id', campId);
      }

      await this.recalculateCampaignCounters(campId);
      await this.recordEvent(campId, triggeringRecipientId || null, workerId, 'campaign_paused_daily_limit', {
        reason,
        next_eligible_send_at: nextEligibleSendAt,
        is_estimated_reset: isEstimatedReset,
      });
    }

    await this.updateWorkerState({
      worker_status: 'paused',
      current_campaign_id: null,
      current_recipient_id: null,
      current_attempt_id: null,
      last_error: reason,
      last_attempt_completed_at: nowIso,
      next_send_allowed_at: nextEligibleSendAt || new Date(Date.now() + 5000).toISOString(),
      heartbeat_at: nowIso,
    });
  }

  async recoverAbandonedAttempts(workerId, staleThresholdMs = 90000) {
    const cutoffIso = new Date(Date.now() - staleThresholdMs).toISOString();
    const nowIso = new Date().toISOString();

    const { data: sendingRecipients, error: findErr } = await supabaseAdmin
      .from('campaign_recipients')
      .select('id, campaign_id, claimed_at')
      .eq('status', 'sending');

    if (findErr) {
      throw createDatabaseError('QueueRepository.recoverAbandonedAttempts.find', findErr);
    }

    const staleRecipients = (sendingRecipients || []).filter(
      (rec) => rec.claimed_at && rec.claimed_at < cutoffIso
    );

    if (staleRecipients.length === 0) {
      return { recovered_count: 0 };
    }

    let recoveredCount = 0;
    for (const rec of staleRecipients) {
      await supabaseAdmin
        .from('email_attempts')
        .update({
          status: 'outcome_unknown',
          completed_at: nowIso,
          failure_reason: 'Serverless/worker invocation expired before SMTP confirmation.',
        })
        .eq('recipient_id', rec.id)
        .eq('status', 'sending');

      await supabaseAdmin
        .from('campaign_recipients')
        .update({
          status: 'outcome_unknown',
          failure_reason: 'Execution timed out before delivery confirmation was persisted.',
          updated_at: nowIso,
        })
        .eq('id', rec.id);

      const { data: camp } = await supabaseAdmin
        .from('campaigns')
        .select('id, outcome_unknown_count')
        .eq('id', rec.campaign_id)
        .maybeSingle();

      if (camp) {
        await supabaseAdmin
          .from('campaigns')
          .update({
            status: 'needs_review',
            outcome_unknown_count: (camp.outcome_unknown_count || 0) + 1,
          })
          .eq('id', camp.id);
      }

      await this.recordEvent(rec.campaign_id, rec.id, workerId, 'worker_recovered', {
        reason: 'Recovered stale sending attempt after timeout threshold.',
      });
      recoveredCount += 1;
    }

    return { recovered_count: recoveredCount };
  }

  async recordEvent(campaignId, recipientId, workerId, eventType, details = {}, userId = null) {
    const { error } = await supabaseAdmin.from('queue_events').insert({
      campaign_id: campaignId || null,
      recipient_id: recipientId || null,
      worker_id: workerId || 'system',
      event_type: eventType,
      event_details: details,
      created_by: userId || null,
      created_at: new Date().toISOString(),
    });

    if (error) {
      throw createDatabaseError('QueueRepository.recordEvent', error);
    }
  }

  async getCampaigns({ status, page = 1, limit = 20 } = {}) {
    let query = supabaseAdmin
      .from('campaigns')
      .select('*', { count: 'exact' })
      .eq('campaign_type', 'bulk')
      .order('created_at', { ascending: false });

    if (status && status !== 'all') {
      if (status === 'paused_daily_limit') {
        query = query.in('status', ['paused_daily_limit', 'paused']);
      } else {
        query = query.eq('status', status);
      }
    }

    const from = (page - 1) * limit;
    const to = from + limit - 1;
    const { data, count, error } = await query.range(from, to);

    if (error) {
      throw createDatabaseError('QueueRepository.getCampaigns', error);
    }

    let hydrated = (data || []).map(hydrateCampaignRecord);
    if (status === 'paused_daily_limit') {
      hydrated = hydrated.filter((c) => c.status === 'paused_daily_limit');
    }

    return {
      campaigns: hydrated,
      total: typeof count === 'number' ? count : hydrated.length,
      page,
      limit,
    };
  }

  async getCampaignPerformanceMetrics(campaignId) {
    let rows = [];
    let totalAttemptCount = 0;
    let shouldFallback = Date.now() < attemptTimingColumnsMissingUntil;

    if (!shouldFallback) {
      const { data: attempts, count: exactAttemptCount, error } = await supabaseAdmin
        .from('email_attempts')
        .select(
          'status, started_at, completed_at, smtp_duration_ms, total_duration_ms, claim_duration_ms, render_duration_ms, finalize_duration_ms, interval_wait_ms',
          { count: 'exact' }
        )
        .eq('campaign_id', campaignId)
        .in('status', ['sent', 'failed', 'outcome_unknown'])
        .order('completed_at', { ascending: false })
        .limit(200);

      if (error && isSchemaFallbackError(error)) {
        attemptTimingColumnsMissingUntil = Date.now() + 5 * 60 * 1000;
        shouldFallback = true;
      } else if (error) {
        throw createDatabaseError('QueueRepository.getCampaignPerformanceMetrics', error);
      } else {
        rows = attempts || [];
        totalAttemptCount = typeof exactAttemptCount === 'number' ? exactAttemptCount : rows.length;
      }
    }

    if (shouldFallback) {
      const fb = await supabaseAdmin
        .from('email_attempts')
        .select('status, started_at, completed_at', { count: 'exact' })
        .eq('campaign_id', campaignId)
        .in('status', ['sent', 'failed', 'outcome_unknown'])
        .order('completed_at', { ascending: false })
        .limit(200);
      if (fb.error) {
        throw createDatabaseError('QueueRepository.getCampaignPerformanceMetrics.fallback', fb.error);
      }
      rows = fb.data || [];
      totalAttemptCount = typeof fb.count === 'number' ? fb.count : rows.length;
    }

    const validDurations = rows
      .map((a) => {
        if (typeof a.total_duration_ms === 'number' && a.total_duration_ms > 0) return a.total_duration_ms;
        if (a.started_at && a.completed_at) {
          const d = new Date(a.completed_at).getTime() - new Date(a.started_at).getTime();
          return d > 0 ? d : null;
        }
        return null;
      })
      .filter((v) => typeof v === 'number');

    const smtpDurations = rows
      .map((a) => (typeof a.smtp_duration_ms === 'number' && a.smtp_duration_ms > 0 ? a.smtp_duration_ms : null))
      .filter((v) => typeof v === 'number');

    const intervalWaits = rows
      .map((a) => (typeof a.interval_wait_ms === 'number' && a.interval_wait_ms >= 0 ? a.interval_wait_ms : null))
      .filter((v) => typeof v === 'number');

    const avgTotalMs = validDurations.length
      ? Math.round(validDurations.reduce((a, b) => a + b, 0) / validDurations.length)
      : 0;
    const avgSmtpMs = smtpDurations.length
      ? Math.round(smtpDurations.reduce((a, b) => a + b, 0) / smtpDurations.length)
      : avgTotalMs;
    const avgIntervalWaitMs = intervalWaits.length
      ? Math.round(intervalWaits.reduce((a, b) => a + b, 0) / intervalWaits.length)
      : 5000;

    const lastSuccess = rows.find((r) => r.status === 'sent' && r.completed_at);

    return {
      completed_attempts: totalAttemptCount,
      avg_smtp_ms: avgSmtpMs,
      avg_processing_ms: avgTotalMs,
      avg_interval_wait_ms: avgIntervalWaitMs,
      last_successful_at: lastSuccess?.completed_at || null,
    };
  }

  async getCampaignDetails(campaignId) {
    const { data: campaignRaw, error: campErr } = await supabaseAdmin
      .from('campaigns')
      .select('*')
      .eq('id', campaignId)
      .maybeSingle();

    if (campErr) {
      throw createDatabaseError('QueueRepository.getCampaignDetails.campaign', campErr);
    }
    if (!campaignRaw) {
      const err = new Error(`Campaign '${campaignId}' not found.`);
      err.statusCode = 404;
      err.code = 'CAMPAIGN_NOT_FOUND';
      throw err;
    }

    const campaign = hydrateCampaignRecord(campaignRaw);

    const [recRes, evtRes, perfMetrics] = await Promise.all([
      supabaseAdmin
        .from('campaign_recipients')
        .select('*')
        .eq('campaign_id', campaignId)
        .order('created_at', { ascending: true })
        .limit(100),
      supabaseAdmin
        .from('queue_events')
        .select('*')
        .eq('campaign_id', campaignId)
        .order('created_at', { ascending: false })
        .limit(50),
      this.getCampaignPerformanceMetrics(campaignId),
    ]);

    if (recRes.error) {
      throw createDatabaseError('QueueRepository.getCampaignDetails.recipients', recRes.error);
    }
    if (evtRes.error) {
      throw createDatabaseError('QueueRepository.getCampaignDetails.events', evtRes.error);
    }

    const estimatedPerMsgMs = (perfMetrics.avg_processing_ms > 0 ? perfMetrics.avg_processing_ms : 1200) + 5000;
    const estimatedRemainingMs = (campaign.pending_count || 0) * estimatedPerMsgMs;

    return {
      campaign,
      recipients: recRes.data || [],
      events: evtRes.data || [],
      performance: {
        ...perfMetrics,
        estimated_remaining_ms: estimatedRemainingMs,
      },
    };
  }

  /**
   * Paginated, searchable, filterable, sortable Recipient Management query
   */
  async listCampaignRecipients(
    campaignId,
    { page = 1, limit = 25, search = '', status = 'all', sortBy = 'created_at', sortOrder = 'asc' } = {}
  ) {
    const { data: camp } = await supabaseAdmin.from('campaigns').select('id, status').eq('id', campaignId).maybeSingle();
    if (!camp) {
      const err = new Error('Campaign not found.');
      err.statusCode = 404;
      err.code = 'CAMPAIGN_NOT_FOUND';
      throw err;
    }

    const cleanPage = Math.max(1, parseInt(page, 10) || 1);
    const cleanLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 25));
    const allowedSort = new Set([
      'created_at',
      'recipient_name',
      'recipient_email',
      'status',
      'attempt_count',
      'updated_at',
      'sent_at',
    ]);
    const safeSort = allowedSort.has(sortBy) ? sortBy : 'created_at';
    const ascending = String(sortOrder).toLowerCase() !== 'desc';

    let query = supabaseAdmin
      .from('campaign_recipients')
      .select('*', { count: 'exact' })
      .eq('campaign_id', campaignId);

    if (status && status !== 'all') {
      if (status === 'deferred') {
        query = query.eq('status', 'pending');
      } else {
        query = query.eq('status', status);
      }
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      query = query.or(`recipient_name.ilike.%${cleanSearch}%,recipient_email.ilike.%${cleanSearch}%`);
    }

    query = query.order(safeSort, { ascending });
    const from = (cleanPage - 1) * cleanLimit;
    const to = from + cleanLimit - 1;
    const { data, count, error } = await query.range(from, to);

    if (error) {
      throw createDatabaseError('QueueRepository.listCampaignRecipients', error);
    }

    const items = data || [];
    const total = typeof count === 'number' ? count : items.length;
    return {
      recipients: items,
      pagination: {
        page: cleanPage,
        limit: cleanLimit,
        total,
        totalPages: Math.max(1, Math.ceil(total / cleanLimit)),
      },
    };
  }

  async getRecipientDetails(campaignId, recipientId) {
    const [{ data: recipient, error: recErr }, { data: attempts, error: attErr }] = await Promise.all([
      supabaseAdmin
        .from('campaign_recipients')
        .select('*')
        .eq('campaign_id', campaignId)
        .eq('id', recipientId)
        .maybeSingle(),
      supabaseAdmin
        .from('email_attempts')
        .select('*')
        .eq('campaign_id', campaignId)
        .eq('recipient_id', recipientId)
        .order('attempt_number', { ascending: false }),
    ]);

    if (recErr) throw createDatabaseError('QueueRepository.getRecipientDetails.recipient', recErr);
    if (attErr) throw createDatabaseError('QueueRepository.getRecipientDetails.attempts', attErr);

    if (!recipient) {
      const err = new Error('Recipient record not found in this campaign.');
      err.statusCode = 404;
      err.code = 'RECIPIENT_NOT_FOUND';
      throw err;
    }

    return {
      recipient,
      attempts: attempts || [],
    };
  }

  async addCampaignRecipient(campaignId, { recipient_name, recipient_email, adminId }) {
    const cleanName = String(recipient_name || '').trim();
    const cleanEmail = String(recipient_email || '').trim().toLowerCase();

    if (!cleanName || cleanName.length < 2) {
      const err = new Error('Recipient Full Name is required (at least 2 characters).');
      err.statusCode = 400;
      err.code = 'INVALID_RECIPIENT_NAME';
      throw err;
    }
    if (!EMAIL_SYNTAX_REGEX.test(cleanEmail)) {
      const err = new Error('Please enter a valid recipient email address.');
      err.statusCode = 400;
      err.code = 'INVALID_RECIPIENT_EMAIL';
      throw err;
    }

    const { data: camp, error: campErr } = await supabaseAdmin
      .from('campaigns')
      .select('id, status')
      .eq('id', campaignId)
      .maybeSingle();
    if (campErr) throw createDatabaseError('QueueRepository.addCampaignRecipient.camp', campErr);
    if (!camp) {
      const err = new Error('Campaign not found.');
      err.statusCode = 404;
      throw err;
    }
    if (['cancelled', 'completed'].includes(camp.status)) {
      const err = new Error(`Cannot add recipients to a ${camp.status} campaign.`);
      err.statusCode = 409;
      err.code = 'CAMPAIGN_CLOSED';
      throw err;
    }

    const { data: existing } = await supabaseAdmin
      .from('campaign_recipients')
      .select('id')
      .eq('campaign_id', campaignId)
      .ilike('recipient_email', cleanEmail)
      .maybeSingle();

    if (existing) {
      const err = new Error(`Recipient "${cleanEmail}" already exists in this campaign.`);
      err.statusCode = 409;
      err.code = 'DUPLICATE_RECIPIENT';
      throw err;
    }

    const nowIso = new Date().toISOString();
    const { data: inserted, error: insErr } = await supabaseAdmin
      .from('campaign_recipients')
      .insert({
        id: crypto.randomUUID(),
        campaign_id: campaignId,
        recipient_name: cleanName,
        recipient_email: cleanEmail,
        status: 'pending',
        attempt_count: 0,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select('*')
      .single();

    if (insErr) {
      throw createDatabaseError('QueueRepository.addCampaignRecipient.insert', insErr);
    }

    const updatedCampaign = await this.recalculateCampaignCounters(campaignId);
    await this.recordEvent(campaignId, inserted.id, 'admin', 'recipient_added', {
      recipient_name: cleanName,
      recipient_email: cleanEmail,
      added_by: adminId,
    }, adminId);

    return { recipient: inserted, campaign: updatedCampaign };
  }

  /**
   * Edits an eligible unsent ('pending' or 'failed') recipient's Full Name & Email Address.
   * Refuses edits on already 'sent', 'sending', 'outcome_unknown', or 'cancelled' records.
   */
  async updateCampaignRecipient(campaignId, recipientId, { recipient_name, recipient_email, adminId }) {
    const cleanName = String(recipient_name || '').trim();
    const cleanEmail = String(recipient_email || '').trim().toLowerCase();

    if (!cleanName || cleanName.length < 2) {
      const err = new Error('Recipient Full Name is required (at least 2 characters).');
      err.statusCode = 400;
      err.code = 'INVALID_RECIPIENT_NAME';
      throw err;
    }
    if (!EMAIL_SYNTAX_REGEX.test(cleanEmail)) {
      const err = new Error('Please enter a valid recipient email address.');
      err.statusCode = 400;
      err.code = 'INVALID_RECIPIENT_EMAIL';
      throw err;
    }

    const { data: rec, error: recErr } = await supabaseAdmin
      .from('campaign_recipients')
      .select('*')
      .eq('campaign_id', campaignId)
      .eq('id', recipientId)
      .maybeSingle();

    if (recErr) throw createDatabaseError('QueueRepository.updateCampaignRecipient.fetch', recErr);
    if (!rec) {
      const err = new Error('Recipient record not found in this campaign.');
      err.statusCode = 404;
      throw err;
    }
    if (!['pending', 'failed'].includes(rec.status)) {
      const err = new Error(`Cannot edit recipient in "${rec.status}" status. Sent and uncertain audit records are preserved.`);
      err.statusCode = 409;
      err.code = 'RECIPIENT_EDIT_LOCKED';
      throw err;
    }

    const { data: dup } = await supabaseAdmin
      .from('campaign_recipients')
      .select('id')
      .eq('campaign_id', campaignId)
      .ilike('recipient_email', cleanEmail)
      .neq('id', recipientId)
      .maybeSingle();

    if (dup) {
      const err = new Error(`Another recipient in this campaign already uses "${cleanEmail}".`);
      err.statusCode = 409;
      err.code = 'DUPLICATE_RECIPIENT';
      throw err;
    }

    const { data: updatedRec, error: updErr } = await supabaseAdmin
      .from('campaign_recipients')
      .update({
        recipient_name: cleanName,
        recipient_email: cleanEmail,
        updated_at: new Date().toISOString(),
      })
      .eq('id', recipientId)
      .eq('campaign_id', campaignId)
      .select('*')
      .single();

    if (updErr) {
      throw createDatabaseError('QueueRepository.updateCampaignRecipient.update', updErr);
    }

    await this.recordEvent(
      campaignId,
      recipientId,
      'admin',
      'recipient_updated',
      { recipient_name: cleanName, recipient_email: cleanEmail, updated_by: adminId },
      adminId
    );

    const updatedCampaign = await this.recalculateCampaignCounters(campaignId);
    return { recipient: updatedRec, campaign: updatedCampaign };
  }

  /**
   * Requeues all eligible explicitly 'failed' recipients in a campaign back to 'pending'
   * without touching 'sent', 'outcome_unknown', or prior email_attempts audit rows.
   */
  async retryFailedCampaignRecipients(campaignId, adminId) {
    const { data: camp, error: campErr } = await supabaseAdmin
      .from('campaigns')
      .select('*')
      .eq('id', campaignId)
      .maybeSingle();

    if (campErr) throw createDatabaseError('QueueRepository.retryFailed.camp', campErr);
    if (!camp) {
      const err = new Error('Campaign not found.');
      err.statusCode = 404;
      throw err;
    }
    if (camp.status === 'cancelled') {
      const err = new Error('Cannot retry recipients in a cancelled campaign.');
      err.statusCode = 409;
      throw err;
    }

    const { data: failedRows, error: listErr } = await supabaseAdmin
      .from('campaign_recipients')
      .select('id')
      .eq('campaign_id', campaignId)
      .eq('status', 'failed');

    if (listErr) throw createDatabaseError('QueueRepository.retryFailed.list', listErr);
    const targetIds = (failedRows || []).map((r) => r.id);

    if (targetIds.length === 0) {
      return { requeued_count: 0, campaign: hydrateCampaignRecord(camp) };
    }

    const nowIso = new Date().toISOString();
    const { error: updErr } = await supabaseAdmin
      .from('campaign_recipients')
      .update({
        status: 'pending',
        claimed_at: null,
        claimed_by_worker: null,
        failure_reason: null,
        updated_at: nowIso,
      })
      .eq('campaign_id', campaignId)
      .in('id', targetIds);

    if (updErr) throw createDatabaseError('QueueRepository.retryFailed.update', updErr);

    // Preserve running / paused / needs_review, or move completed / failed cleanly back to ready/queued
    if (['completed', 'failed'].includes(camp.status)) {
      await supabaseAdmin
        .from('campaigns')
        .update({ status: 'queued', completed_at: null })
        .eq('id', campaignId);
    }

    const updatedCampaign = await this.recalculateCampaignCounters(campaignId);
    await this.recordEvent(
      campaignId,
      null,
      'admin',
      'failed_recipients_requeued',
      { requeued_count: targetIds.length, actor_id: adminId },
      adminId
    );

    return { requeued_count: targetIds.length, campaign: updatedCampaign };
  }

  async importRecipientsIntoCampaign(campaignId, rawRows, emailCol, nameCol, adminId) {
    const { data: camp, error: campErr } = await supabaseAdmin
      .from('campaigns')
      .select('id, status')
      .eq('id', campaignId)
      .maybeSingle();
    if (campErr) throw createDatabaseError('QueueRepository.importRecipientsIntoCampaign.camp', campErr);
    if (!camp) {
      const err = new Error('Campaign not found.');
      err.statusCode = 404;
      throw err;
    }
    if (['cancelled', 'completed'].includes(camp.status)) {
      const err = new Error(`Cannot import additional recipients into a ${camp.status} campaign.`);
      err.statusCode = 409;
      err.code = 'CAMPAIGN_CLOSED';
      throw err;
    }

    const validated = validateBatchRows(rawRows, emailCol, nameCol);
    const { data: existingRows, error: exErr } = await supabaseAdmin
      .from('campaign_recipients')
      .select('recipient_email')
      .eq('campaign_id', campaignId);
    if (exErr) throw createDatabaseError('QueueRepository.importRecipientsIntoCampaign.existing', exErr);

    const existingSet = new Set(
      (existingRows || []).map((r) => String(r.recipient_email || '').trim().toLowerCase()).filter(Boolean)
    );

    const nowIso = new Date().toISOString();
    const toInsert = [];
    let skippedExistingCount = 0;

    for (const row of validated.rows) {
      if (!['valid', 'warning'].includes(row.validation_status)) continue;
      const norm = row.normalized_email || String(row.recipient_email || '').trim().toLowerCase();
      if (!norm || existingSet.has(norm)) {
        skippedExistingCount += 1;
        continue;
      }
      existingSet.add(norm);
      toInsert.push({
        id: crypto.randomUUID(),
        campaign_id: campaignId,
        recipient_name: row.recipient_name.trim(),
        recipient_email: norm,
        status: 'pending',
        attempt_count: 0,
        created_at: nowIso,
        updated_at: nowIso,
      });
    }

    const CHUNK_SIZE = 500;
    for (let i = 0; i < toInsert.length; i += CHUNK_SIZE) {
      const chunk = toInsert.slice(i, i + CHUNK_SIZE);
      const { error: insErr } = await supabaseAdmin.from('campaign_recipients').insert(chunk);
      if (insErr) throw createDatabaseError('QueueRepository.importRecipientsIntoCampaign.insert', insErr);
    }

    const updatedCampaign = await this.recalculateCampaignCounters(campaignId);
    await this.recordEvent(campaignId, null, 'admin', 'recipients_imported', {
      added_count: toInsert.length,
      skipped_existing_count: skippedExistingCount,
      invalid_or_file_duplicates: validated.summary.invalid_count + validated.summary.duplicate_count,
      imported_by: adminId,
    }, adminId);

    return {
      added_count: toInsert.length,
      skipped_duplicate_count: skippedExistingCount + validated.summary.duplicate_count,
      invalid_count: validated.summary.invalid_count,
      campaign: updatedCampaign,
    };
  }

  /**
   * Deletes eligible unsent pending recipients with 0 attempts in prepared/paused campaigns,
   * or cleanly marks pending recipients 'cancelled' in active/running campaigns.
   * Strictly refuses to remove sent, sending, failed, outcome_unknown, or attempted records.
   */
  async deleteOrCancelCampaignRecipients(campaignId, recipientIds, adminId) {
    if (!Array.isArray(recipientIds) || recipientIds.length === 0) {
      const err = new Error('Provide at least one recipient ID.');
      err.statusCode = 400;
      throw err;
    }

    const { data: camp, error: campErr } = await supabaseAdmin
      .from('campaigns')
      .select('*')
      .eq('id', campaignId)
      .maybeSingle();
    if (campErr) throw createDatabaseError('QueueRepository.deleteOrCancelRecipients.camp', campErr);
    if (!camp) {
      const err = new Error('Campaign not found.');
      err.statusCode = 404;
      throw err;
    }

    const [{ data: targets, error: tarErr }, { data: attempts, error: attErr }] = await Promise.all([
      supabaseAdmin
        .from('campaign_recipients')
        .select('*')
        .eq('campaign_id', campaignId)
        .in('id', recipientIds),
      supabaseAdmin
        .from('email_attempts')
        .select('recipient_id')
        .eq('campaign_id', campaignId)
        .in('recipient_id', recipientIds),
    ]);

    if (tarErr) throw createDatabaseError('QueueRepository.deleteOrCancelRecipients.targets', tarErr);
    if (attErr) throw createDatabaseError('QueueRepository.deleteOrCancelRecipients.attempts', attErr);

    const attemptedIds = new Set((attempts || []).map((a) => a.recipient_id));
    const eligible = [];
    const blocked = [];

    for (const r of targets || []) {
      if (r.status !== 'pending' || (r.attempt_count || 0) > 0 || attemptedIds.has(r.id)) {
        blocked.push({
          id: r.id,
          email: r.recipient_email,
          reason: `Protected status (${r.status}) or existing attempt history (${r.attempt_count || 0}).`,
        });
      } else {
        eligible.push(r);
      }
    }

    if (eligible.length === 0 && blocked.length > 0) {
      const err = new Error(
        `Cannot delete selected recipient(s): historical sent/attempted records are protected (${blocked[0].reason}).`
      );
      err.statusCode = 409;
      err.code = 'RECIPIENT_HISTORY_PROTECTED';
      throw err;
    }

    const eligibleIds = eligible.map((r) => r.id);
    const isCampaignActive = ['running', 'queued'].includes(camp.status);
    let actionTaken = 'deleted';

    if (eligibleIds.length > 0) {
      if (isCampaignActive) {
        actionTaken = 'cancelled';
        const { error: cancelErr } = await supabaseAdmin
          .from('campaign_recipients')
          .update({
            status: 'cancelled',
            failure_reason: 'Removed from active campaign by administrator.',
            updated_at: new Date().toISOString(),
          })
          .eq('campaign_id', campaignId)
          .in('id', eligibleIds);
        if (cancelErr) throw createDatabaseError('QueueRepository.deleteOrCancelRecipients.cancel', cancelErr);
      } else {
        const { error: delErr } = await supabaseAdmin
          .from('campaign_recipients')
          .delete()
          .eq('campaign_id', campaignId)
          .in('id', eligibleIds);
        if (delErr) throw createDatabaseError('QueueRepository.deleteOrCancelRecipients.delete', delErr);
      }
    }

    const updatedCampaign = await this.recalculateCampaignCounters(campaignId);
    await this.recordEvent(campaignId, null, 'admin', `recipients_${actionTaken}`, {
      affected_count: eligibleIds.length,
      blocked_count: blocked.length,
      actor_id: adminId,
    }, adminId);

    return {
      action: actionTaken,
      affected_count: eligibleIds.length,
      blocked,
      campaign: updatedCampaign,
    };
  }

  /**
   * Edits prepared campaign content BEFORE sending starts and maintains an auditable snapshot.
   * Refuses silent edits once any sending attempt has started.
   */
  async updateCampaignContent(
    campaignId,
    { campaign_name, subject, html_content, text_content, template_id, template_version, blocks, adminId }
  ) {
    const { data: campRaw, error: campErr } = await supabaseAdmin
      .from('campaigns')
      .select('*')
      .eq('id', campaignId)
      .maybeSingle();
    if (campErr) throw createDatabaseError('QueueRepository.updateCampaignContent.fetch', campErr);
    if (!campRaw) {
      const err = new Error('Campaign not found.');
      err.statusCode = 404;
      throw err;
    }

    const camp = hydrateCampaignRecord(campRaw);

    const { count: startedAttemptsCount } = await supabaseAdmin
      .from('email_attempts')
      .select('id', { count: 'exact', head: true })
      .eq('campaign_id', campaignId);

    if (
      camp.snapshot_locked_at ||
      camp.status === 'running' ||
      (camp.sent_count || 0) > 0 ||
      (startedAttemptsCount || 0) > 0
    ) {
      const err = new Error(
        'Campaign sending has already started and its message snapshot is locked. Create a new revision campaign for remaining unsent recipients instead.'
      );
      err.statusCode = 409;
      err.code = 'CAMPAIGN_CONTENT_LOCKED';
      throw err;
    }

    const cleanSubject = typeof subject === 'string' ? subject.trim() : camp.subject;
    const rawHtml = typeof html_content === 'string' ? html_content : camp.html_content;
    const sanitizedHtml = rawHtml && rawHtml.trim() ? sanitizeEmailHtml(rawHtml) : '';
    const cleanText = typeof text_content === 'string' ? text_content : camp.text_content;
    const cleanName = typeof campaign_name === 'string' && campaign_name.trim() ? campaign_name.trim() : camp.campaign_name;

    if (!cleanSubject) {
      const err = new Error('Email Subject Line cannot be empty.');
      err.statusCode = 400;
      throw err;
    }
    if (!sanitizedHtml && !cleanText.trim()) {
      const err = new Error('Email HTML or plain-text body cannot be empty.');
      err.statusCode = 400;
      throw err;
    }

    let resolvedTplName = camp.template_snapshot?.name || 'Custom Campaign Message';
    let resolvedTplId = template_id !== undefined ? template_id : camp.template_id;
    let resolvedTplVer = template_version !== undefined ? template_version : camp.template_version;

    if (resolvedTplId) {
      const tpl = await getTemplateById(resolvedTplId);
      if (tpl) {
        resolvedTplName = tpl.name;
        resolvedTplVer = resolvedTplVer || tpl.version || 1;
      }
    }

    const nextContentVersion = Number(camp.content_version || 1) + 1;
    const nowIso = new Date().toISOString();
    const nextSnapshot = {
      ...(camp.template_snapshot && typeof camp.template_snapshot === 'object' ? camp.template_snapshot : {}),
      template_id: resolvedTplId || null,
      version: resolvedTplVer || 1,
      content_version: nextContentVersion,
      name: resolvedTplName,
      subject: cleanSubject,
      html_content: sanitizedHtml,
      text_content: cleanText,
      ...(Array.isArray(blocks) ? { blocks } : {}),
      updated_at: nowIso,
      updated_by: adminId || null,
    };

    const fullPatch = {
      campaign_name: cleanName,
      subject: cleanSubject,
      html_content: sanitizedHtml,
      text_content: cleanText,
      content_version: nextContentVersion,
      template_id: resolvedTplId || null,
      template_version: resolvedTplVer || 1,
      template_snapshot: nextSnapshot,
    };

    let updatedRow;
    const { data, error: updErr } = await supabaseAdmin
      .from('campaigns')
      .update(fullPatch)
      .eq('id', campaignId)
      .select('*')
      .single();

    if (updErr && isSchemaFallbackError(updErr)) {
      const { html_content: _h, text_content: _t, content_version: _cv, ...compatPatch } = fullPatch;
      const fb = await supabaseAdmin.from('campaigns').update(compatPatch).eq('id', campaignId).select('*').single();
      if (fb.error) throw createDatabaseError('QueueRepository.updateCampaignContent.fallback', fb.error);
      updatedRow = fb.data;
    } else if (updErr) {
      throw createDatabaseError('QueueRepository.updateCampaignContent.update', updErr);
    } else {
      updatedRow = data;
    }

    await this.recordEvent(campaignId, null, 'admin', 'campaign_content_updated', {
      content_version: nextContentVersion,
      subject: cleanSubject,
      updated_by: adminId,
    }, adminId);

    return hydrateCampaignRecord(updatedRow);
  }

  /**
   * Creates a clean new campaign revision carrying ONLY remaining unsent 'pending' recipients
   * when an administrator edits content after sending already started on the original campaign.
   */
  async cloneCampaignRevision(
    sourceCampaignId,
    { campaign_name, subject, html_content, text_content, template_id, template_version, adminId }
  ) {
    const { data: sourceRaw, error: srcErr } = await supabaseAdmin
      .from('campaigns')
      .select('*')
      .eq('id', sourceCampaignId)
      .maybeSingle();
    if (srcErr) throw createDatabaseError('QueueRepository.cloneRevision.fetchSource', srcErr);
    if (!sourceRaw) {
      const err = new Error('Source campaign not found.');
      err.statusCode = 404;
      throw err;
    }
    const source = hydrateCampaignRecord(sourceRaw);

    const { data: pendingRows, error: pendErr } = await supabaseAdmin
      .from('campaign_recipients')
      .select('id, recipient_name, recipient_email')
      .eq('campaign_id', sourceCampaignId)
      .eq('status', 'pending')
      .order('created_at', { ascending: true });
    if (pendErr) throw createDatabaseError('QueueRepository.cloneRevision.fetchPending', pendErr);

    if (!pendingRows || pendingRows.length === 0) {
      const err = new Error('No pending unsent recipients remain in this campaign to move into a revision.');
      err.statusCode = 400;
      throw err;
    }

    const nowIso = new Date().toISOString();
    const newId = crypto.randomUUID();
    const cleanSubject = (subject && subject.trim()) || source.subject;
    const cleanHtml = html_content !== undefined ? sanitizeEmailHtml(html_content) : source.html_content;
    const cleanText = text_content !== undefined ? text_content : source.text_content;
    const cleanName = (campaign_name && campaign_name.trim()) || `${source.campaign_name} (Revision)`;

    const newSnapshot = {
      template_id: template_id ?? source.template_id ?? null,
      version: template_version ?? source.template_version ?? 1,
      content_version: 1,
      name: source.template_snapshot?.name || 'Revised Campaign Message',
      subject: cleanSubject,
      html_content: cleanHtml,
      text_content: cleanText,
      parent_campaign_id: sourceCampaignId,
      captured_at: nowIso,
    };

    const { data: created, error: createErr } = await supabaseAdmin
      .from('campaigns')
      .insert({
        id: newId,
        campaign_name: cleanName,
        campaign_type: 'bulk',
        subject: cleanSubject,
        template_id: template_id ?? source.template_id ?? null,
        template_version: template_version ?? source.template_version ?? 1,
        template_snapshot: newSnapshot,
        status: 'ready',
        total_recipients: pendingRows.length,
        sent_count: 0,
        failed_count: 0,
        pending_count: pendingRows.length,
        outcome_unknown_count: 0,
        created_by: adminId || null,
        created_at: nowIso,
      })
      .select('*')
      .single();

    if (createErr) throw createDatabaseError('QueueRepository.cloneRevision.insertCampaign', createErr);

    const newRecipientRows = pendingRows.map((r) => ({
      id: crypto.randomUUID(),
      campaign_id: newId,
      recipient_name: r.recipient_name,
      recipient_email: r.recipient_email,
      status: 'pending',
      attempt_count: 0,
      created_at: nowIso,
      updated_at: nowIso,
    }));

    const CHUNK_SIZE = 500;
    for (let i = 0; i < newRecipientRows.length; i += CHUNK_SIZE) {
      const chunk = newRecipientRows.slice(i, i + CHUNK_SIZE);
      const { error: recErr } = await supabaseAdmin.from('campaign_recipients').insert(chunk);
      if (recErr) throw createDatabaseError('QueueRepository.cloneRevision.insertRecipients', recErr);
    }

    // Cancel moved pending rows in source campaign so recipients never receive duplicates
    await supabaseAdmin
      .from('campaign_recipients')
      .update({
        status: 'cancelled',
        failure_reason: `Moved to revised campaign "${cleanName}".`,
        updated_at: nowIso,
      })
      .eq('campaign_id', sourceCampaignId)
      .eq('status', 'pending');

    await this.recalculateCampaignCounters(sourceCampaignId);
    await this.recordEvent(newId, null, 'admin', 'campaign_revision_created', {
      source_campaign_id: sourceCampaignId,
      recipients_count: pendingRows.length,
      created_by: adminId,
    }, adminId);

    return hydrateCampaignRecord(created);
  }

  /**
   * Validates final content, captures/locks the immutable snapshot, and queues the campaign.
   */
  async startCampaign(campaignId, adminUserId) {
    const { data: rawCamp, error: getErr } = await supabaseAdmin
      .from('campaigns')
      .select('*')
      .eq('id', campaignId)
      .maybeSingle();
    if (getErr) throw createDatabaseError('QueueRepository.startCampaign.fetch', getErr);
    if (!rawCamp) {
      const err = new Error('Campaign not found.');
      err.statusCode = 404;
      throw err;
    }

    const campaign = hydrateCampaignRecord(rawCamp);
    const effectiveSubject = campaign.subject || campaign.template_snapshot?.subject || '';
    const effectiveHtml = campaign.html_content || campaign.template_snapshot?.html_content || '';
    const effectiveText = campaign.text_content || campaign.template_snapshot?.text_content || '';

    if (!effectiveSubject.trim() || (!effectiveHtml.trim() && !effectiveText.trim())) {
      const err = new Error('Campaign must have a valid subject and message content before starting.');
      err.statusCode = 422;
      err.code = 'CAMPAIGN_CONTENT_INCOMPLETE';
      throw err;
    }

    const nowIso = new Date().toISOString();
    const lockedSnapshot = {
      ...(campaign.template_snapshot && typeof campaign.template_snapshot === 'object' ? campaign.template_snapshot : {}),
      subject: effectiveSubject,
      html_content: effectiveHtml,
      text_content: effectiveText,
      content_version: campaign.content_version || 1,
      snapshot_locked_at: campaign.snapshot_locked_at || nowIso,
    };

    const fullPatch = {
      status: 'queued',
      started_at: campaign.started_at || nowIso,
      paused_at: null,
      pause_reason: null,
      snapshot_locked_at: campaign.snapshot_locked_at || nowIso,
      template_snapshot: lockedSnapshot,
    };

    let updated;
    const { data, error: updErr } = await supabaseAdmin
      .from('campaigns')
      .update(fullPatch)
      .eq('id', campaignId)
      .select('*')
      .single();

    if (updErr && isSchemaFallbackError(updErr)) {
      const { pause_reason: _pr, snapshot_locked_at: _sl, ...compatPatch } = fullPatch;
      const fb = await supabaseAdmin.from('campaigns').update(compatPatch).eq('id', campaignId).select('*').single();
      if (fb.error) throw createDatabaseError('QueueRepository.startCampaign.fallback', fb.error);
      updated = fb.data;
    } else if (updErr) {
      throw createDatabaseError('QueueRepository.startCampaign.update', updErr);
    } else {
      updated = data;
    }

    await this.recordEvent(campaignId, null, 'admin', 'campaign_queued', { started_by: adminUserId }, adminUserId);
    return hydrateCampaignRecord(updated);
  }

  async pauseCampaign(campaignId, adminUserId) {
    const { data: campaign, error: getErr } = await supabaseAdmin
      .from('campaigns')
      .select('*')
      .eq('id', campaignId)
      .maybeSingle();
    if (getErr) throw createDatabaseError('QueueRepository.pauseCampaign.fetch', getErr);
    if (!campaign) {
      const err = new Error('Campaign not found.');
      err.statusCode = 404;
      throw err;
    }

    const nowIso = new Date().toISOString();
    const snap = campaign.template_snapshot && typeof campaign.template_snapshot === 'object'
      ? { ...campaign.template_snapshot }
      : {};
    delete snap.quota_state;

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('campaigns')
      .update({
        status: 'paused',
        paused_at: nowIso,
        template_snapshot: snap,
      })
      .eq('id', campaignId)
      .select()
      .single();
    if (updErr) throw createDatabaseError('QueueRepository.pauseCampaign.update', updErr);

    await this.recordEvent(campaignId, null, 'admin', 'campaign_paused', { paused_by: adminUserId }, adminUserId);
    return hydrateCampaignRecord(updated);
  }

  async resumeCampaign(campaignId, adminUserId) {
    const { data: rawCamp, error: getErr } = await supabaseAdmin
      .from('campaigns')
      .select('*')
      .eq('id', campaignId)
      .maybeSingle();
    if (getErr) throw createDatabaseError('QueueRepository.resumeCampaign.fetch', getErr);
    if (!rawCamp) {
      const err = new Error('Campaign not found.');
      err.statusCode = 404;
      throw err;
    }

    const snap = rawCamp.template_snapshot && typeof rawCamp.template_snapshot === 'object'
      ? { ...rawCamp.template_snapshot }
      : {};
    delete snap.quota_state;

    const fullPatch = {
      status: 'queued',
      paused_at: null,
      pause_reason: null,
      quota_blocked_at: null,
      next_eligible_send_at: null,
      template_snapshot: snap,
    };

    let updated;
    const { data, error: updErr } = await supabaseAdmin
      .from('campaigns')
      .update(fullPatch)
      .eq('id', campaignId)
      .select('*')
      .single();

    if (updErr && isSchemaFallbackError(updErr)) {
      const { pause_reason: _p, quota_blocked_at: _q, next_eligible_send_at: _n, ...compatPatch } = fullPatch;
      const fb = await supabaseAdmin.from('campaigns').update(compatPatch).eq('id', campaignId).select('*').single();
      if (fb.error) throw createDatabaseError('QueueRepository.resumeCampaign.fallback', fb.error);
      updated = fb.data;
    } else if (updErr) {
      throw createDatabaseError('QueueRepository.resumeCampaign.update', updErr);
    } else {
      updated = data;
    }

    await this.recordEvent(campaignId, null, 'admin', 'campaign_resumed', { resumed_by: adminUserId }, adminUserId);
    return hydrateCampaignRecord(updated);
  }

  async cancelCampaign(campaignId, adminUserId) {
    const nowIso = new Date().toISOString();
    const { data: campaign, error: getErr } = await supabaseAdmin
      .from('campaigns')
      .select('*')
      .eq('id', campaignId)
      .maybeSingle();
    if (getErr) throw createDatabaseError('QueueRepository.cancelCampaign.fetch', getErr);
    if (!campaign) {
      const err = new Error('Campaign not found.');
      err.statusCode = 404;
      throw err;
    }

    const { error: recErr } = await supabaseAdmin
      .from('campaign_recipients')
      .update({
        status: 'cancelled',
        failure_reason: 'Campaign cancelled by administrator.',
        updated_at: nowIso,
      })
      .eq('campaign_id', campaignId)
      .eq('status', 'pending');
    if (recErr) throw createDatabaseError('QueueRepository.cancelCampaign.recipients', recErr);

    await this.recalculateCampaignCounters(campaignId);

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('campaigns')
      .update({
        status: 'cancelled',
        cancelled_at: nowIso,
        pending_count: 0,
      })
      .eq('id', campaignId)
      .select()
      .single();
    if (updErr) throw createDatabaseError('QueueRepository.cancelCampaign.update', updErr);

    await this.recordEvent(campaignId, null, 'admin', 'campaign_cancelled', { cancelled_by: adminUserId }, adminUserId);
    return hydrateCampaignRecord(updated);
  }

  async resolveOutcomeUnknown({ recipientId, resolution, notes, adminUserId }) {
    if (!['sent', 'failed'].includes(resolution)) {
      throw new Error("Invalid resolution. Must be 'sent' or 'failed'.");
    }

    const nowIso = new Date().toISOString();
    const { data: recipient, error: getErr } = await supabaseAdmin
      .from('campaign_recipients')
      .select('*')
      .eq('id', recipientId)
      .maybeSingle();
    if (getErr) throw createDatabaseError('QueueRepository.resolveOutcomeUnknown.fetch', getErr);
    if (!recipient) {
      const err = new Error('Recipient record not found.');
      err.statusCode = 404;
      throw err;
    }

    const { data: updatedRecip, error: updRecErr } = await supabaseAdmin
      .from('campaign_recipients')
      .update({
        status: resolution,
        resolved_at: nowIso,
        resolved_by: adminUserId,
        resolution_notes: notes || 'Resolved manually by administrator.',
        sent_at: resolution === 'sent' ? nowIso : recipient.sent_at,
        updated_at: nowIso,
      })
      .eq('id', recipientId)
      .select()
      .single();
    if (updRecErr) throw createDatabaseError('QueueRepository.resolveOutcomeUnknown.updateRecipient', updRecErr);

    const updatedCamp = await this.recalculateCampaignCounters(recipient.campaign_id);
    const unknownCount = updatedCamp?.outcome_unknown_count || 0;
    const pendingCount = updatedCamp?.pending_count || 0;

    let newStatus = 'running';
    if (unknownCount > 0) newStatus = 'needs_review';
    else if (pendingCount === 0) newStatus = 'completed';

    const { error: campErr } = await supabaseAdmin
      .from('campaigns')
      .update({ status: newStatus })
      .eq('id', recipient.campaign_id);
    if (campErr) throw createDatabaseError('QueueRepository.resolveOutcomeUnknown.updateCampaign', campErr);

    await this.recordEvent(
      recipient.campaign_id,
      recipientId,
      'admin',
      'outcome_resolved',
      {
        resolved_by: adminUserId,
        resolution,
        notes,
      },
      adminUserId
    );

    return updatedRecip;
  }
}

export const queueRepository = new QueueRepository();
