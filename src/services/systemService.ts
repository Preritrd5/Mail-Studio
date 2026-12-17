import { fetchApiEnvelope } from './apiConfig';
import { WorkerHealth } from './queueService';

export interface SystemStatusResponse {
  api?: {
    status: 'operational' | 'degraded' | 'unavailable';
    runtime?: string;
  };
  auth?: {
    available: boolean;
    status: 'operational' | 'degraded' | 'unavailable' | 'not_configured';
  };
  smtp: {
    configured: boolean;
    verified?: boolean;
    status?: 'operational' | 'configured_unverified' | 'not_configured' | 'unavailable';
    host: string | null;
    tls_strict: boolean;
    sender_name?: string;
    sender_email?: string | null;
  };
  database: {
    connected: boolean;
    status?: 'operational' | 'unavailable' | 'not_configured';
    error: string | null;
  };
  worker: WorkerHealth & {
    status?: 'operational' | 'unavailable';
    lock_held?: boolean;
  };
  timestamp: string;
}

export interface SmtpDiagnosticResult {
  checkedAt: string;
  configAvailable: boolean;
  senderAddress: string | null;
  replyToAddress: string | null;
  host: string;
  port: number;
  tlsStrict: boolean;
  pooled: boolean;
  connectionStatus: 'SMTP Connected' | 'Authentication Failed';
  testEmailStatus: 'Test Email Accepted' | 'Test Email Failed' | 'Delivery Not Yet Verified';
  deliveryNotice?: string;
  connected: boolean;
  authenticated: boolean;
  messageId?: string | null;
  smtpResponse?: string | null;
  smtpDurationMs?: number | null;
  error?: string | null;
  note?: string;
}

export const systemService = {
  async getStatus(): Promise<SystemStatusResponse> {
    const res = await fetchApiEnvelope<SystemStatusResponse>('/system/status');
    return res.data;
  },

  async runSmtpDiagnostics(payload?: {
    sendTestEmail?: boolean;
    testRecipientEmail?: string;
    testRecipientName?: string;
  }): Promise<SmtpDiagnosticResult> {
    const res = await fetchApiEnvelope<SmtpDiagnosticResult>('/emails/diagnostics', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    });
    return res.data;
  },
};
