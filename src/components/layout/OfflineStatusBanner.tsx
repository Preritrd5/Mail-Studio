import React, { useEffect, useState } from 'react';
import { WifiOff, Server, RefreshCw, Download, CheckCircle2 } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import {
  applyPwaUpdate,
  getPwaState,
  promptInstallApp,
  subscribePwaChanges,
} from '../../services/pwaService';

export const OfflineStatusBanner: React.FC = () => {
  const {
    isDeviceOnline,
    justReconnected,
    lastSyncedAt,
    isBackendWorkerActive,
    isAutoDispatching,
    refreshQueueBadge,
  } = useApp();

  const [pwaState, setPwaState] = useState(getPwaState);

  useEffect(() => {
    return subscribePwaChanges(() => setPwaState(getPwaState()));
  }, []);

  const showOfflineBanner = !isDeviceOnline;
  const showReconnectBanner = isDeviceOnline && justReconnected;
  const showUpdateBanner = pwaState.updateReady;

  if (!showOfflineBanner && !showReconnectBanner && !showUpdateBanner) {
    return null;
  }

  return (
    <div className="space-y-2 mb-4">
      {showUpdateBanner && (
        <div className="px-4 py-2.5 rounded-xl bg-[#172E58] text-white border border-[#C69A4C]/50 flex flex-wrap items-center justify-between gap-2 text-xs shadow-sm">
          <div className="flex items-center gap-2">
            <Download size={15} className="text-[#C69A4C] shrink-0" />
            <span>A newer version of SNPSUNEXUS Mail Studio is ready.</span>
          </div>
          <button
            type="button"
            onClick={() => applyPwaUpdate()}
            className="px-3 py-1 rounded-lg bg-[#C69A4C] text-[#172E58] font-bold hover:brightness-105 cursor-pointer"
          >
            Update Now
          </button>
        </div>
      )}

      {showReconnectBanner && (
        <div className="px-4 py-2 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2">
            <CheckCircle2 size={15} className="text-emerald-600 shrink-0" />
            <span>
              Device reconnected. Server campaign progress and queue telemetry resynchronized
              {lastSyncedAt ? ` (${new Date(lastSyncedAt).toLocaleTimeString()})` : ''}.
            </span>
          </div>
        </div>
      )}

      {showOfflineBanner && (
        <div
          role="status"
          className={`px-4 py-3 rounded-xl border flex flex-wrap items-center justify-between gap-3 text-xs shadow-xs ${
            isBackendWorkerActive
              ? 'bg-[#EEF4FF] border-[#1456AD]/30 text-[#172E58]'
              : 'bg-amber-50 border-amber-300 text-amber-950'
          }`}
        >
          <div className="flex items-start sm:items-center gap-2.5 min-w-0">
            {isBackendWorkerActive ? (
              <Server size={16} className="text-[#1456AD] shrink-0 mt-0.5 sm:mt-0" />
            ) : (
              <WifiOff size={16} className="text-amber-700 shrink-0 mt-0.5 sm:mt-0" />
            )}
            <div className="min-w-0">
              <p className="font-bold">
                {isBackendWorkerActive && isAutoDispatching
                  ? 'Your device is offline. Campaign processing continues on the server.'
                  : isBackendWorkerActive
                  ? 'Your device is offline. Server worker remains active and will continue queued jobs independently.'
                  : 'Connection lost. Worker status temporarily unavailable.'}
              </p>
              <p className="text-[11px] opacity-80 mt-0.5">
                {lastSyncedAt
                  ? `Last synchronized with server at ${new Date(lastSyncedAt).toLocaleTimeString()}.`
                  : 'Pending drafts remain safely cached locally until reconnection.'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void refreshQueueBadge()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white border border-[#CBD5E1] text-[#172E58] font-semibold hover:bg-slate-50 cursor-pointer shrink-0"
          >
            <RefreshCw size={13} />
            <span>Retry Sync</span>
          </button>
        </div>
      )}
    </div>
  );
};

export const InstallPwaButton: React.FC = () => {
  const [canInstall, setCanInstall] = useState(() => getPwaState().canInstall);

  useEffect(() => {
    return subscribePwaChanges(() => setCanInstall(getPwaState().canInstall));
  }, []);

  if (!canInstall) return null;

  return (
    <button
      type="button"
      onClick={() => void promptInstallApp()}
      className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-[#F4F6FA] border border-[#CBD5E1] text-[#172E58] hover:border-[#1456AD] hover:text-[#1456AD] transition-colors cursor-pointer shrink-0"
      title="Install SNPSUNEXUS Mail Studio App"
    >
      <Download size={13} />
      <span>Install App</span>
    </button>
  );
};
