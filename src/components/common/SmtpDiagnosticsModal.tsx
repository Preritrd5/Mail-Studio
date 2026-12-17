import React, { useState } from 'react';
import {
  ShieldCheck,
  Wifi,
  Send,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  Clock,
  Server,
  RefreshCw,
} from 'lucide-react';
import { Modal } from './Modal';
import { Button } from './Button';
import { Input } from './Input';
import { systemService, SmtpDiagnosticResult } from '../../services/systemService';

export interface SmtpDiagnosticsModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultTestEmail?: string;
  onToast?: (type: 'success' | 'error' | 'warning' | 'info', title: string, message?: string) => void;
}

export const SmtpDiagnosticsModal: React.FC<SmtpDiagnosticsModalProps> = ({
  isOpen,
  onClose,
  defaultTestEmail = '',
  onToast,
}) => {
  const [testRecipientEmail, setTestRecipientEmail] = useState(defaultTestEmail);
  const [testRecipientName, setTestRecipientName] = useState('SNPSUNEXUS Administrator');
  const [isTestingConnection, setIsTestingConnection] = useState(false);
  const [isSendingTest, setIsSendingTest] = useState(false);
  const [result, setResult] = useState<SmtpDiagnosticResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleRunCheck = async (sendTestEmail: boolean) => {
    if (sendTestEmail && !testRecipientEmail.trim()) {
      setErrorMessage('Enter an administrator-authorized test email address before sending a test email.');
      return;
    }

    setErrorMessage(null);
    if (sendTestEmail) {
      setIsSendingTest(true);
    } else {
      setIsTestingConnection(true);
    }

    try {
      const diag = await systemService.runSmtpDiagnostics({
        sendTestEmail,
        testRecipientEmail: sendTestEmail ? testRecipientEmail.trim() : undefined,
        testRecipientName: sendTestEmail ? (testRecipientName.trim() || 'SNPSUNEXUS Administrator') : undefined,
      });
      setResult(diag);

      if (sendTestEmail) {
        if (diag.testEmailStatus === 'Test Email Accepted') {
          onToast?.(
            'success',
            'Test Email Accepted by SMTP',
            `Accepted for ${testRecipientEmail.trim()}. Check inbox separately — SMTP acceptance does not confirm inbox placement.`
          );
        } else {
          onToast?.('error', 'Test Email Failed', diag.error || 'SMTP refused or failed test transmission.');
        }
      } else if (diag.connectionStatus === 'SMTP Connected') {
        onToast?.('success', 'SMTP Connected', `Authenticated successfully to ${diag.host}:${diag.port}.`);
      } else {
        onToast?.('error', 'Authentication Failed', diag.error || 'Unable to verify Gmail SMTP credentials.');
      }
    } catch (err: any) {
      const msg = err?.message || 'Unable to reach SMTP diagnostics endpoint.';
      setErrorMessage(msg);
      onToast?.('error', 'Diagnostics Failed', msg);
    } finally {
      setIsTestingConnection(false);
      setIsSendingTest(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Gmail SMTP Diagnostics & Verification"
      subtitle="Verify Gmail SMTP authentication, TLS transport, and optionally send an administrator-authorized test message."
      maxWidth="xl"
      headerVariant="navy"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2 w-full">
          <Button variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              icon={<Wifi className="w-3.5 h-3.5" />}
              isLoading={isTestingConnection}
              disabled={isSendingTest}
              onClick={() => handleRunCheck(false)}
            >
              Verify Connection Only
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<Send className="w-3.5 h-3.5" />}
              isLoading={isSendingTest}
              disabled={isTestingConnection}
              onClick={() => handleRunCheck(true)}
            >
              Send Authorized Test Email
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        <div className="p-3.5 rounded-[10px] bg-blue-50/70 border border-blue-200 flex items-start gap-2.5 text-xs text-[#172E58] leading-relaxed">
          <ShieldCheck className="w-4 h-4 text-[#1456AD] shrink-0 mt-0.5" />
          <div>
            <strong>Honest Delivery Reporting:</strong> SMTP verification confirms host connectivity and
            credentials (<code>GMAIL_USER</code> / <code>GMAIL_APP_PASSWORD</code> stay securely on the backend). Even when SMTP returns{' '}
            <em>Test Email Accepted</em>, inbox placement can only be verified in the destination mailbox.
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Input
            label="Authorized Test Recipient Email"
            type="email"
            placeholder="admin@snpsunexus.org"
            value={testRecipientEmail}
            onChange={(e) => setTestRecipientEmail(e.target.value)}
            helperText="Only use an administrator-controlled inbox for test dispatch."
          />
          <Input
            label="Test Recipient Name"
            type="text"
            placeholder="SNPSUNEXUS Administrator"
            value={testRecipientName}
            onChange={(e) => setTestRecipientName(e.target.value)}
            helperText="Used in greeting personalization for the test email."
          />
        </div>

        {errorMessage && (
          <div className="p-3 rounded-[10px] bg-rose-50 border border-rose-200 flex items-start gap-2 text-xs text-rose-800">
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <span>{errorMessage}</span>
          </div>
        )}

        {result && (
          <div className="rounded-[12px] border border-[#CBD5E1] bg-[#F8FAFC] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[#E2E8F0]">
              <div className="flex items-center gap-2">
                <Server className="w-4 h-4 text-[#172E58]" />
                <span className="text-xs font-bold text-[#172E58] uppercase tracking-wider">
                  Live Diagnostic Result
                </span>
              </div>
              <span className="text-[11px] text-[#64748B] flex items-center gap-1">
                <RefreshCw className="w-3 h-3" />
                {new Date(result.checkedAt).toLocaleTimeString()}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="p-3 rounded-[10px] bg-white border border-[#E2E8F0]">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
                  SMTP Authentication Status
                </p>
                <div className="mt-1 flex items-center gap-1.5">
                  {result.connectionStatus === 'SMTP Connected' ? (
                    <>
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                      <span className="text-sm font-bold text-emerald-800">{result.connectionStatus}</span>
                    </>
                  ) : (
                    <>
                      <XCircle className="w-4 h-4 text-rose-600 shrink-0" />
                      <span className="text-sm font-bold text-rose-800">{result.connectionStatus}</span>
                    </>
                  )}
                </div>
              </div>

              <div className="p-3 rounded-[10px] bg-white border border-[#E2E8F0]">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
                  Test Transmission Status
                </p>
                <div className="mt-1 flex items-center gap-1.5">
                  {result.testEmailStatus === 'Test Email Accepted' ? (
                    <>
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                      <span className="text-sm font-bold text-emerald-800">{result.testEmailStatus}</span>
                    </>
                  ) : result.testEmailStatus === 'Test Email Failed' ? (
                    <>
                      <XCircle className="w-4 h-4 text-rose-600 shrink-0" />
                      <span className="text-sm font-bold text-rose-800">{result.testEmailStatus}</span>
                    </>
                  ) : (
                    <>
                      <Clock className="w-4 h-4 text-amber-600 shrink-0" />
                      <span className="text-sm font-bold text-amber-800">{result.testEmailStatus}</span>
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 text-xs pt-1">
              <div className="flex justify-between gap-2 py-1 border-b border-slate-200/70">
                <span className="text-[#64748B]">Host & Port</span>
                <span className="font-mono font-medium text-[#1E293B]">
                  {result.host}:{result.port}
                </span>
              </div>
              <div className="flex justify-between gap-2 py-1 border-b border-slate-200/70">
                <span className="text-[#64748B]">TLS Strict</span>
                <span className="font-medium text-[#1E293B]">{result.tlsStrict ? 'Enabled' : 'Relaxed'}</span>
              </div>
              <div className="flex justify-between gap-2 py-1 border-b border-slate-200/70">
                <span className="text-[#64748B]">Sender Address</span>
                <span className="font-mono text-[#1E293B] truncate max-w-[200px]">
                  {result.senderAddress || 'Not configured'}
                </span>
              </div>
              <div className="flex justify-between gap-2 py-1 border-b border-slate-200/70">
                <span className="text-[#64748B]">Reply-To Address</span>
                <span className="font-mono text-[#1E293B] truncate max-w-[200px]">
                  {result.replyToAddress || result.senderAddress || 'Not set'}
                </span>
              </div>
              {typeof result.smtpDurationMs === 'number' && (
                <div className="flex justify-between gap-2 py-1 border-b border-slate-200/70">
                  <span className="text-[#64748B]">SMTP Latency</span>
                  <span className="font-mono font-semibold text-[#172E58]">{result.smtpDurationMs} ms</span>
                </div>
              )}
              {result.messageId && (
                <div className="flex justify-between gap-2 py-1 border-b border-slate-200/70">
                  <span className="text-[#64748B]">Message-ID</span>
                  <span className="font-mono text-[#1E293B] truncate max-w-[200px]" title={result.messageId}>
                    {result.messageId}
                  </span>
                </div>
              )}
            </div>

            {result.smtpResponse && (
              <div className="text-[11px] font-mono text-slate-600 bg-white border border-slate-200 rounded-md p-2 break-all">
                SMTP Response: {result.smtpResponse}
              </div>
            )}

            {(result.deliveryNotice || result.note) && (
              <p className="text-[11px] text-[#64748B] leading-relaxed">
                {result.deliveryNotice || result.note}
              </p>
            )}

            {result.error && (
              <div className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-md p-2.5">
                {result.error}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
};
