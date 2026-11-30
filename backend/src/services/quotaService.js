import { config } from '../config/env.js';
import { supabaseAdmin } from '../config/supabase.js';

export const PROVIDER_QUOTA_POLICIES = Object.freeze({
  gmail_standard: {
    provider_type: 'gmail_standard',
    label: 'Standard Gmail (@gmail.com)',
    daily_limit: 500,
    window_hours: 24,
    notes: 'Rolling 24-hour recipient/message limit (~500/day on free @gmail.com accounts; actual limit is enforced dynamically by Gmail).',
  },
  google_workspace: {
    provider_type: 'google_workspace',
    label: 'Google Workspace',
    daily_limit: 2000,
    window_hours: 24,
    notes: 'Rolling 24-hour Google Workspace user sending limit (~2,000/day; trial/new Workspace domains may be lower until billing/history settles).',
  },
  trial_restricted: {
    provider_type: 'trial_restricted',
    label: 'Trial / Restricted Account',
    daily_limit: 100,
    window_hours: 24,
    notes: 'Conservative rolling 24-hour limit for newly created, unverified, or trial Google/SMTP accounts.',
  },
  custom_smtp: {
    provider_type: 'custom_smtp',
    label: 'Custom SMTP Provider',
    daily_limit: 1000,
    window_hours: 24,
    notes: 'Configurable rolling 24-hour policy based on your authenticated SMTP provider plan.',
  },
});

const APP_SETTING_QUOTA_KEY = 'sender_quota_state';

function detectDefaultProviderType(senderEmail) {
  const configured = String(process.env.SMTP_PROVIDER_TYPE || '').trim().toLowerCase();
  if (configured && PROVIDER_QUOTA_POLICIES[configured]) {
    return configured;
  }
  const email = String(senderEmail || '').trim().toLowerCase();
  if (!email) return 'gmail_standard';
  if (email.endsWith('@gmail.com') || email.endsWith('@googlemail.com')) {
    return 'gmail_standard';
  }
  return 'google_workspace';
}

function getDefaultPolicyForSender(senderEmail) {
  const providerType = detectDefaultProviderType(senderEmail);
  const base = PROVIDER_QUOTA_POLICIES[providerType] || PROVIDER_QUOTA_POLICIES.gmail_standard;
  const envLimit = parseInt(process.env.SMTP_DAILY_LIMIT || '', 10);
  return {
    sender_email: senderEmail || 'unconfigured',
    provider_type: base.provider_type,
    daily_limit: Number.isFinite(envLimit) && envLimit > 0 ? envLimit : base.daily_limit,
    window_hours: base.window_hours,
    is_quota_blocked: false,
    blocked_reason: null,
    last_smtp_response: null,
    quota_blocked_at: null,
    next_eligible_send_at: null,
    is_estimated_reset: true,
    updated_at: new Date().toISOString(),
  };
}

function isMissingTableOrColumnError(error) {
  const msg = String(error?.message || '');
  return (
    error?.code === 'PGRST205' ||
    error?.code === 'PGRST204' ||
    msg.includes('Could not find the table') ||
    msg.includes('Could not find the')
  );
}

/**
 * Classifies an SMTP error precisely into provider-aware failure categories
 * instead of treating all 4xx/5xx errors as quota blocks or permanent failures.
 */
export function classifySmtpError(err) {
  const rawMessage = String(err?.response || err?.message || err || '').trim();
  const code = String(err?.responseCode || '').trim();
  const combined = `${code} ${rawMessage}`.trim();

  if (
    /5\.4\.5|daily\s+(?:user\s+)?sending\s+(?:quota|limit)|daily\s+quota\s+exceeded|too\s+many\s+emails\s+per\s+day|reached\s+a\s+limit\s+for\s+sending\s+mail|24[-\s]?hour\s+sending\s+limit/i.test(
      combined
    )
  ) {
    return {
      category: 'daily_quota_exceeded',
      outcomeType: 'quota_blocked',
      isQuotaLimit: true,
      retryableLater: true,
      reason: rawMessage || 'Provider daily sending quota exceeded.',
    };
  }

  if (
    /timeout|ECONNRESET|ETIMEDOUT|EPIPE|socket\s+hang\s+up|connection\s+closed|closed\s+unexpectedly/i.test(
      combined
    )
  ) {
    return {
      category: 'network_timeout',
      outcomeType: 'outcome_unknown',
      isQuotaLimit: false,
      retryableLater: false,
      reason: `Connection dropped during SMTP handshake or DATA transmission: ${rawMessage}`,
    };
  }

  if (
    /535|534|5\.7\.8|5\.7\.14|invalid\s+credentials|username\s+and\s+password\s+not\s+accepted|application-specific\s+password/i.test(
      combined
    )
  ) {
    return {
      category: 'auth_failure',
      outcomeType: 'failed',
      isQuotaLimit: false,
      retryableLater: false,
      reason: rawMessage || 'SMTP authentication failed.',
    };
  }

  if (
    /5\.1\.1|5\.1\.0|5\.1\.2|5\.2\.1|5\.2\.2|user\s+unknown|no\s+such\s+user|mailbox\s+unavailable|mailbox\s+not\s+found|does\s+not\s+exist|recipient\s+address\s+rejected/i.test(
      combined
    )
  ) {
    return {
      category: 'recipient_rejection',
      outcomeType: 'failed',
      isQuotaLimit: false,
      retryableLater: false,
      reason: rawMessage || 'Recipient address rejected by destination mail server.',
    };
  }

  if (/^(421|450|451)\b|4\.7\.0|try\s+again\s+later|temporarily\s+deferred|too\s+many\s+connections|rate\s+limit/i.test(combined)) {
    return {
      category: 'temporary_rate_limit',
      outcomeType: 'failed',
      isQuotaLimit: false,
      retryableLater: true,
      reason: rawMessage || 'Temporary provider rate limit.',
    };
  }

  return {
    category: 'permanent_failure',
    outcomeType: 'failed',
    isQuotaLimit: false,
    retryableLater: false,
    reason: rawMessage || 'Explicit SMTP rejection.',
  };
}

/**
 * Estimates the next eligible send time over a rolling 24h window.
 * Never assumes an arbitrary midnight reset: uses the earliest sent message inside the
 * rolling window (+5 minutes buffer) if available, otherwise estimates blockTime + windowHours.
 */
export async function estimateRollingNextEligibleTime(senderEmail, windowHours = 24, explicitRetryAfterSeconds = null) {
  const now = Date.now();
  if (explicitRetryAfterSeconds && Number(explicitRetryAfterSeconds) > 0) {
    return {
      nextEligibleIso: new Date(now + Number(explicitRetryAfterSeconds) * 1000).toISOString(),
      isEstimated: false,
    };
  }

  const windowStartIso = new Date(now - windowHours * 3600 * 1000).toISOString();
  try {
    const { data: earliest } = await supabaseAdmin
      .from('campaign_recipients')
      .select('sent_at')
      .eq('status', 'sent')
      .gte('sent_at', windowStartIso)
      .order('sent_at', { ascending: true })
      .limit(1)
      .maybeSingle();

    if (earliest?.sent_at) {
      const oldestMs = new Date(earliest.sent_at).getTime();
      const rollingReleaseMs = oldestMs + windowHours * 3600 * 1000 + 5 * 60 * 1000;
      if (rollingReleaseMs > now + 60 * 1000) {
        return {
          nextEligibleIso: new Date(rollingReleaseMs).toISOString(),
          isEstimated: true,
        };
      }
    }
  } catch {
    // Fallback to windowHours estimate below
  }

  // Conservative rolling cooldown fallback (explicitly marked as estimated)
  const fallbackHours = Number(process.env.SMTP_QUOTA_COOLDOWN_HOURS || windowHours || 24);
  return {
    nextEligibleIso: new Date(now + Math.max(1, fallbackHours) * 3600 * 1000).toISOString(),
    isEstimated: true,
  };
}

class QuotaService {
  async getSenderQuotaState(senderEmail = config.gmailUser || 'unconfigured') {
    const normalizedSender = String(senderEmail || 'unconfigured').trim().toLowerCase() || 'unconfigured';
    const defaults = getDefaultPolicyForSender(normalizedSender);

    // 1. Try dedicated sender_quota_state table first
    const { data: row, error } = await supabaseAdmin
      .from('sender_quota_state')
      .select('*')
      .eq('sender_email', normalizedSender)
      .maybeSingle();

    let state = null;
    if (!error && row) {
      state = row;
    } else if (error && isMissingTableOrColumnError(error)) {
      // Fallback safely to app_settings JSONB when migration 11 has not yet been executed
      const { data: setting } = await supabaseAdmin
        .from('app_settings')
        .select('setting_value')
        .eq('setting_key', `${APP_SETTING_QUOTA_KEY}:${normalizedSender}`)
        .maybeSingle();
      if (setting?.setting_value) {
        state = setting.setting_value;
      }
    }

    const merged = {
      ...defaults,
      ...(state || {}),
      sender_email: normalizedSender,
    };

    // Count recent rolling window accepted emails from DB
    let rollingSentCount = 0;
    try {
      const windowStartIso = new Date(Date.now() - (merged.window_hours || 24) * 3600 * 1000).toISOString();
      const { count } = await supabaseAdmin
        .from('campaign_recipients')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'sent')
        .gte('sent_at', windowStartIso);
      rollingSentCount = typeof count === 'number' ? count : 0;
    } catch {
      rollingSentCount = 0;
    }

    const nowMs = Date.now();
    const nextMs = merged.next_eligible_send_at ? new Date(merged.next_eligible_send_at).getTime() : 0;
    const isCooldownActive = Boolean(merged.is_quota_blocked && (!nextMs || nextMs > nowMs));

    return {
      ...merged,
      policy: PROVIDER_QUOTA_POLICIES[merged.provider_type] || PROVIDER_QUOTA_POLICIES.gmail_standard,
      rolling_window_sent_count: rollingSentCount,
      estimated_remaining_in_window: Math.max(0, (merged.daily_limit || 500) - rollingSentCount),
      is_cooldown_active: isCooldownActive,
      remaining_cooldown_ms: isCooldownActive && nextMs > nowMs ? nextMs - nowMs : 0,
    };
  }

  async saveSenderQuotaState(nextState) {
    const senderEmail = String(nextState.sender_email || config.gmailUser || 'unconfigured').trim().toLowerCase();
    const record = {
      ...nextState,
      sender_email: senderEmail,
      updated_at: new Date().toISOString(),
    };

    const { error } = await supabaseAdmin
      .from('sender_quota_state')
      .upsert(record, { onConflict: 'sender_email' });

    if (error && isMissingTableOrColumnError(error)) {
      await supabaseAdmin.from('app_settings').upsert(
        {
          setting_key: `${APP_SETTING_QUOTA_KEY}:${senderEmail}`,
          setting_value: record,
          updated_at: record.updated_at,
        },
        { onConflict: 'setting_key' }
      );
    }

    return record;
  }

  async updateQuotaPolicy({ senderEmail, providerType, dailyLimit, windowHours = 24 }) {
    const current = await this.getSenderQuotaState(senderEmail);
    const chosenPolicy = PROVIDER_QUOTA_POLICIES[providerType] || PROVIDER_QUOTA_POLICIES[current.provider_type];
    const cleanLimit = Number(dailyLimit) > 0 ? Number(dailyLimit) : chosenPolicy.daily_limit;
    const cleanWindow = Number(windowHours) > 0 ? Number(windowHours) : chosenPolicy.window_hours;

    return this.saveSenderQuotaState({
      sender_email: current.sender_email,
      provider_type: chosenPolicy.provider_type,
      daily_limit: cleanLimit,
      window_hours: cleanWindow,
      is_quota_blocked: current.is_quota_blocked,
      blocked_reason: current.blocked_reason,
      last_smtp_response: current.last_smtp_response,
      quota_blocked_at: current.quota_blocked_at,
      next_eligible_send_at: current.next_eligible_send_at,
      is_estimated_reset: current.is_estimated_reset,
    });
  }

  async recordQuotaBlock({ senderEmail, reason, smtpResponse, nextEligibleSendAt, isEstimatedReset = true }) {
    const current = await this.getSenderQuotaState(senderEmail);
    const nowIso = new Date().toISOString();
    const fallbackEstimate = nextEligibleSendAt
      ? { nextEligibleIso: nextEligibleSendAt, isEstimated: isEstimatedReset }
      : await estimateRollingNextEligibleTime(current.sender_email, current.window_hours || 24);

    return this.saveSenderQuotaState({
      sender_email: current.sender_email,
      provider_type: current.provider_type,
      daily_limit: current.daily_limit,
      window_hours: current.window_hours,
      is_quota_blocked: true,
      blocked_reason: reason || 'Daily sending limit reached on authenticated provider.',
      last_smtp_response: smtpResponse || reason || null,
      quota_blocked_at: nowIso,
      next_eligible_send_at: fallbackEstimate.nextEligibleIso,
      is_estimated_reset: fallbackEstimate.isEstimated,
    });
  }

  async clearQuotaBlock(senderEmail = config.gmailUser || 'unconfigured') {
    const current = await this.getSenderQuotaState(senderEmail);
    return this.saveSenderQuotaState({
      sender_email: current.sender_email,
      provider_type: current.provider_type,
      daily_limit: current.daily_limit,
      window_hours: current.window_hours,
      is_quota_blocked: false,
      blocked_reason: null,
      last_smtp_response: null,
      quota_blocked_at: null,
      next_eligible_send_at: null,
      is_estimated_reset: true,
    });
  }
}

export const quotaService = new QuotaService();
