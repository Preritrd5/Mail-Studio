import React, { useState, useEffect, useCallback } from 'react';
import { 
  Play, 
  Pause, 
  Square, 
  RefreshCw, 
  Clock, 
  Send, 
  CheckCircle2, 
  AlertTriangle, 
  Layers, 
  ShieldCheck, 
  HelpCircle,
  Activity,
  History,
  ChevronRight,
  Server,
  Lock,
  Edit3,
  Eye,
  Gauge,
  ShieldAlert,
  WifiOff,
  Wifi
} from 'lucide-react';
import { Card, CardHeader } from '../components/common/Card';
import { Button } from '../components/common/Button';
import { Badge } from '../components/common/Badge';
import { Modal } from '../components/common/Modal';
import { LoadingSpinner, CardSkeleton, TableSkeleton, SyncStatusPill } from '../components/common/Loading';
import { StateNotice, classifyApiError } from '../components/common/StateNotice';
import { SmtpDiagnosticsModal } from '../components/common/SmtpDiagnosticsModal';
import { CampaignRecipientsManager } from '../components/queue/CampaignRecipientsManager';
import { CampaignContentModal } from '../components/queue/CampaignContentModal';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { 
  queueService, 
  WorkerHealth, 
  QueueCampaign, 
  QueueRecipient, 
  QueueEvent,
  SenderQuotaState,
  CampaignPerformanceMetrics
} from '../services/queueService';
import { useUrlQueryState } from '../hooks/useUrlQueryState';

function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSec = Math.ceil(ms / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export const SendingQueueView: React.FC = () => {
  const {
    addToast,
    queueSyncVersion,
    isAutoDispatching,
    isQueueStepInFlight,
    autoCountdownSeconds,
    isDeviceOnline,
    isBackendWorkerActive,
    refreshQueueBadge,
    triggerImmediateQueueStep,
  } = useApp();
  const { user, isLoading: isAuthLoading } = useAuth();
  const { searchParams, patchQueryParams } = useUrlQueryState();

  // State
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [backgroundSyncing, setBackgroundSyncing] = useState<boolean>(false);
  const [isLoadingRecipients, setIsLoadingRecipients] = useState<boolean>(false);
  const [syncStatus, setSyncStatus] = useState<'syncing' | 'synced' | 'auth_required' | 'failed'>('syncing');
  const [syncErrorMessage, setSyncErrorMessage] = useState<string | null>(null);
  const [syncStatusCode, setSyncStatusCode] = useState<number | undefined>(undefined);
  const [syncErrorCode, setSyncErrorCode] = useState<string | undefined>(undefined);
  const [worker, setWorker] = useState<WorkerHealth | null>(null);
  const [quota, setQuota] = useState<SenderQuotaState | null>(null);
  const [campaigns, setCampaigns] = useState<QueueCampaign[]>([]);
  const [selectedCampaignId, setSelectedCampaignId] = useState<string | null>(() => searchParams.get('campaign'));

  useEffect(() => {
    patchQueryParams({ campaign: selectedCampaignId });
  }, [selectedCampaignId, patchQueryParams]);
  const [activeCampaign, setActiveCampaign] = useState<QueueCampaign | null>(null);
  const [recipients, setRecipients] = useState<QueueRecipient[]>([]);
  const [events, setEvents] = useState<QueueEvent[]>([]);
  const [performance, setPerformance] = useState<CampaignPerformanceMetrics | null>(null);
  const [contentModalOpen, setContentModalOpen] = useState<boolean>(false);
  const [contentModalEditMode, setContentModalEditMode] = useState<boolean>(false);
  const [isDiagnosticsOpen, setIsDiagnosticsOpen] = useState<boolean>(false);
  const [updatingQuotaPolicy, setUpdatingQuotaPolicy] = useState<boolean>(false);
  const [quotaCooldownSeconds, setQuotaCooldownSeconds] = useState<number>(0);

  // Action states (granular single-flight tracking so exact clicked button displays spinner)
  type QueuePendingAction = 'start' | 'pause' | 'resume' | 'cancel' | 'resolve' | null;
  const [pendingAction, setPendingAction] = useState<QueuePendingAction>(null);
  const actionLoading = pendingAction !== null;
  const [isCancelModalOpen, setIsCancelModalOpen] = useState<boolean>(false);
  const [resolvingRecipient, setResolvingRecipient] = useState<QueueRecipient | null>(null);
  const [resolutionChoice, setResolutionChoice] = useState<'sent' | 'failed'>('sent');
  const [resolutionNotes, setResolutionNotes] = useState<string>('');

  // Use authoritative countdown from global auto-dispatcher if active, with local fallback
  const [localCountdownSeconds, setLocalCountdownSeconds] = useState<number>(0);
  const countdownSeconds = autoCountdownSeconds > 0 ? autoCountdownSeconds : localCountdownSeconds;

  // Concurrency, mounted guard & selection refs to prevent duplicate or stale calls
  const isMountedRef = React.useRef<boolean>(true);
  const isFetchingRef = React.useRef<boolean>(false);
  const selectedCampaignIdRef = React.useRef<string | null>(selectedCampaignId);
  selectedCampaignIdRef.current = selectedCampaignId;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Load Queue Status
  const loadQueueData = useCallback(async (isSilent = false) => {
    if (isAuthLoading) return;

    if (!user?.id) {
      setWorker(null);
      setQuota(null);
      setCampaigns([]);
      setSelectedCampaignId(null);
      setActiveCampaign(null);
      setRecipients([]);
      setEvents([]);
      setPerformance(null);
      setSyncStatus('auth_required');
      setSyncErrorMessage('Sign in as an administrator to inspect queue telemetry and control campaign dispatch.');
      setSyncStatusCode(401);
      setSyncErrorCode('AUTH_REQUIRED');
      setLoading(false);
      setRefreshing(false);
      setBackgroundSyncing(false);
      return;
    }

    if (isFetchingRef.current) return;
    isFetchingRef.current = true;
    if (isSilent) setBackgroundSyncing(true);
    else setRefreshing(true);

    try {
      const statusData = await queueService.getStatus();
      if (!isMountedRef.current) return;
      setWorker(statusData.worker);
      setQuota(statusData.quota || statusData.worker?.quota || null);
      setCampaigns(statusData.active_campaigns);
      setSyncStatus('synced');
      setSyncErrorMessage(null);
      setSyncStatusCode(undefined);
      setSyncErrorCode(undefined);

      // Preserve currently chosen campaign if still active, else select the first active batch
      const currentSelected = selectedCampaignIdRef.current;
      const targetId = currentSelected && statusData.active_campaigns.some(c => c.id === currentSelected)
        ? currentSelected
        : statusData.active_campaigns[0]?.id || null;

      if (targetId !== currentSelected) {
        setSelectedCampaignId(targetId);
      }

      if (targetId) {
        const details = await queueService.getCampaignDetails(targetId);
        if (!isMountedRef.current) return;
        setActiveCampaign(details.campaign);
        setRecipients(details.recipients);
        setEvents(details.events);
        setPerformance(details.performance || null);
      } else {
        setActiveCampaign(null);
        setRecipients([]);
        setEvents([]);
        setPerformance(null);
      }
    } catch (err: any) {
      if (!isMountedRef.current) return;
      const classified = classifyApiError(err, 'Unable to communicate with the sequential queue backend.');
      const isTransientOffline = !isDeviceOnline || classified.errorCode === 'NETWORK_UNAVAILABLE';
      if (!isTransientOffline || campaigns.length === 0) {
        if (classified.isAuthError) {
          setWorker(null);
          setQuota(null);
          setCampaigns([]);
          setActiveCampaign(null);
          setRecipients([]);
          setEvents([]);
          setPerformance(null);
        }
      }
      setSyncStatus(classified.isAuthError ? 'auth_required' : 'failed');
      setSyncErrorMessage(
        isTransientOffline
          ? 'Your browser is temporarily offline or unreachable from the API. Backend worker execution continues independently when deployed.'
          : classified.message
      );
      setSyncStatusCode(classified.statusCode);
      setSyncErrorCode(classified.errorCode);
    } finally {
      isFetchingRef.current = false;
      if (isMountedRef.current) {
        setLoading(false);
        setRefreshing(false);
        setBackgroundSyncing(false);
      }
    }
  }, [isAuthLoading, user?.id, isDeviceOnline, campaigns.length]);

  // Initial load and live sync whenever global auto-dispatcher completes a step
  useEffect(() => {
    loadQueueData(queueSyncVersion > 0);
  }, [loadQueueData, queueSyncVersion]);

  // Poll when viewing Sending Queue (3s during active dispatches, 10s when idle, 15s backoff on transient failure/429)
  const hasActiveQueueWork = campaigns.some(c =>
    ['running', 'queued', 'needs_review', 'paused_daily_limit'].includes(c.status)
  );
  useEffect(() => {
    if (!user?.id || !isDeviceOnline) return;
    if (syncStatus !== 'synced' && syncStatus !== 'failed') return;
    const intervalMs =
      syncStatus === 'failed'
        ? 15000
        : hasActiveQueueWork || isAutoDispatching || worker?.healthy
        ? 3000
        : 10000;
    const timer = setInterval(() => {
      loadQueueData(true);
    }, intervalMs);
    return () => clearInterval(timer);
  }, [user?.id, isDeviceOnline, syncStatus, hasActiveQueueWork, isAutoDispatching, worker?.healthy, loadQueueData]);

  // Calculate 5-second interval countdown fallback + quota cooldown countdown every 500ms
  useEffect(() => {
    const timer = setInterval(() => {
      if (worker?.next_send_allowed_at) {
        const allowedMs = new Date(worker.next_send_allowed_at).getTime();
        const diffMs = allowedMs - Date.now();
        setLocalCountdownSeconds(Math.max(0, Math.ceil(diffMs / 1000)));
      } else {
        setLocalCountdownSeconds(0);
      }

      const eligibleIso = activeCampaign?.next_eligible_send_at || quota?.next_eligible_send_at;
      if (eligibleIso && (activeCampaign?.status === 'paused_daily_limit' || quota?.is_cooldown_active)) {
        const diffMs = new Date(eligibleIso).getTime() - Date.now();
        setQuotaCooldownSeconds(Math.max(0, Math.ceil(diffMs / 1000)));
      } else {
        setQuotaCooldownSeconds(0);
      }
    }, 500);
    return () => clearInterval(timer);
  }, [worker?.next_send_allowed_at, activeCampaign?.next_eligible_send_at, activeCampaign?.status, quota?.next_eligible_send_at, quota?.is_cooldown_active]);

  // Switch active campaign
  const handleSelectCampaign = async (campaignId: string) => {
    setSelectedCampaignId(campaignId);
    setIsLoadingRecipients(true);
    try {
      const details = await queueService.getCampaignDetails(campaignId);
      if (!isMountedRef.current) return;
      setActiveCampaign(details.campaign);
      setRecipients(details.recipients);
      setEvents(details.events);
      setPerformance(details.performance || null);
    } catch (err: any) {
      addToast({
        type: 'error',
        title: 'Campaign Details Error',
        message: err.message || 'Failed to load campaign records.',
      });
    } finally {
      if (isMountedRef.current) setIsLoadingRecipients(false);
    }
  };

  // Switch configured provider daily quota policy
  const handleUpdateQuotaPolicy = async (providerType: SenderQuotaState['provider_type']) => {
    if (updatingQuotaPolicy) return;
    setUpdatingQuotaPolicy(true);
    try {
      const updatedQuota = await queueService.updateQuotaPolicy({ provider_type: providerType });
      if (!isMountedRef.current) return;
      setQuota(updatedQuota);
      addToast({
        type: 'success',
        title: 'Sending Quota Policy Updated',
        message: `Configured provider policy: ${updatedQuota.policy?.label || providerType} (${updatedQuota.daily_limit} / ${updatedQuota.window_hours}h).`,
      });
    } catch (err: any) {
      addToast({
        type: 'error',
        title: 'Quota Policy Update Failed',
        message: err.message || 'Could not update provider quota policy.',
      });
    } finally {
      if (isMountedRef.current) setUpdatingQuotaPolicy(false);
    }
  };

  // Start campaign and launch immediate automatic 5-second sequential delivery
  const handleStart = async () => {
    if (!activeCampaign || actionLoading) return;
    setPendingAction('start');
    try {
      const updated = await queueService.startCampaign(activeCampaign.id);
      if (!isMountedRef.current) return;
      setActiveCampaign(updated);
      addToast({
        type: 'success',
        title: 'Auto-Dispatch Started',
        message: `"${updated.campaign_name}" started — dispatching automatically every 5 seconds until completion.`,
      });
      await refreshQueueBadge();
      await loadQueueData(true);
      void triggerImmediateQueueStep();
    } catch (err: any) {
      addToast({ type: 'error', title: 'Start Failed', message: err.message });
    } finally {
      if (isMountedRef.current) setPendingAction(null);
    }
  };

  // Pause campaign
  const handlePause = async () => {
    if (!activeCampaign || actionLoading) return;
    setPendingAction('pause');
    try {
      const updated = await queueService.pauseCampaign(activeCampaign.id);
      if (!isMountedRef.current) return;
      setActiveCampaign(updated);
      addToast({
        type: 'info',
        title: 'Campaign Paused',
        message: `Execution of "${updated.campaign_name}" has been paused.`,
      });
      await refreshQueueBadge();
      loadQueueData(true);
    } catch (err: any) {
      addToast({ type: 'error', title: 'Pause Failed', message: err.message });
    } finally {
      if (isMountedRef.current) setPendingAction(null);
    }
  };

  // Resume campaign and continue automatic 5-second delivery immediately
  const handleResume = async () => {
    if (!activeCampaign || actionLoading) return;
    setPendingAction('resume');
    try {
      const updated = await queueService.resumeCampaign(activeCampaign.id);
      if (!isMountedRef.current) return;
      setActiveCampaign(updated);
      addToast({
        type: 'success',
        title: 'Auto-Dispatch Resumed',
        message: `"${updated.campaign_name}" resumed automatic 5-second sequential execution.`,
      });
      await refreshQueueBadge();
      await loadQueueData(true);
      void triggerImmediateQueueStep();
    } catch (err: any) {
      addToast({ type: 'error', title: 'Resume Failed', message: err.message });
    } finally {
      if (isMountedRef.current) setPendingAction(null);
    }
  };

  // Cancel campaign
  const handleCancel = async () => {
    if (!activeCampaign || actionLoading) return;
    setPendingAction('cancel');
    try {
      const updated = await queueService.cancelCampaign(activeCampaign.id);
      if (!isMountedRef.current) return;
      setActiveCampaign(updated);
      setIsCancelModalOpen(false);
      addToast({
        type: 'warning',
        title: 'Campaign Cancelled',
        message: `Campaign cancelled. Pending recipients marked as failed.`,
      });
      await refreshQueueBadge();
      loadQueueData(true);
    } catch (err: any) {
      addToast({ type: 'error', title: 'Cancel Failed', message: err.message });
    } finally {
      if (isMountedRef.current) setPendingAction(null);
    }
  };

  // Submit outcome unknown resolution
  const handleResolveOutcome = async () => {
    if (!resolvingRecipient || actionLoading) return;
    setPendingAction('resolve');
    try {
      await queueService.resolveOutcomeUnknown(
        resolvingRecipient.id,
        resolutionChoice,
        resolutionNotes
      );
      if (!isMountedRef.current) return;
      addToast({
        type: 'success',
        title: 'Outcome Resolved',
        message: `Recipient marked as ${resolutionChoice.toUpperCase()}. Campaign status updated.`,
      });
      setResolvingRecipient(null);
      setResolutionNotes('');
      await refreshQueueBadge();
      loadQueueData(true);
    } catch (err: any) {
      addToast({ type: 'error', title: 'Resolution Failed', message: err.message });
    } finally {
      if (isMountedRef.current) setPendingAction(null);
    }
  };

  // Calculations
  const isRunning = activeCampaign?.status === 'running';
  const isQueued = activeCampaign?.status === 'queued';
  const isPaused = activeCampaign?.status === 'paused';
  const isDailyLimitPaused = activeCampaign?.status === 'paused_daily_limit';
  const isNeedsReview = activeCampaign?.status === 'needs_review' || (activeCampaign?.outcome_unknown_count || 0) > 0;
  const isCompleted = activeCampaign?.status === 'completed';
  const isCancelled = activeCampaign?.status === 'cancelled';
  const isReady = activeCampaign?.status === 'ready' || activeCampaign?.status === 'draft';
  const isQuotaBlocked = isDailyLimitPaused || Boolean(quota?.is_cooldown_active);

  const total = activeCampaign?.total_recipients || 0;
  const sent = activeCampaign?.sent_count || 0;
  const failed = activeCampaign?.failed_count || 0;
  const pending = activeCampaign?.pending_count || 0;
  const cancelled = activeCampaign?.cancelled_count || 0;
  const unknown = activeCampaign?.outcome_unknown_count || 0;
  const progressPct = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 0;

  const avgSmtpMs = performance?.avg_smtp_ms && performance.avg_smtp_ms > 0 ? performance.avg_smtp_ms : 350;
  const estimatedRemainingMs =
    performance?.estimated_remaining_ms && performance.estimated_remaining_ms > 0
      ? performance.estimated_remaining_ms
      : pending > 0
      ? pending * ((worker?.policy?.mandatory_interval_seconds || 5) * 1000 + avgSmtpMs)
      : 0;

  // Current truly in-flight recipient (never promote 'pending' as in-flight)
  const currentInFlight = recipients.find(r => r.status === 'sending') || null;
  const nextPendingRecipient = recipients.find(r => r.status === 'pending') || null;

  // Determine Auto-Dispatch & Worker Status Label strictly from verified backend state + real device connectivity
  const autoDispatchSupported = Boolean(worker?.auto_dispatch_supported ?? syncStatus === 'synced');
  const getWorkerStatusInfo = () => {
    if (syncStatus === 'auth_required') {
      return {
        label: 'Queue Telemetry Locked',
        sub: 'Authenticate below to inspect live queue controls and worker heartbeats.',
        dotClass: 'bg-amber-400',
        statusColor: 'text-amber-300',
        countdownText: 'Locked',
      };
    }
    if (!isDeviceOnline) {
      return {
        label: 'Your Device Is Offline',
        sub: isBackendWorkerActive
          ? 'Server-side campaign processing continues independently on the backend worker.'
          : 'Browser is offline. Cached queue state shown below; changes sync automatically on reconnect.',
        dotClass: 'bg-amber-400',
        statusColor: 'text-amber-300',
        countdownText: 'Device Offline',
      };
    }
    if (syncStatus === 'failed') {
      return {
        label: 'Worker Connection Interrupted',
        sub:
          syncErrorCode === 'DATABASE_SCHEMA_MISSING'
            ? 'Connected Supabase project database schema has not been initialized yet.'
            : 'Connection to queue API temporarily unavailable. Retrying automatically.',
        dotClass: 'bg-rose-500 animate-pulse',
        statusColor: 'text-rose-400',
        countdownText: 'Unavailable',
      };
    }
    if (isDailyLimitPaused || quota?.is_cooldown_active) {
      const cooldownLabel = quotaCooldownSeconds > 0 ? formatDurationCompact(quotaCooldownSeconds * 1000) : 'Cooldown Ready';
      return {
        label: 'Daily Sending Limit Reached',
        sub: `Provider sending quota reached for ${quota?.sender_email || 'sender'}. Unsent recipients remain safely queued as Pending.`,
        dotClass: 'bg-amber-400',
        statusColor: 'text-amber-400',
        countdownText: cooldownLabel,
      };
    }
    if (isRunning || isQueued || isAutoDispatching) {
      return {
        label: isQueueStepInFlight
          ? 'Auto-Dispatching Next Email'
          : countdownSeconds > 0
          ? 'Auto-Dispatch Active (5s Interval)'
          : 'Auto-Dispatch Running',
        sub: worker?.is_persistent_worker
          ? `Dedicated background worker running every 5s (${pending} pending) — continues even if you close this tab.`
          : `Serverless auto-dispatching 1 recipient every 5s (${pending} pending). Keep an authenticated tab open or run a persistent worker.`,
        dotClass: 'bg-emerald-400 animate-pulse',
        statusColor: 'text-emerald-400',
        countdownText: isQueueStepInFlight
          ? 'Sending...'
          : countdownSeconds > 0
          ? `${countdownSeconds}s Next`
          : 'Sending',
      };
    }
    if (isPaused) {
      return {
        label: 'Auto-Dispatch Paused',
        sub: 'Sequential delivery has been paused by administrator. Click Resume to continue every 5 seconds.',
        dotClass: 'bg-amber-400',
        statusColor: 'text-amber-400',
        countdownText: 'Paused',
      };
    }
    if (!worker || (!worker.healthy && !autoDispatchSupported)) {
      return {
        label: 'Worker Offline',
        sub: 'Sequential queue worker process is not currently active.',
        dotClass: 'bg-amber-400',
        statusColor: 'text-amber-400',
        countdownText: '—',
      };
    }
    if (campaigns.length === 0 || !activeCampaign || (activeCampaign.pending_count === 0 && !activeCampaign.started_at)) {
      return {
        label: 'Auto-Dispatch Engine Ready',
        sub: '5-second automatic sequential dispatcher standing by. No pending campaigns currently queued.',
        dotClass: 'bg-blue-400',
        statusColor: 'text-blue-300',
        countdownText: 'Ready (5s)',
      };
    }
    return {
      label: 'Auto-Dispatch Engine Ready',
      sub: `Ready for automatic 5-second delivery: ${activeCampaign.campaign_name}`,
      dotClass: 'bg-emerald-400',
      statusColor: 'text-emerald-400',
      countdownText: countdownSeconds > 0 ? `${countdownSeconds}s` : 'Ready (5s)',
    };
  };

  const workerInfo = getWorkerStatusInfo();

  return (
    <div className="space-y-6">
      {/* 1. Global Queue Worker State Banner */}
      <div className={`rounded-[14px] p-5 shadow-card border transition-all ${
        syncStatus === 'failed' 
          ? 'bg-rose-950/90 text-white border-rose-500/50' 
          : 'bg-[#172E58] text-white border-[#1456AD]/40'
      }`}>
        <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4 min-w-0">
          <div className="flex items-start sm:items-center gap-3 min-w-0">
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border ${
              syncStatus === 'failed' ? 'bg-rose-900/60 border-rose-400/40 text-rose-300' : 'bg-white/10 border-white/20 text-[#C69A4C]'
            }`}>
              <Server size={20} />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${workerInfo.dotClass}`} />
                <span className={`text-xs font-bold uppercase tracking-wider ${
                  syncStatus === 'failed' ? 'text-rose-300' : 'text-[#C69A4C]'
                }`}>
                  {workerInfo.label}
                </span>
                <span className="text-xs text-slate-300 whitespace-nowrap">
                  • Engine:{' '}
                  {worker?.healthy && worker?.worker_id
                    ? worker.worker_id
                    : autoDispatchSupported && syncStatus === 'synced'
                    ? worker?.dispatch_mode === 'serverless_auto'
                      ? 'Vercel Auto-Dispatch (5s)'
                      : 'API Auto-Dispatch (5s)'
                    : 'unavailable'}
                </span>
              </div>
              <p className="text-xs text-slate-300 mt-0.5">
                {syncStatus !== 'synced' || (!worker?.healthy && !autoDispatchSupported) ? (
                  <span className={syncStatus === 'failed' ? 'text-rose-200' : 'text-slate-300'}>{workerInfo.sub}</span>
                ) : worker?.healthy ? (
                  <>
                    {workerInfo.sub} • Lease: <strong className="text-white font-mono">#{worker.lock_generation ?? '—'}</strong> • Heartbeat: {worker.heartbeat_at ? new Date(worker.heartbeat_at).toLocaleTimeString() : 'Active'}
                  </>
                ) : (
                  <span className="text-slate-200">{workerInfo.sub}</span>
                )}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 w-full md:w-auto justify-between md:justify-end shrink-0">
            {backgroundSyncing && <SyncStatusPill tone="dark" label="Live Sync..." />}

            {/* 5-Second Interval Countdown Display */}
            <div className="bg-black/30 px-3.5 py-1.5 rounded-lg border border-white/10 text-right">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 block">
                Interval Lock
              </span>
              <span className={`text-sm font-mono font-bold ${
                syncStatus !== 'synced' ? 'text-rose-400' :
                countdownSeconds > 0 ? 'text-[#C69A4C]' : 'text-emerald-400'
              }`}>
                {workerInfo.countdownText}
              </span>
            </div>

            <Button
              variant="outline"
              size="sm"
              icon={<Wifi size={14} />}
              onClick={() => setIsDiagnosticsOpen(true)}
              className="bg-white/15 enabled:hover:bg-white/25 text-white border-white/30 focus-visible:ring-[#C69A4C]"
            >
              SMTP Diagnostics
            </Button>

            <Button
              variant="outline"
              size="sm"
              isLoading={refreshing}
              loadingText="Syncing..."
              icon={<RefreshCw size={14} />}
              onClick={() => loadQueueData(false)}
              className="bg-white/15 enabled:hover:bg-white/25 text-white border-white/30 focus-visible:ring-[#C69A4C]"
            >
              Sync
            </Button>
          </div>
        </div>
      </div>

      {/* Honest Persistent Worker vs Serverless Tab-Assisted Advisory */}
      {syncStatus === 'synced' && worker && !worker.is_persistent_worker && (isRunning || isQueued || isAutoDispatching) && (
        <div className="p-3.5 bg-blue-50/90 border border-blue-200 rounded-[12px] text-[#172E58] flex items-start gap-3 text-xs">
          <Server size={18} className="text-[#1456AD] shrink-0 mt-0.5" />
          <div>
            <strong>Serverless Browser-Assisted Dispatch Mode:</strong>{' '}
            No standalone always-on worker process (<code>npm run worker</code>) is currently reporting a heartbeat.
            Keep an authenticated browser tab open on this workspace while sequential 5-second dispatch finishes, or
            deploy the dedicated worker service for tab-closed background sending.
          </div>
        </div>
      )}

      {/* Explicit Auth / DB / API Error Banner */}
      {syncStatus === 'auth_required' && (
        <StateNotice
          kind="auth_required"
          message={syncErrorMessage || undefined}
          statusCode={syncStatusCode}
          errorCode={syncErrorCode}
        />
      )}
      {syncStatus === 'failed' && !isDeviceOnline && (
        <div className="p-4 bg-amber-50 border border-amber-300 rounded-[12px] text-amber-950 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <WifiOff size={20} className="text-amber-700 shrink-0 mt-0.5" />
            <div>
              <h4 className="text-sm font-bold text-amber-900">Your Device Is Offline</h4>
              <p className="text-xs text-amber-800 mt-0.5">
                {worker?.is_persistent_worker
                  ? 'Persistent background worker is active — server-side campaign processing continues even while your device is offline.'
                  : 'Connection lost. No dedicated persistent background worker heartbeat was confirmed; queue progress stays saved in PostgreSQL and will resume once reconnected.'}
              </p>
            </div>
          </div>
          <Button variant="outline" size="sm" onClick={() => loadQueueData(false)}>
            Reconnect Sync
          </Button>
        </div>
      )}
      {syncStatus === 'failed' && isDeviceOnline && (
        <StateNotice
          kind="error"
          title="Worker Connection Interrupted"
          message={syncErrorMessage || undefined}
          statusCode={syncStatusCode}
          errorCode={syncErrorCode}
          onRetry={() => loadQueueData(false)}
        />
      )}

      {/* Daily Sending Limit Reached & Provider Quota Policy Banner */}
      {(isQuotaBlocked || quota?.is_quota_blocked) && (
        <div className="p-4 bg-amber-50 border-2 border-amber-300 rounded-[12px] text-amber-950 space-y-3 shadow-xs">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <ShieldAlert size={22} className="text-amber-700 shrink-0 mt-0.5" />
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="text-sm font-bold text-amber-950">
                    Daily Sending Limit Reached
                  </h4>
                  <Badge variant="warning" size="sm" dot>
                    Scheduled — Waiting for Sending Limit Reset
                  </Badge>
                </div>
                <p className="text-xs text-amber-900 mt-1">
                  {activeCampaign?.pause_reason ||
                    quota?.blocked_reason ||
                    'SMTP provider rejected or restricted further sending due to daily/rolling quota.'}{' '}
                  All <strong>{pending}</strong> remaining recipients are preserved safely as{' '}
                  <strong>Pending</strong> (zero emails marked failed), and cross-campaign bypass for{' '}
                  <span className="font-mono">{quota?.sender_email || 'active sender'}</span> is blocked until reset.
                </p>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-amber-900 mt-2 font-medium">
                  <span>
                    Rolling 24h Window Sent: <strong>{quota?.rolling_window_sent_count ?? sent}</strong> /{' '}
                    {quota?.daily_limit ?? 500}
                  </span>
                  {(activeCampaign?.next_eligible_send_at || quota?.next_eligible_send_at) && (
                    <span>
                      Estimated Eligible Reset:{' '}
                      <strong className="font-mono">
                        {new Date(
                          (activeCampaign?.next_eligible_send_at || quota?.next_eligible_send_at) as string
                        ).toLocaleString()}
                      </strong>{' '}
                      ({quotaCooldownSeconds > 0 ? `${formatDurationCompact(quotaCooldownSeconds * 1000)} remaining` : 'Ready'})
                    </span>
                  )}
                </div>
              </div>
            </div>

            {quota?.available_policies && quota.available_policies.length > 0 && (
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 shrink-0">
                <select
                  aria-label="Sending Provider Quota Policy"
                  value={quota.provider_type}
                  disabled={updatingQuotaPolicy}
                  onChange={(e) =>
                    handleUpdateQuotaPolicy(e.target.value as SenderQuotaState['provider_type'])
                  }
                  className="px-2.5 py-1.5 rounded-lg border border-amber-300 bg-white text-xs font-medium text-[#172E58]"
                >
                  {quota.available_policies.map((p) => (
                    <option key={p.provider_type} value={p.provider_type}>
                      {p.label} ({p.daily_limit}/24h)
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 2. Needs Review / Outcome Unknown Urgent Alert Banner */}
      {isNeedsReview && unknown > 0 && (
        <div className="p-4 bg-amber-50 border-2 border-amber-300 rounded-[12px] text-amber-950 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 shadow-sm">
          <div className="flex items-start gap-3">
            <AlertTriangle size={22} className="text-amber-600 shrink-0 mt-0.5" />
            <div>
              <h4 className="text-sm font-bold text-amber-900">
                Action Required: {unknown} Recipient(s) In Uncertain Delivery State (Outcome Unknown)
              </h4>
              <p className="text-xs text-amber-800 mt-0.5">
                The SMTP connection dropped during socket transmission. To preserve deliverability and prevent duplicate emails, automated retries are paused until an administrator audits the recipient outcome.
              </p>
            </div>
          </div>
          <Button
            variant="gold"
            size="sm"
            onClick={() => {
              const target = recipients.find(r => r.status === 'outcome_unknown') || null;
              setResolvingRecipient(target);
            }}
            className="font-bold shrink-0"
          >
            Review & Resolve Outcome
          </Button>
        </div>
      )}

      {/* Initial Queue Loading Skeletons */}
      {loading && syncStatus === 'syncing' && (
        <div className="space-y-6">
          <CardSkeleton variant="list" />
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7">
              <CardSkeleton variant="list" />
            </div>
            <div className="lg:col-span-5">
              <CardSkeleton variant="list" />
            </div>
          </div>
          <Card>
            <CardHeader
              title="Sequential Queue Buffer & Recipient Ledger"
              subtitle="Checking active worker heartbeats and campaign buffer..."
              action={<SyncStatusPill label="Checking worker health..." />}
            />
            <TableSkeleton rows={5} columns={6} />
          </Card>
        </div>
      )}

      {/* 3. Campaign Selector Tabs & 4. Active Campaign Dispatch Monitor (synced or cached while device offline / temporary rate-limit) */}
      {!loading && (syncStatus === 'synced' || ((syncStatus === 'failed' || !isDeviceOnline) && campaigns.length > 0)) && (
        <>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-1">
            <div className="flex flex-wrap items-center gap-2 overflow-x-auto">
              <span className="text-xs font-semibold text-[#64748B] uppercase tracking-wider shrink-0">
                Bulk Campaigns ({campaigns.length}):
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {campaigns.map((camp) => {
                  const isSelected = camp.id === selectedCampaignId;
                  return (
                    <button
                      key={camp.id}
                      type="button"
                      onClick={() => handleSelectCampaign(camp.id)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium text-left truncate max-w-[220px] snpsu-control-pill ${
                        isSelected
                          ? 'bg-[#172E58] text-white shadow-xs'
                          : 'bg-white text-[#1E293B] hover:bg-slate-100 border border-[#CBD5E1]'
                      }`}
                    >
                      <span className="truncate block">{camp.campaign_name}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {quota && quota.available_policies && quota.available_policies.length > 0 && !isQuotaBlocked && (
              <div className="flex items-center gap-2 shrink-0 text-xs">
                <span className="text-[#64748B] font-medium">Quota Policy:</span>
                <select
                  aria-label="Provider Sending Policy"
                  value={quota.provider_type}
                  disabled={updatingQuotaPolicy}
                  onChange={(e) =>
                    handleUpdateQuotaPolicy(e.target.value as SenderQuotaState['provider_type'])
                  }
                  className="px-2.5 py-1 rounded-lg border border-[#CBD5E1] bg-white text-xs font-medium text-[#172E58]"
                >
                  {quota.available_policies.map((p) => (
                    <option key={p.provider_type} value={p.provider_type}>
                      {p.label} ({quota.rolling_window_sent_count}/{p.daily_limit})
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {activeCampaign ? (
        <div className="bg-[#172E58] rounded-[14px] p-4 sm:p-6 text-white shadow-card border border-[#1456AD]/40 space-y-5">
          <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4 border-b border-white/10 pb-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2 mb-1">
                <Badge
                  variant={
                    isRunning ? 'info' :
                    isDailyLimitPaused ? 'warning' :
                    isNeedsReview ? 'warning' :
                    isPaused ? 'warning' :
                    isCompleted ? 'success' :
                    isCancelled ? 'error' : 'neutral'
                  }
                  size="sm"
                  dot
                >
                  {isRunning ? 'Running Sequential Dispatch' :
                   isDailyLimitPaused ? 'Daily Sending Limit Reached' :
                   isNeedsReview ? 'Needs Administrative Review' :
                   isPaused ? 'Execution Paused' :
                   isCompleted ? 'Campaign Completed' :
                   isCancelled ? 'Campaign Cancelled' : 'Ready in Queue'}
                </Badge>
                <span className="text-xs text-slate-300">
                  • Target: {total} Recipients
                </span>
                {activeCampaign.snapshot_locked_at ? (
                  <span className="inline-flex items-center gap-1 text-[11px] text-emerald-300 font-medium">
                    <Lock size={11} /> Snapshot Locked (v{activeCampaign.content_version || 1})
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-[11px] text-[#C69A4C] font-medium">
                    <Edit3 size={11} /> Content Editable Before Send
                  </span>
                )}
              </div>
              <h2 className="text-xl font-bold tracking-tight">
                {activeCampaign.campaign_name}
              </h2>
              <p className="text-xs text-slate-300 mt-0.5">
                Subject: <strong className="text-white">{activeCampaign.subject}</strong>
              </p>
            </div>

            {/* Campaign Controls */}
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                variant="outline"
                size="md"
                icon={activeCampaign.snapshot_locked_at ? <Eye size={15} /> : <Edit3 size={15} />}
                onClick={() => {
                  setContentModalEditMode(!activeCampaign.snapshot_locked_at && !isRunning);
                  setContentModalOpen(true);
                }}
                className="bg-white/10 hover:bg-white/20 text-white border-white/25"
              >
                {activeCampaign.snapshot_locked_at ? 'View / Revise Content' : 'Edit Content'}
              </Button>

              {isRunning || isQueued ? (
                <Button
                  variant="outline"
                  size="md"
                  isLoading={pendingAction === 'pause'}
                  loadingText="Pausing..."
                  icon={<Pause size={16} />}
                  onClick={handlePause}
                  disabled={actionLoading}
                  className="bg-white/10 hover:bg-white/20 text-white border-white/20"
                >
                  Pause
                </Button>
              ) : isDailyLimitPaused ? (
                <Button
                  variant="gold"
                  size="md"
                  isLoading={pendingAction === 'resume'}
                  loadingText="Resuming..."
                  icon={<Play size={16} />}
                  onClick={handleResume}
                  disabled={actionLoading || quotaCooldownSeconds > 0}
                  title={
                    quotaCooldownSeconds > 0
                      ? `Waiting for provider quota cooldown (${formatDurationCompact(quotaCooldownSeconds * 1000)})`
                      : 'Resume remaining pending recipients'
                  }
                  className="font-bold"
                >
                  {quotaCooldownSeconds > 0
                    ? `Cooldown (${formatDurationCompact(quotaCooldownSeconds * 1000)})`
                    : 'Resume Campaign'}
                </Button>
              ) : isPaused ? (
                <Button
                  variant="gold"
                  size="md"
                  isLoading={pendingAction === 'resume'}
                  loadingText="Resuming..."
                  icon={<Play size={16} />}
                  onClick={handleResume}
                  disabled={actionLoading}
                  className="font-bold"
                >
                  Resume
                </Button>
              ) : isReady ? (
                <Button
                  variant="gold"
                  size="md"
                  isLoading={pendingAction === 'start'}
                  loadingText="Starting..."
                  icon={<Play size={16} />}
                  onClick={handleStart}
                  disabled={actionLoading || pending === 0}
                  className="font-bold shadow-md"
                >
                  Start Sending Bulk Emails
                </Button>
              ) : null}

              {(isRunning || isQueued || isAutoDispatching) && (
                <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-emerald-500/20 border border-emerald-400/30 text-emerald-200 text-xs font-semibold">
                  <LoadingSpinner size="sm" tone="light" label="Auto-dispatching every 5 seconds" />
                  <span>
                    {isQueueStepInFlight
                      ? 'Sending Email...'
                      : countdownSeconds > 0
                      ? `Next in ${countdownSeconds}s`
                      : 'Auto-Dispatching (5s)'}
                  </span>
                </span>
              )}

              <Button
                variant="outline"
                size="md"
                icon={<Square size={16} />}
                onClick={() => setIsCancelModalOpen(true)}
                disabled={actionLoading || isCompleted || isCancelled}
                className="bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 border-rose-400/30"
              >
                Cancel
              </Button>
            </div>
          </div>

          {/* Progress bar & live stats + measured throughput telemetry */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-slate-200">
                Dispatched {sent} of {total} total recipients ({progressPct}%)
              </span>
              <span className="text-[#C69A4C] font-mono font-semibold">
                {pending > 0
                  ? isDailyLimitPaused
                    ? `${pending} pending — Scheduled after limit reset`
                    : `ETA: ~${formatDurationCompact(estimatedRemainingMs)} remaining (5s interval + ~${avgSmtpMs}ms SMTP)`
                  : 'Batch Completed'}
              </span>
            </div>

            <div className="w-full bg-white/10 rounded-full h-3 overflow-hidden p-0.5 border border-white/10">
              <div 
                className={`h-full rounded-full transition-all duration-300 ${
                  isNeedsReview ? 'bg-amber-400' :
                  isDailyLimitPaused || isPaused ? 'bg-amber-400' :
                  isCompleted ? 'bg-emerald-400' :
                  'bg-gradient-to-r from-[#1456AD] via-[#C69A4C] to-emerald-400'
                }`}
                style={{ width: `${progressPct}%` }}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-300 pt-1">
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
                <span>Sent: <strong className="text-white">{sent}</strong></span>
                <span>Pending: <strong className="text-[#C69A4C]">{pending}</strong></span>
                <span>Failed / Bounces: <strong className="text-rose-400">{failed}</strong></span>
                {cancelled > 0 && (
                  <span>Cancelled: <strong className="text-slate-300">{cancelled}</strong></span>
                )}
                {unknown > 0 && (
                  <span className="text-amber-300 font-bold">Outcome Unknown: {unknown}</span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-300 font-mono">
                <span className="inline-flex items-center gap-1">
                  <Gauge size={12} className="text-[#C69A4C]" />
                  Avg SMTP: <strong className="text-white">{performance?.avg_smtp_ms ? `${performance.avg_smtp_ms}ms` : '—'}</strong>
                </span>
                <span>
                  Avg Wait: <strong className="text-white">{performance?.avg_interval_wait_ms ? `${(performance.avg_interval_wait_ms / 1000).toFixed(1)}s` : '5.0s'}</strong>
                </span>
                {performance?.last_successful_at && (
                  <span>
                    Last Sent: <strong className="text-emerald-300">{new Date(performance.last_successful_at).toLocaleTimeString()}</strong>
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <Card className="p-8 text-center text-[#64748B]">
          <Layers size={36} className="mx-auto mb-2 text-slate-300" />
          <p className="font-semibold text-[#172E58]">No campaigns currently in the queue</p>
          <p className="text-xs text-slate-500 mt-1">Import a recipient list to prepare and launch a campaign.</p>
        </Card>
      )}
        </>
      )}

      {/* 5. In-Flight Spotlight & Sequential Execution Protocol */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        {/* In-Flight Recipient Spotlight (7 cols) */}
        <div className="lg:col-span-7 min-w-0 flex flex-col">
          <Card className="h-full flex flex-col border-2 border-[#1456AD]/30 bg-gradient-to-br from-white to-[#F8FAFC]">
            <CardHeader
              title="Sequential In-Flight Spotlight"
              subtitle="Current recipient actively claimed or staged for sequential transmission"
              action={
                <Badge 
                  variant={
                    !isDeviceOnline ? 'warning' :
                    syncStatus === 'failed' ? 'error' :
                    isDailyLimitPaused ? 'warning' :
                    countdownSeconds > 0 ? 'warning' :
                    isRunning ? 'info' : 'neutral'
                  } 
                  dot
                >
                  {!isDeviceOnline ? 'Device Offline' :
                   syncStatus === 'failed' ? 'Connection Lost' :
                   isDailyLimitPaused ? 'Quota Cooldown' :
                   isQueueStepInFlight ? 'Transmitting TLS' :
                   countdownSeconds > 0 ? `Auto-Next (${countdownSeconds}s)` :
                   isRunning || isQueued ? 'Auto-Dispatching' : 'Queue Idle'}
                </Badge>
              }
            />

            {currentInFlight ? (
              <div className="p-4 rounded-[10px] bg-white border border-[#CBD5E1] shadow-xs space-y-3 flex-1">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <span className="text-[10px] font-semibold text-[#64748B] uppercase tracking-wider">
                      Target Recipient
                    </span>
                    <h4 className="text-base font-bold text-[#172E58] truncate">
                      {currentInFlight.recipient_name}
                    </h4>
                    <p className="text-xs font-mono text-[#1456AD] break-all">
                      {currentInFlight.recipient_email}
                    </p>
                  </div>
                  <div className="sm:text-right shrink-0">
                    <span className="text-[10px] font-semibold text-[#64748B] uppercase tracking-wider">
                      Next Attempt In
                    </span>
                    <div className="text-lg font-mono font-bold text-[#C69A4C]">
                      {countdownSeconds > 0 ? `${countdownSeconds}s` : isRunning ? 'SENDING' : 'READY'}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-[#CBD5E1] text-xs">
                  <div>
                    <span className="text-[#64748B] text-[11px] block">Sequential Position:</span>
                    <span className="font-medium text-[#1E293B]">
                      #{sent + 1} of {total}
                    </span>
                  </div>
                  <div>
                    <span className="text-[#64748B] text-[11px] block">Attempt Count:</span>
                    <span className="font-medium text-[#1E293B]">
                      Attempt #{currentInFlight.attempt_count || 1}
                    </span>
                  </div>
                </div>

                {/* Protocol Pipeline Stages (Derived from Real Campaign & Worker State) */}
                <div className="pt-2">
                  <span className="text-[10px] font-semibold text-[#64748B] uppercase tracking-wider block mb-1.5">
                    Dispatch Pipeline Stages
                  </span>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className={`flex items-center gap-1 font-medium ${activeCampaign?.template_snapshot || activeCampaign?.template_id ? 'text-emerald-600' : 'text-slate-400'}`}>
                      <CheckCircle2 size={13} /> 1. Template Snapshot
                    </span>
                    <span className={`flex items-center gap-1 font-medium ${worker?.policy?.smtp_tls_strict && worker?.healthy ? 'text-emerald-600' : 'text-slate-400'}`}>
                      <CheckCircle2 size={13} /> 2. TLS Transport
                    </span>
                    <span className={`flex items-center gap-1.5 ${currentInFlight && worker?.healthy ? 'text-[#1456AD] font-semibold' : 'text-slate-400'}`}>
                      {currentInFlight && worker?.healthy ? (
                        <LoadingSpinner size="sm" label="SMTP handshake in progress" />
                      ) : (
                        <Send size={13} />
                      )}
                      3. SMTP Handshake
                    </span>
                    <span className={`flex items-center gap-1 ${countdownSeconds > 0 ? 'text-[#C69A4C] font-semibold' : 'text-slate-400'}`}>
                      <Clock size={13} /> 4. Interval Pacing
                    </span>
                  </div>
                </div>
              </div>
            ) : (
              <div className="p-6 rounded-[10px] bg-white border border-[#CBD5E1] shadow-xs text-center space-y-2">
                <div className="w-10 h-10 rounded-full bg-slate-100 flex items-center justify-center mx-auto text-slate-400">
                  <Layers size={20} />
                </div>
                <h4 className="text-sm font-semibold text-[#172E58]">No Active In-Flight Recipient</h4>
                <p className="text-xs text-[#64748B] max-w-sm mx-auto">
                  {nextPendingRecipient
                    ? `Next queued recipient: ${nextPendingRecipient.recipient_name} (${nextPendingRecipient.recipient_email}). Click Start Sequential Send to dispatch all recipients automatically every 5 seconds.`
                    : 'No recipient is currently claimed for SMTP dispatch.'}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 mt-2 border-t border-[#CBD5E1] text-xs text-left">
                  <div>
                    <span className="text-[#64748B] text-[11px] block">Sequential Position:</span>
                    <span className="font-medium text-[#1E293B]">—</span>
                  </div>
                  <div>
                    <span className="text-[#64748B] text-[11px] block">Next Attempt:</span>
                    <span className="font-medium text-[#1E293B]">—</span>
                  </div>
                </div>
              </div>
            )}
          </Card>
        </div>

        {/* Interval Policy Card (5 cols) */}
        <div className="lg:col-span-5 min-w-0 flex flex-col">
          <Card className="h-full flex flex-col justify-between">
            <CardHeader
              title="Sequential Delivery Policy"
              subtitle="Verified worker & database throttle telemetry"
              action={<ShieldCheck size={18} className={syncStatus === 'synced' && worker?.healthy ? 'text-emerald-600' : 'text-slate-400'} />}
            />

            <div className="space-y-3 text-xs">
              <div className="p-3 bg-[#F8FAFC] rounded-lg border border-[#CBD5E1] space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[#172E58]">Configured Interval:</span>
                  <span className="font-bold text-[#1456AD] font-mono text-sm">
                    {syncStatus === 'synced' && worker?.policy?.mandatory_interval_seconds
                      ? `${worker.policy.mandatory_interval_seconds}.0 Seconds`
                      : 'Unverified'}
                  </span>
                </div>
                <p className="text-[11px] text-[#64748B]">
                  Enforced via PostgreSQL (<code className="text-xs bg-slate-200 px-1 py-0.5 rounded">next_send_allowed_at</code>) when database and worker are connected.
                </p>
              </div>

              <div className="space-y-2 text-xs">
                <div className="flex justify-between py-1 border-b border-[#CBD5E1]">
                  <span className="text-[#64748B]">Effective Throughput Ceiling</span>
                  <span className="font-semibold text-[#172E58]">
                    {syncStatus === 'synced' && worker?.policy?.mandatory_interval_seconds
                      ? `${Math.floor(60 / worker.policy.mandatory_interval_seconds)} emails / min max`
                      : 'Paused / Unverified'}
                  </span>
                </div>
                <div className="flex justify-between py-1 border-b border-[#CBD5E1]">
                  <span className="text-[#64748B]">Global Lock Fencing</span>
                  {syncStatus !== 'synced' ? (
                    <span className="font-semibold text-rose-600">Unverified</span>
                  ) : worker?.healthy ? (
                    <span className="font-semibold text-emerald-700">Lease Active (#{worker.lock_generation ?? '—'})</span>
                  ) : autoDispatchSupported ? (
                    <span className="font-semibold text-emerald-700">Atomic DB Lock + Auto-Dispatch</span>
                  ) : (
                    <span className="font-semibold text-amber-600">No Active Lease</span>
                  )}
                </div>
                <div className="flex justify-between py-1">
                  <span className="text-[#64748B]">Concurrently Active Workers</span>
                  <span className="font-semibold text-[#1456AD]">
                    {syncStatus === 'synced' && worker
                      ? `${worker.active_workers_count || (isAutoDispatching ? 1 : 0)} Active (Limit: ${worker.policy?.concurrency_limit ?? 1})`
                      : '0 Verified'}
                  </span>
                </div>
              </div>
            </div>
          </Card>
        </div>
      </div>

      {/* 6. Full Campaign Recipient Management (Paginated, Searchable, Add/Import/Delete, Attempt Audit) */}
      {activeCampaign ? (
        <CampaignRecipientsManager
          campaign={activeCampaign}
          onCampaignUpdated={async () => {
            await refreshQueueBadge();
            await loadQueueData(true);
          }}
          onStartBulkMail={handleStart}
          onResolveOutcome={(recipient) => setResolvingRecipient(recipient)}
          syncVersion={queueSyncVersion}
        />
      ) : (
        <Card>
          <CardHeader
            title="Campaign Recipient Management"
            subtitle="Select or import a campaign above to inspect and manage its full recipient list"
          />
          <div className="py-8 text-center text-xs text-[#64748B]">
            No active campaign selected.
          </div>
        </Card>
      )}

      {/* 7. Persistent Queue Audit Trail */}
      {events.length > 0 && (
        <Card>
          <CardHeader
            title="Persistent Queue Audit Trail"
            subtitle="Immutable event logs recorded in queue_events"
            action={<History size={16} className="text-[#1456AD]" />}
          />

          <div className="space-y-2 text-xs">
            {events.slice(0, 8).map((evt) => (
              <div key={evt.id} className="p-2.5 rounded-lg bg-[#F8FAFC] border border-[#CBD5E1] flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="font-mono text-[10px] text-[#64748B] whitespace-nowrap">
                    {new Date(evt.created_at).toLocaleTimeString()}
                  </span>
                  <Badge variant="navy" size="sm">{evt.event_type}</Badge>
                  <span className="text-[#1E293B] font-medium truncate">
                    {evt.event_details?.campaign_name || evt.event_details?.recipient_email || 'Event logged'}
                  </span>
                </div>
                <span className="text-[10px] font-mono text-[#64748B] whitespace-nowrap">
                  Worker: {evt.worker_id || 'system'}
                </span>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Modal: Outcome Unknown Resolution */}
      <Modal
        isOpen={!!resolvingRecipient}
        onClose={() => !actionLoading && setResolvingRecipient(null)}
        title="Resolve Uncertain Delivery Outcome"
        subtitle="Manual administrative resolution for socket timeout / connection drop"
        maxWidth="md"
        footer={
          <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2 w-full">
            <Button variant="outline" size="md" disabled={actionLoading} onClick={() => setResolvingRecipient(null)}>
              Cancel
            </Button>
            <Button 
              variant="gold" 
              size="md" 
              isLoading={pendingAction === 'resolve'}
              loadingText="Resolving..."
              onClick={handleResolveOutcome}
              disabled={actionLoading}
              className="font-bold"
            >
              Confirm Resolution
            </Button>
          </div>
        }
      >
        <div className="space-y-4 text-xs text-[#1E293B]">
          {resolvingRecipient && (
            <>
              <div className="p-3 bg-slate-50 border border-[#CBD5E1] rounded-lg space-y-1">
                <p><strong>Recipient:</strong> {resolvingRecipient.recipient_name} ({resolvingRecipient.recipient_email})</p>
                <p className="text-slate-600"><strong>Reported Reason:</strong> {resolvingRecipient.failure_reason || 'Connection lost during SMTP transmission.'}</p>
              </div>

              <div className="space-y-2">
                <label className="font-semibold block text-[#172E58]">Administrative Determination:</label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setResolutionChoice('sent')}
                    className={`p-3 rounded-lg border text-left transition-all ${
                      resolutionChoice === 'sent'
                        ? 'border-emerald-600 bg-emerald-50 text-emerald-950 font-bold'
                        : 'border-[#CBD5E1] hover:bg-slate-50'
                    }`}
                  >
                    Mark as Sent (Delivered)
                    <span className="block text-[11px] font-normal text-slate-500 mt-0.5">
                      Confirmed in Gmail logs. Do not resend.
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setResolutionChoice('failed')}
                    className={`p-3 rounded-lg border text-left transition-all ${
                      resolutionChoice === 'failed'
                        ? 'border-rose-600 bg-rose-50 text-rose-950 font-bold'
                        : 'border-[#CBD5E1] hover:bg-slate-50'
                    }`}
                  >
                    Mark as Failed (Bounced)
                    <span className="block text-[11px] font-normal text-slate-500 mt-0.5">
                      Did not reach SMTP. Safe to retry.
                    </span>
                  </button>
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="font-semibold block text-[#172E58]">Audit Notes / Reference:</label>
                <textarea
                  value={resolutionNotes}
                  onChange={(e) => setResolutionNotes(e.target.value)}
                  placeholder="e.g. Verified in Gmail outbound sent items. Delivery confirmed."
                  className="w-full h-20 p-2.5 border border-[#CBD5E1] rounded-lg text-xs focus:ring-1 focus:ring-[#1456AD]"
                />
              </div>
            </>
          )}
        </div>
      </Modal>

      {/* Confirmation Modal for Aborting Campaign */}
      <Modal
        isOpen={isCancelModalOpen}
        onClose={() => !actionLoading && setIsCancelModalOpen(false)}
        title="Confirm Campaign Cancellation"
        subtitle="This action will permanently halt pending dispatches for this campaign"
        maxWidth="md"
        footer={
          <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2 w-full">
            <Button variant="outline" size="md" disabled={actionLoading} onClick={() => setIsCancelModalOpen(false)}>
              Keep Sending
            </Button>
            <Button 
              variant="danger" 
              size="md" 
              isLoading={pendingAction === 'cancel'}
              loadingText="Cancelling..."
              onClick={handleCancel}
              disabled={actionLoading}
            >
              Cancel Campaign
            </Button>
          </div>
        }
      >
        <div className="space-y-3 text-xs text-[#1E293B]">
          <p>
            Are you sure you want to cancel the active campaign <strong>"{activeCampaign?.campaign_name}"</strong>?
          </p>
          <div className="p-3 bg-rose-50 border border-rose-200 rounded-lg text-rose-800 space-y-1">
            <p className="font-semibold">{activeCampaign?.sent_count} emails have already been accepted by SMTP.</p>
            <p>The remaining {activeCampaign?.pending_count} recipients will be marked as cancelled in PostgreSQL.</p>
          </div>
        </div>
      </Modal>

      {/* Campaign Content Viewer / Pre-Send Editor / Remainder Revision Modal */}
      {activeCampaign && (
        <CampaignContentModal
          isOpen={contentModalOpen}
          onClose={() => setContentModalOpen(false)}
          campaign={activeCampaign}
          sampleRecipients={recipients}
          initialEditMode={contentModalEditMode}
          onCampaignUpdated={async (updatedCampaign) => {
            setActiveCampaign(updatedCampaign);
            if (updatedCampaign.id !== selectedCampaignId) {
              setSelectedCampaignId(updatedCampaign.id);
            }
            await refreshQueueBadge();
            await loadQueueData(true);
          }}
        />
      )}

      {/* Gmail SMTP Diagnostics Modal */}
      <SmtpDiagnosticsModal
        isOpen={isDiagnosticsOpen}
        onClose={() => setIsDiagnosticsOpen(false)}
        defaultTestEmail={user?.email || quota?.sender_email || ''}
        onToast={(type, title, message) => addToast({ type, title, message })}
      />
    </div>
  );
};
