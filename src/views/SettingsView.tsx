import React, { useState, useEffect, useCallback } from 'react';
import {
  Wifi,
  Server,
  ShieldCheck,
  Database,
  RefreshCw,
  Gauge,
  ListOrdered,
  AlertTriangle,
  CheckCircle2,
  ArrowRight,
} from 'lucide-react';
import { Card, CardHeader } from '../components/common/Card';
import { Button } from '../components/common/Button';
import { Badge } from '../components/common/Badge';
import { Select } from '../components/common/Select';
import { StateNotice, classifyApiError } from '../components/common/StateNotice';
import { CardSkeleton, SyncStatusPill } from '../components/common/Loading';
import { SmtpDiagnosticsModal } from '../components/common/SmtpDiagnosticsModal';
import { systemService, SystemStatusResponse } from '../services/systemService';
import { queueService, SenderQuotaState } from '../services/queueService';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';

export const SettingsView: React.FC = () => {
  const { addToast, navigateTo } = useApp();
  const { user, isLoading: isAuthLoading } = useAuth();

  const [statusData, setStatusData] = useState<SystemStatusResponse | null>(null);
  const [quotaData, setQuotaData] = useState<SenderQuotaState | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [updatingQuota, setUpdatingQuota] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<{
    message: string;
    statusCode?: number;
    errorCode?: string;
  } | null>(null);
  const [isDiagnosticsOpen, setIsDiagnosticsOpen] = useState<boolean>(false);

  const loadSettingsData = useCallback(async (isSilent = false) => {
    if (!user) {
      setLoading(false);
      return;
    }
    if (isSilent) setRefreshing(true);
    else setLoading(true);
    setLoadError(null);

    try {
      const [sysRes, quotaRes] = await Promise.all([
        systemService.getStatus(),
        queueService.getQuotaStatus(),
      ]);
      setStatusData(sysRes);
      setQuotaData(quotaRes);
    } catch (err: any) {
      const classified = classifyApiError(err);
      setLoadError({
        message: classified.message || err?.message || 'Unable to load settings & diagnostics.',
        statusCode: err?.status,
        errorCode: err?.code,
      });
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [user]);

  useEffect(() => {
    if (isAuthLoading || !user) return;
    void loadSettingsData(false);
  }, [isAuthLoading, user, loadSettingsData]);

  const handleUpdateQuotaPolicy = async (providerType: SenderQuotaState['provider_type']) => {
    if (updatingQuota) return;
    setUpdatingQuota(true);
    try {
      const updated = await queueService.updateQuotaPolicy({ provider_type: providerType });
      setQuotaData(updated);
      addToast({
        type: 'success',
        title: 'Sending Quota Policy Updated',
        message: `Configured provider limit set to ${updated.daily_limit} emails per ${updated.window_hours}h window.`,
      });
    } catch (err: any) {
      addToast({
        type: 'error',
        title: 'Policy Update Failed',
        message: err?.message || 'Could not update sending quota policy.',
      });
    } finally {
      setUpdatingQuota(false);
    }
  };

  if (loading && !statusData) {
    return (
      <div className="space-y-6">
        <CardSkeleton variant="kpi" />
        <CardSkeleton variant="list" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Administrator Settings Banner */}
      <Card className="border-b-4 border-b-[#172E58]">
        <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-lg font-bold text-[#172E58] flex items-center gap-2">
              <ShieldCheck size={20} className="text-[#1456AD]" />
              Administrator Settings, SMTP Diagnostics &amp; Worker Health
            </h2>
            <p className="text-xs text-[#64748B]">
              Verify Gmail SMTP transport, configure sending quota policies, inspect Supabase connectivity, and manage the sending queue.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {refreshing && <SyncStatusPill label="Refreshing..." />}
            <Button
              variant="outline"
              size="sm"
              icon={<RefreshCw size={14} />}
              isLoading={refreshing}
              onClick={() => loadSettingsData(true)}
            >
              Refresh Status
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<Wifi size={14} />}
              onClick={() => setIsDiagnosticsOpen(true)}
            >
              Run SMTP Diagnostics
            </Button>
          </div>
        </div>
      </Card>

      {loadError && (
        <StateNotice
          kind="error"
          title="Unable to Load Infrastructure Status"
          message={loadError.message}
          statusCode={loadError.statusCode}
          errorCode={loadError.errorCode}
          onRetry={() => loadSettingsData(false)}
        />
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* 1. Gmail SMTP & Diagnostics Card */}
        <Card>
          <CardHeader
            title="Gmail SMTP Transport & Sender Identity"
            subtitle="Live backend mail transport verification without exposing credentials"
            action={
              <Badge
                variant={statusData?.smtp?.verified ? 'success' : statusData?.smtp?.configured ? 'warning' : 'error'}
                size="sm"
                dot
              >
                {statusData?.smtp?.verified
                  ? 'SMTP Verified'
                  : statusData?.smtp?.configured
                  ? 'Configured'
                  : 'Not Configured'}
              </Badge>
            }
          />
          <div className="space-y-3 text-xs text-[#1E293B]">
            <div className="p-3 bg-[#F8FAFC] border border-[#CBD5E1] rounded-lg space-y-2">
              <div className="flex justify-between gap-2">
                <span className="text-[#64748B]">Sender Identity:</span>
                <span className="font-mono font-semibold text-[#172E58]">
                  {statusData?.smtp?.sender_email
                    ? `${statusData.smtp.sender_name || 'SNPSUNEXUS'} <${statusData.smtp.sender_email}>`
                    : 'Not Configured'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#64748B]">SMTP Host:</span>
                <span className="font-mono">{statusData?.smtp?.host || 'smtp.gmail.com'}:465</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#64748B]">Strict TLS Verification:</span>
                <span className="font-semibold">
                  {statusData?.smtp?.tls_strict ? 'Enabled' : 'Relaxed'}
                </span>
              </div>
            </div>

            <p className="text-[11px] text-[#64748B] leading-relaxed">
              Use diagnostics to test SMTP authentication and send a controlled test email to an administrator inbox.
              SMTP acceptance does not guarantee inbox placement without checking the recipient mailbox.
            </p>

            <div className="pt-1">
              <Button
                variant="primary"
                size="sm"
                icon={<Wifi size={14} />}
                onClick={() => setIsDiagnosticsOpen(true)}
              >
                Open SMTP Diagnostics &amp; Test Send
              </Button>
            </div>
          </div>
        </Card>

        {/* 2. Sending Quota Policy Card */}
        <Card>
          <CardHeader
            title="Provider Sending Quota Policy"
            subtitle="Prevent exceeding Gmail / Workspace rolling 24-hour sending limits"
            action={
              quotaData?.is_quota_blocked ? (
                <Badge variant="warning" size="sm" dot>
                  Daily Limit Active
                </Badge>
              ) : (
                <Badge variant="success" size="sm" dot>
                  Quota Available
                </Badge>
              )
            }
          />
          <div className="space-y-3 text-xs text-[#1E293B]">
            <div className="p-3 bg-[#F8FAFC] border border-[#CBD5E1] rounded-lg grid grid-cols-2 gap-3">
              <div>
                <span className="text-[#64748B] block text-[11px]">Rolling 24h Accepted</span>
                <strong className="text-base text-[#172E58]">
                  {quotaData?.rolling_window_sent_count ?? 0} / {quotaData?.daily_limit ?? 500}
                </strong>
              </div>
              <div>
                <span className="text-[#64748B] block text-[11px]">Estimated Window Remaining</span>
                <strong className="text-base text-emerald-700">
                  {quotaData?.estimated_remaining_in_window ?? 0}
                </strong>
              </div>
            </div>

            {quotaData?.available_policies && quotaData.available_policies.length > 0 && (
              <Select
                label="Account Quota Policy"
                aria-label="Account Quota Policy"
                value={quotaData.provider_type}
                disabled={updatingQuota}
                onChange={(e) =>
                  handleUpdateQuotaPolicy(e.target.value as SenderQuotaState['provider_type'])
                }
              >
                {quotaData.available_policies.map((p) => (
                  <option key={p.provider_type} value={p.provider_type}>
                    {p.label} ({p.daily_limit} / {p.window_hours || 24}h window)
                  </option>
                ))}
              </Select>
            )}

            <p className="text-[11px] text-[#64748B] leading-relaxed">
              Standard Gmail accounts typically permit up to ~500 emails per rolling 24 hours; Google Workspace supports
              higher rolling limits. When blocked by the provider, bulk campaigns pause safely with unsent contacts kept as Pending.
            </p>
          </div>
        </Card>

        {/* 3. Persistent Background Worker & Queue Console */}
        <Card>
          <CardHeader
            title="Queue Worker & Recovery Console"
            subtitle="Sequential 5-second global dispatch lock and worker heartbeat telemetry"
            action={
              statusData?.worker?.is_persistent_worker ? (
                <Badge variant="success" size="sm" dot>
                  Persistent Worker Online
                </Badge>
              ) : (
                <Badge variant="info" size="sm" dot>
                  Serverless Auto-Dispatch
                </Badge>
              )
            }
          />
          <div className="space-y-3 text-xs text-[#1E293B]">
            <div className="p-3 bg-[#F8FAFC] border border-[#CBD5E1] rounded-lg space-y-2">
              <div className="flex justify-between gap-2">
                <span className="text-[#64748B]">Worker Mode:</span>
                <span className="font-semibold text-[#172E58] flex items-center gap-1">
                  <Server size={13} className="text-[#1456AD]" />
                  {statusData?.worker?.is_persistent_worker
                    ? 'Dedicated Background Worker'
                    : 'Vercel Serverless Auto-Dispatch'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#64748B]">Worker Identity:</span>
                <span className="font-mono">{statusData?.worker?.worker_id || 'Idle'}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#64748B]">Mandatory Inter-Email Delay:</span>
                <span className="font-semibold flex items-center gap-1">
                  <Gauge size={13} className="text-[#C69A4C]" />
                  5 seconds after SMTP completion
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#64748B]">Last Heartbeat:</span>
                <span className="font-mono">
                  {statusData?.worker?.heartbeat_at
                    ? new Date(statusData.worker.heartbeat_at).toLocaleString()
                    : 'No standalone worker heartbeat'}
                </span>
              </div>
            </div>

            {!statusData?.worker?.is_persistent_worker && (
              <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-amber-900 text-[11px] flex items-start gap-2">
                <AlertTriangle size={14} className="shrink-0 mt-0.5 text-amber-600" />
                <span>
                  Running without an external persistent daemon: keep an authenticated tab open during bulk sending, or
                  deploy <code>npm run worker</code> (configured in <code>render.yaml</code> / <code>Dockerfile.worker</code>)
                  for tab-closed execution.
                </span>
              </div>
            )}

            <div>
              <Button
                variant="secondary"
                size="sm"
                icon={<ListOrdered size={14} />}
                onClick={() => navigateTo('sending-queue')}
              >
                Open Sending Queue &amp; Recovery Console <ArrowRight size={13} className="ml-1 inline" />
              </Button>
            </div>
          </div>
        </Card>

        {/* 4. Database & API Health */}
        <Card>
          <CardHeader
            title="Database & Platform Connectivity"
            subtitle="PostgreSQL, Supabase Authentication, and Express API runtime health"
            action={
              statusData?.database?.connected ? (
                <Badge variant="success" size="sm" dot>
                  Connected
                </Badge>
              ) : (
                <Badge variant="error" size="sm" dot>
                  Check Required
                </Badge>
              )
            }
          />
          <div className="space-y-3 text-xs text-[#1E293B]">
            <div className="p-3 bg-[#F8FAFC] border border-[#CBD5E1] rounded-lg space-y-2">
              <div className="flex justify-between items-center gap-2">
                <span className="text-[#64748B] flex items-center gap-1.5">
                  <Database size={13} className="text-[#1456AD]" /> PostgreSQL Database
                </span>
                <span className="font-semibold text-emerald-700 flex items-center gap-1">
                  <CheckCircle2 size={13} />
                  {statusData?.database?.connected ? 'Operational' : statusData?.database?.error || 'Unavailable'}
                </span>
              </div>
              <div className="flex justify-between items-center gap-2">
                <span className="text-[#64748B]">Supabase Authentication</span>
                <span className="font-semibold text-[#172E58]">
                  {statusData?.auth?.available ? 'Verified Administrator Session' : 'Check Auth Config'}
                </span>
              </div>
              <div className="flex justify-between items-center gap-2">
                <span className="text-[#64748B]">Backend Runtime</span>
                <span className="font-mono">{statusData?.api?.runtime || 'nodejs'}</span>
              </div>
            </div>
          </div>
        </Card>
      </div>

      <SmtpDiagnosticsModal
        isOpen={isDiagnosticsOpen}
        onClose={() => setIsDiagnosticsOpen(false)}
        defaultTestEmail={user?.email || statusData?.smtp?.sender_email || ''}
        onToast={(type, title, message) => addToast({ type, title, message })}
      />
    </div>
  );
};
