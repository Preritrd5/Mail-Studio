-- ==============================================================================
-- SNPSUNEXUS MAIL STUDIO - MIGRATION 11: BULK CAMPAIGN EDITING, QUOTA & TIMING
-- ==============================================================================
-- Additive schema migration adding:
-- 1. Campaign status 'paused_daily_limit' + quota/snapshot/content columns
-- 2. Recipient deferred_reason + cancelled counter support
-- 3. Per-attempt timing breakdown columns on email_attempts
-- 4. Persistent sender_quota_state table with strict Admin RLS
-- 5. Upgraded RPCs supporting content snapshots, quota cooldowns, and timing
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. EXTEND CAMPAIGNS TABLE
-- ------------------------------------------------------------------------------
ALTER TABLE public.campaigns
  DROP CONSTRAINT IF EXISTS campaigns_status_check;

ALTER TABLE public.campaigns
  ADD CONSTRAINT campaigns_status_check CHECK (
    status IN (
      'draft',
      'ready',
      'queued',
      'running',
      'paused',
      'paused_daily_limit',
      'needs_review',
      'completed',
      'cancelled',
      'failed'
    )
  );

ALTER TABLE public.campaigns
  ADD COLUMN IF NOT EXISTS html_content TEXT,
  ADD COLUMN IF NOT EXISTS text_content TEXT,
  ADD COLUMN IF NOT EXISTS content_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS snapshot_locked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS pause_reason TEXT,
  ADD COLUMN IF NOT EXISTS quota_blocked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS next_eligible_send_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_count INTEGER NOT NULL DEFAULT 0 CHECK (cancelled_count >= 0);

-- ------------------------------------------------------------------------------
-- 2. EXTEND CAMPAIGN_RECIPIENTS & EMAIL_ATTEMPTS TABLES
-- ------------------------------------------------------------------------------
ALTER TABLE public.campaign_recipients
  ADD COLUMN IF NOT EXISTS deferred_reason TEXT;

ALTER TABLE public.email_attempts
  ADD COLUMN IF NOT EXISTS claim_duration_ms BIGINT,
  ADD COLUMN IF NOT EXISTS render_duration_ms BIGINT,
  ADD COLUMN IF NOT EXISTS smtp_duration_ms BIGINT,
  ADD COLUMN IF NOT EXISTS finalize_duration_ms BIGINT,
  ADD COLUMN IF NOT EXISTS total_duration_ms BIGINT,
  ADD COLUMN IF NOT EXISTS interval_wait_ms BIGINT;

ALTER TABLE public.email_attempts
  DROP CONSTRAINT IF EXISTS email_attempts_claim_duration_nonneg,
  DROP CONSTRAINT IF EXISTS email_attempts_render_duration_nonneg,
  DROP CONSTRAINT IF EXISTS email_attempts_smtp_duration_nonneg,
  DROP CONSTRAINT IF EXISTS email_attempts_finalize_duration_nonneg,
  DROP CONSTRAINT IF EXISTS email_attempts_total_duration_nonneg,
  DROP CONSTRAINT IF EXISTS email_attempts_interval_wait_nonneg;

ALTER TABLE public.email_attempts
  ADD CONSTRAINT email_attempts_claim_duration_nonneg CHECK (claim_duration_ms IS NULL OR claim_duration_ms >= 0),
  ADD CONSTRAINT email_attempts_render_duration_nonneg CHECK (render_duration_ms IS NULL OR render_duration_ms >= 0),
  ADD CONSTRAINT email_attempts_smtp_duration_nonneg CHECK (smtp_duration_ms IS NULL OR smtp_duration_ms >= 0),
  ADD CONSTRAINT email_attempts_finalize_duration_nonneg CHECK (finalize_duration_ms IS NULL OR finalize_duration_ms >= 0),
  ADD CONSTRAINT email_attempts_total_duration_nonneg CHECK (total_duration_ms IS NULL OR total_duration_ms >= 0),
  ADD CONSTRAINT email_attempts_interval_wait_nonneg CHECK (interval_wait_ms IS NULL OR interval_wait_ms >= 0);

CREATE INDEX IF NOT EXISTS idx_email_attempts_campaign_status_completed
  ON public.email_attempts (campaign_id, status, completed_at DESC);

-- ------------------------------------------------------------------------------
-- 3. TABLE: sender_quota_state
-- Purpose: Authoritative sender-level provider quota policy and block state
-- preventing cross-campaign bypass while a daily sending limit is active.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sender_quota_state (
  sender_email TEXT PRIMARY KEY,
  provider_type TEXT NOT NULL DEFAULT 'gmail_standard' CHECK (
    provider_type IN ('gmail_standard', 'google_workspace', 'trial_restricted', 'custom_smtp')
  ),
  daily_limit INTEGER NOT NULL DEFAULT 500 CHECK (daily_limit >= 1),
  window_hours INTEGER NOT NULL DEFAULT 24 CHECK (window_hours >= 1),
  is_quota_blocked BOOLEAN NOT NULL DEFAULT false,
  blocked_reason TEXT,
  last_smtp_response TEXT,
  quota_blocked_at TIMESTAMPTZ,
  next_eligible_send_at TIMESTAMPTZ,
  is_estimated_reset BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.sender_quota_state ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "sender_quota_state_select" ON public.sender_quota_state;
CREATE POLICY "sender_quota_state_select"
  ON public.sender_quota_state FOR SELECT
  TO authenticated
  USING (
    (SELECT public.is_admin((SELECT auth.uid())))
  );

DROP POLICY IF EXISTS "sender_quota_state_write" ON public.sender_quota_state;
CREATE POLICY "sender_quota_state_write"
  ON public.sender_quota_state FOR ALL
  TO authenticated
  USING (
    (SELECT public.is_admin((SELECT auth.uid())))
  )
  WITH CHECK (
    (SELECT public.is_admin((SELECT auth.uid())))
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON public.sender_quota_state TO service_role, authenticated;

-- ------------------------------------------------------------------------------
-- 4. KEEP CAMPAIGN COUNTERS (INCLUDING CANCELLED & UNKNOWN) CONSISTENT
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_campaign_counters()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  target_campaign_id UUID;
BEGIN
  IF TG_OP = 'DELETE' THEN
    target_campaign_id := OLD.campaign_id;
  ELSE
    target_campaign_id := NEW.campaign_id;
  END IF;

  UPDATE public.campaigns
  SET
    total_recipients = (
      SELECT COUNT(*) FROM public.campaign_recipients WHERE campaign_id = target_campaign_id
    ),
    sent_count = (
      SELECT COUNT(*) FROM public.campaign_recipients WHERE campaign_id = target_campaign_id AND status = 'sent'
    ),
    failed_count = (
      SELECT COUNT(*) FROM public.campaign_recipients WHERE campaign_id = target_campaign_id AND status = 'failed'
    ),
    pending_count = (
      SELECT COUNT(*) FROM public.campaign_recipients WHERE campaign_id = target_campaign_id AND status IN ('pending', 'sending')
    ),
    outcome_unknown_count = (
      SELECT COUNT(*) FROM public.campaign_recipients WHERE campaign_id = target_campaign_id AND status = 'outcome_unknown'
    ),
    cancelled_count = (
      SELECT COUNT(*) FROM public.campaign_recipients WHERE campaign_id = target_campaign_id AND status = 'cancelled'
    )
  WHERE id = target_campaign_id;

  RETURN NULL;
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. UPGRADED ATOMIC CLAIM RPC (SKIPS QUOTA-BLOCKED & LOCKS SNAPSHOT ON START)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_next_queue_recipient(p_worker_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_campaign RECORD;
  v_recipient RECORD;
  v_attempt_id UUID;
  v_attempt_number INTEGER;
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_blocked_exists BOOLEAN := false;
BEGIN
  -- Respect global sender-level quota block if cooldown has not expired
  SELECT EXISTS (
    SELECT 1 FROM public.sender_quota_state
    WHERE is_quota_blocked = true
      AND (next_eligible_send_at IS NULL OR next_eligible_send_at > v_now)
  ) INTO v_blocked_exists;

  IF v_blocked_exists THEN
    RETURN jsonb_build_object('has_work', false, 'quota_blocked', true);
  END IF;

  -- 1. Find oldest eligible campaign in FIFO order ('running' or 'queued')
  SELECT * INTO v_campaign
  FROM public.campaigns
  WHERE status IN ('running', 'queued')
    AND campaign_type = 'bulk'
    AND pending_count > 0
  ORDER BY
    CASE WHEN status = 'running' THEN 1 ELSE 2 END,
    created_at ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('has_work', false);
  END IF;

  -- Lock snapshot & transition queued -> running on first claim
  IF v_campaign.status = 'queued' OR v_campaign.snapshot_locked_at IS NULL THEN
    UPDATE public.campaigns
    SET status = 'running',
        started_at = COALESCE(started_at, v_now),
        snapshot_locked_at = COALESCE(snapshot_locked_at, v_now)
    WHERE id = v_campaign.id;

    IF v_campaign.status = 'queued' THEN
      INSERT INTO public.queue_events (campaign_id, worker_id, event_type, event_details)
      VALUES (v_campaign.id, p_worker_id, 'campaign_started', jsonb_build_object('campaign_name', v_campaign.campaign_name));
    END IF;
  END IF;

  -- 2. Claim exactly ONE pending recipient atomically
  SELECT * INTO v_recipient
  FROM public.campaign_recipients
  WHERE campaign_id = v_campaign.id
    AND status = 'pending'
  ORDER BY created_at ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED;

  IF NOT FOUND THEN
    IF v_campaign.pending_count = 0 THEN
      UPDATE public.campaigns
      SET status = 'completed',
          completed_at = COALESCE(completed_at, v_now)
      WHERE id = v_campaign.id;

      INSERT INTO public.queue_events (campaign_id, worker_id, event_type, event_details)
      VALUES (v_campaign.id, p_worker_id, 'campaign_completed', jsonb_build_object('campaign_name', v_campaign.campaign_name));
    END IF;

    RETURN jsonb_build_object('has_work', false);
  END IF;

  -- 3. Calculate attempt number
  SELECT COALESCE(MAX(attempt_number), 0) + 1 INTO v_attempt_number
  FROM public.email_attempts
  WHERE recipient_id = v_recipient.id;

  -- 4. Create new attempt record in 'sending' state
  INSERT INTO public.email_attempts (
    campaign_id,
    recipient_id,
    attempt_number,
    status,
    worker_id,
    started_at
  ) VALUES (
    v_campaign.id,
    v_recipient.id,
    v_attempt_number,
    'sending',
    p_worker_id,
    v_now
  ) RETURNING id INTO v_attempt_id;

  -- 5. Update recipient state to 'sending'
  UPDATE public.campaign_recipients
  SET status = 'sending',
      attempt_count = v_attempt_number,
      claimed_at = v_now,
      claimed_by_worker = p_worker_id,
      updated_at = v_now
  WHERE id = v_recipient.id;

  -- 6. Update global worker state tracking
  UPDATE public.queue_worker_state
  SET worker_status = 'active',
      current_campaign_id = v_campaign.id,
      current_recipient_id = v_recipient.id,
      current_attempt_id = v_attempt_id,
      heartbeat_at = v_now,
      updated_at = v_now
  WHERE id = '00000000-0000-0000-0000-000000000001'::uuid;

  -- 7. Audit event
  INSERT INTO public.queue_events (campaign_id, recipient_id, worker_id, event_type, event_details)
  VALUES (
    v_campaign.id,
    v_recipient.id,
    p_worker_id,
    'recipient_claimed',
    jsonb_build_object('attempt_id', v_attempt_id, 'attempt_number', v_attempt_number, 'recipient_email', v_recipient.recipient_email)
  );

  RETURN jsonb_build_object(
    'has_work', true,
    'campaign', jsonb_build_object(
      'id', v_campaign.id,
      'campaign_name', v_campaign.campaign_name,
      'subject', v_campaign.subject,
      'html_content', v_campaign.html_content,
      'text_content', v_campaign.text_content,
      'content_version', v_campaign.content_version,
      'snapshot_locked_at', COALESCE(v_campaign.snapshot_locked_at, v_now),
      'template_id', v_campaign.template_id,
      'template_version', v_campaign.template_version,
      'template_snapshot', v_campaign.template_snapshot
    ),
    'recipient', jsonb_build_object(
      'id', v_recipient.id,
      'recipient_name', v_recipient.recipient_name,
      'recipient_email', v_recipient.recipient_email
    ),
    'attempt_id', v_attempt_id,
    'attempt_number', v_attempt_number
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_next_queue_recipient(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_next_queue_recipient(TEXT) TO service_role;

COMMIT;
