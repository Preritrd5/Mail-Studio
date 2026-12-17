import { fetchApiEnvelope, getApiUrl, getAuthHeaders } from './apiConfig';

export interface SenderQuotaState {
  sender_email: string;
  provider_type: 'gmail_standard' | 'google_workspace' | 'trial_restricted' | 'custom_smtp';
  daily_limit: number;
  window_hours: number;
  is_quota_blocked: boolean;
  is_cooldown_active: boolean;
  remaining_cooldown_ms: number;
  blocked_reason?: string | null;
  last_smtp_response?: string | null;
  quota_blocked_at?: string | null;
  next_eligible_send_at?: string | null;
  is_estimated_reset: boolean;
  rolling_window_sent_count: number;
  estimated_remaining_in_window: number;
  policy?: {
    provider_type: string;
    label: string;
    daily_limit: number;
    window_hours: number;
    notes: string;
  };
  available_policies?: Array<{
    provider_type: string;
    label: string;
    daily_limit: number;
    window_hours: number;
    notes: string;
  }>;
}

export interface WorkerHealth {
  healthy: boolean;
  worker_id: string | null;
  worker_status: 'idle' | 'active' | 'waiting_interval' | 'paused' | 'stopping' | 'stopped' | 'failed' | 'offline';
  dispatch_mode?: 'dedicated_worker' | 'serverless_auto' | 'api_auto';
  auto_dispatch_supported?: boolean;
  background_worker_active?: boolean;
  is_persistent_worker?: boolean;
  heartbeat_at: string | null;
  seconds_since_heartbeat: number | null;
  next_send_allowed_at: string | null;
  lock_generation: number | null;
  active_workers_count?: number;
  active_campaign_id: string | null;
  active_recipient_id: string | null;
  quota?: SenderQuotaState | null;
  smtp_dispatch: {
    isBusy: boolean;
    activeChannel: string | null;
    activeContext: any;
    lockAcquiredAt: string | null;
    elapsedMs: number;
  };
  policy?: {
    mandatory_interval_seconds: number;
    concurrency_limit: number;
    smtp_tls_strict: boolean;
  };
}

export interface QueueStepResult {
  status: 'processed' | 'waiting_interval' | 'idle' | 'in_progress' | 'quota_blocked';
  remainingMs?: number;
  nextSendAllowedAt?: string;
  nextEligibleSendAt?: string;
  message?: string;
  result?: {
    attemptId: string;
    outcome: 'sent' | 'failed' | 'outcome_unknown' | 'quota_blocked';
    messageId?: string | null;
    failureReason?: string | null;
    nextSendAllowedAt?: string;
  };
  worker?: WorkerHealth;
  server_timestamp?: string;
}

export interface CampaignPerformanceMetrics {
  completed_attempts: number;
  avg_smtp_ms: number;
  avg_processing_ms: number;
  avg_interval_wait_ms: number;
  last_successful_at: string | null;
  estimated_remaining_ms?: number;
}

export interface QueueCampaign {
  id: string;
  campaign_name: string;
  campaign_type: 'individual' | 'bulk';
  subject: string;
  html_content?: string;
  text_content?: string;
  content_version?: number;
  snapshot_locked_at?: string | null;
  status:
    | 'draft'
    | 'ready'
    | 'queued'
    | 'running'
    | 'paused'
    | 'paused_daily_limit'
    | 'needs_review'
    | 'completed'
    | 'cancelled'
    | 'failed';
  pause_reason?: string | null;
  quota_blocked_at?: string | null;
  next_eligible_send_at?: string | null;
  total_recipients: number;
  sent_count: number;
  failed_count: number;
  pending_count: number;
  outcome_unknown_count?: number;
  cancelled_count?: number;
  template_id?: string | null;
  template_version?: number;
  template_snapshot?: any;
  created_at: string;
  started_at?: string | null;
  paused_at?: string | null;
  completed_at?: string | null;
  cancelled_at?: string | null;
}

export interface QueueRecipient {
  id: string;
  campaign_id: string;
  recipient_name: string;
  recipient_email: string;
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'outcome_unknown' | 'cancelled';
  attempt_count: number;
  claimed_at?: string | null;
  claimed_by_worker?: string | null;
  sent_at?: string | null;
  failure_reason?: string | null;
  deferred_reason?: string | null;
  resolved_at?: string | null;
  resolved_by?: string | null;
  resolution_notes?: string | null;
  created_at: string;
  updated_at?: string;
}

export interface EmailAttemptRecord {
  id: string;
  campaign_id: string;
  recipient_id: string;
  attempt_number: number;
  status: string;
  smtp_message_id?: string | null;
  failure_reason?: string | null;
  worker_id?: string | null;
  started_at: string;
  completed_at?: string | null;
  smtp_duration_ms?: number | null;
  total_duration_ms?: number | null;
  interval_wait_ms?: number | null;
}

export interface QueueEvent {
  id: string;
  campaign_id?: string | null;
  recipient_id?: string | null;
  worker_id?: string | null;
  event_type: string;
  event_details: any;
  created_at: string;
}

export interface QueueStatusResponse {
  worker: WorkerHealth;
  quota?: SenderQuotaState | null;
  active_campaigns: QueueCampaign[];
  total_campaigns: number;
  server_timestamp: string;
}

export const queueService = {
  async getStatus(): Promise<QueueStatusResponse> {
    const res = await fetchApiEnvelope<QueueStatusResponse>('/queue');
    return res.data;
  },

  async getWorkerHealth(): Promise<WorkerHealth> {
    const res = await fetchApiEnvelope<WorkerHealth>('/queue/worker/health');
    return res.data;
  },

  async getQuotaStatus(): Promise<SenderQuotaState> {
    const res = await fetchApiEnvelope<SenderQuotaState>('/queue/quota');
    return res.data;
  },

  async updateQuotaPolicy(payload: {
    provider_type?: SenderQuotaState['provider_type'];
    daily_limit?: number;
    window_hours?: number;
  }): Promise<SenderQuotaState> {
    const res = await fetchApiEnvelope<SenderQuotaState>('/queue/quota/policy', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    return res.data;
  },

  async listCampaigns(status: string = 'all', page: number = 1, limit: number = 20): Promise<{ campaigns: QueueCampaign[]; total: number }> {
    const res = await fetchApiEnvelope<{ campaigns: QueueCampaign[]; total: number }>(
      `/queue/campaigns?status=${encodeURIComponent(status)}&page=${page}&limit=${limit}`
    );
    return res.data;
  },

  async getCampaignDetails(id: string): Promise<{
    campaign: QueueCampaign;
    recipients: QueueRecipient[];
    events: QueueEvent[];
    performance?: CampaignPerformanceMetrics;
  }> {
    const res = await fetchApiEnvelope<{
      campaign: QueueCampaign;
      recipients: QueueRecipient[];
      events: QueueEvent[];
      performance?: CampaignPerformanceMetrics;
    }>(`/queue/campaigns/${id}`);
    return res.data;
  },

  async listCampaignRecipients(
    campaignId: string,
    params?: {
      page?: number;
      limit?: number;
      search?: string;
      status?: string;
      sortBy?: string;
      sortOrder?: 'asc' | 'desc';
    }
  ): Promise<{
    recipients: QueueRecipient[];
    pagination: { page: number; limit: number; total: number; totalPages: number };
  }> {
    const q = new URLSearchParams();
    if (params?.page) q.set('page', String(params.page));
    if (params?.limit) q.set('limit', String(params.limit));
    if (params?.search) q.set('search', params.search);
    if (params?.status && params.status !== 'all') q.set('status', params.status);
    if (params?.sortBy) q.set('sortBy', params.sortBy);
    if (params?.sortOrder) q.set('sortOrder', params.sortOrder);

    const res = await fetchApiEnvelope<{
      recipients: QueueRecipient[];
      pagination: { page: number; limit: number; total: number; totalPages: number };
    }>(`/queue/campaigns/${campaignId}/recipients?${q.toString()}`);
    return res.data;
  },

  async getRecipientDetails(
    campaignId: string,
    recipientId: string
  ): Promise<{ recipient: QueueRecipient; attempts: EmailAttemptRecord[] }> {
    const res = await fetchApiEnvelope<{ recipient: QueueRecipient; attempts: EmailAttemptRecord[] }>(
      `/queue/campaigns/${campaignId}/recipients/${recipientId}`
    );
    return res.data;
  },

  async addCampaignRecipient(
    campaignId: string,
    payload: { recipient_name: string; recipient_email: string }
  ): Promise<{ recipient: QueueRecipient; campaign: QueueCampaign }> {
    const res = await fetchApiEnvelope<{ recipient: QueueRecipient; campaign: QueueCampaign }>(
      `/queue/campaigns/${campaignId}/recipients`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
    return res.data;
  },

  async importCampaignRecipients(
    campaignId: string,
    file: File
  ): Promise<{ added_count: number; skipped_duplicate_count: number; invalid_count: number; campaign: QueueCampaign }> {
    const formData = new FormData();
    formData.append('file', file);
    const authHeaders = await getAuthHeaders();
    const response = await fetch(getApiUrl(`/queue/campaigns/${campaignId}/recipients/import`), {
      method: 'POST',
      headers: authHeaders,
      body: formData,
    });
    const json = await response.json();
    if (!response.ok || !json.success) {
      throw new Error(json?.error?.message || `Import failed (${response.status})`);
    }
    return json.data;
  },

  async deleteCampaignRecipients(
    campaignId: string,
    recipientIds: string[]
  ): Promise<{ action: string; affected_count: number; blocked: any[]; campaign: QueueCampaign }> {
    const res = await fetchApiEnvelope<{ action: string; affected_count: number; blocked: any[]; campaign: QueueCampaign }>(
      `/queue/campaigns/${campaignId}/recipients`,
      {
        method: 'DELETE',
        body: JSON.stringify({ recipientIds }),
      }
    );
    return res.data;
  },

  async updateCampaignRecipient(
    campaignId: string,
    recipientId: string,
    payload: { recipient_name: string; recipient_email: string }
  ): Promise<{ recipient: QueueRecipient; campaign: QueueCampaign }> {
    const res = await fetchApiEnvelope<{ recipient: QueueRecipient; campaign: QueueCampaign }>(
      `/queue/campaigns/${campaignId}/recipients/${recipientId}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    );
    return res.data;
  },

  async retryFailedCampaignRecipients(
    campaignId: string
  ): Promise<{ requeued_count: number; campaign: QueueCampaign }> {
    const res = await fetchApiEnvelope<{ requeued_count: number; campaign: QueueCampaign }>(
      `/queue/campaigns/${campaignId}/retry-failed`,
      { method: 'POST' }
    );
    return res.data;
  },

  async updateCampaignContent(
    campaignId: string,
    payload: {
      campaign_name?: string;
      subject: string;
      html_content: string;
      text_content: string;
      template_id?: string | null;
      template_version?: number | null;
      blocks?: any[];
    }
  ): Promise<QueueCampaign> {
    const res = await fetchApiEnvelope<QueueCampaign>(`/queue/campaigns/${campaignId}/content`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    return res.data;
  },

  async previewCampaignContent(
    campaignId: string,
    payload: {
      campaign_name?: string;
      subject?: string;
      html_content?: string;
      text_content?: string;
      recipient_id?: string;
      recipient_name?: string;
      recipient_email?: string;
    }
  ): Promise<{
    rendered_subject: string;
    rendered_html: string;
    rendered_text: string;
    preview_recipient: { name: string; email: string; is_real_staged_recipient: boolean };
    sender_identity: { name: string; email: string | null };
  }> {
    const res = await fetchApiEnvelope<any>(`/queue/campaigns/${campaignId}/preview`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return res.data;
  },

  async cloneCampaignRevision(
    campaignId: string,
    payload: {
      campaign_name?: string;
      subject?: string;
      html_content?: string;
      text_content?: string;
      template_id?: string | null;
      template_version?: number | null;
    }
  ): Promise<QueueCampaign> {
    const res = await fetchApiEnvelope<QueueCampaign>(`/queue/campaigns/${campaignId}/clone-revision`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return res.data;
  },

  async startCampaign(id: string): Promise<QueueCampaign> {
    const res = await fetchApiEnvelope<QueueCampaign>(`/queue/campaigns/${id}/start`, { method: 'POST' });
    return res.data;
  },

  async pauseCampaign(id: string): Promise<QueueCampaign> {
    const res = await fetchApiEnvelope<QueueCampaign>(`/queue/campaigns/${id}/pause`, { method: 'POST' });
    return res.data;
  },

  async resumeCampaign(id: string): Promise<QueueCampaign> {
    const res = await fetchApiEnvelope<QueueCampaign>(`/queue/campaigns/${id}/resume`, { method: 'POST' });
    return res.data;
  },

  async cancelCampaign(id: string): Promise<QueueCampaign> {
    const res = await fetchApiEnvelope<QueueCampaign>(`/queue/campaigns/${id}/cancel`, { method: 'POST' });
    return res.data;
  },

  async resolveOutcomeUnknown(recipientId: string, resolution: 'sent' | 'failed', notes?: string): Promise<QueueRecipient> {
    const res = await fetchApiEnvelope<QueueRecipient>(`/queue/recipients/${recipientId}/resolve-outcome`, {
      method: 'POST',
      body: JSON.stringify({ resolution, notes }),
    });
    return res.data;
  },

  async executeStep(): Promise<QueueStepResult> {
    const res = await fetchApiEnvelope<QueueStepResult>('/queue/step', { method: 'POST' });
    return res.data;
  },
};
