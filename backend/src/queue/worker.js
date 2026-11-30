import { globalWorkerLock } from './workerLock.js';
import { queueRepository } from './queueRepository.js';
import { queueService } from './queueService.js';
import { quotaService } from '../services/quotaService.js';
import { closeSmtpTransporter } from '../services/smtpService.js';
import { config } from '../config/env.js';

let isRunning = true;
let isExecutingStep = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWorker() {
  const workerId = globalWorkerLock.getWorkerId();
  console.log('========================================================');
  console.log('   SNPSUNEXUS Mail Studio — Persistent Background Worker');
  console.log('   Independent Global Sequential Queue Dispatcher');
  console.log('========================================================');
  console.log(`Worker ID:     ${workerId}`);
  console.log(`Process PID:   ${process.pid}`);
  console.log(`Platform:      ${process.platform}`);
  console.log('--------------------------------------------------------');

  try {
    const recovery = await queueRepository.recoverAbandonedAttempts(workerId);
    if (recovery && recovery.recovered_count > 0) {
      console.warn(`[QueueWorker] Recovered ${recovery.recovered_count} abandoned sending attempt(s) to 'outcome_unknown'.`);
    } else {
      console.log('✓ Clean state verified: No abandoned attempts found.');
    }
  } catch (err) {
    console.warn('[QueueWorker] Non-critical recovery check warning:', err.message);
  }

  const lockResult = await globalWorkerLock.acquireLock();
  if (!lockResult.acquired) {
    console.warn(`! Lease acquisition failed: ${lockResult.reason}`);
    console.warn('! Worker will monitor queue state and attempt lease acquisition in background.');
  } else {
    console.log(`✓ Exclusive global worker lease acquired (Lock Generation: ${lockResult.generation})`);
  }

  const shutdown = async (signal) => {
    console.log(`\nReceived ${signal}. Initiating graceful worker shutdown...`);
    isRunning = false;

    let waitCount = 0;
    while (isExecutingStep && waitCount < 15) {
      await sleep(1000);
      waitCount++;
    }

    try {
      closeSmtpTransporter();
      await globalWorkerLock.releaseLock();
      console.log('✓ Worker lease & pooled SMTP transport released gracefully.');
    } catch (err) {
      console.error('Error during shutdown cleanup:', err.message);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // Track next permitted timestamp locally after each attempt so the 5s wait doesn't spam DB polling
  let localNextSendAllowedMs = 0;
  let lastQuotaCheckMs = 0;

  try {
    const initialState = await queueRepository.getWorkerState();
    if (initialState?.next_send_allowed_at) {
      localNextSendAllowedMs = new Date(initialState.next_send_allowed_at).getTime();
    }
  } catch {
    // Fallback cleanly in loop
  }

  console.log('✓ Persistent sequential queue worker loop active (exact 5-second inter-attempt spacing).');

  while (isRunning) {
    try {
      if (!globalWorkerLock.isLockHeld()) {
        const recheck = await globalWorkerLock.acquireLock();
        if (!recheck.acquired) {
          await sleep(5000);
          continue;
        }
        console.log(`✓ Reacquired worker lease (Generation: ${recheck.generation})`);
      }

      // Periodically verify sender-level daily quota state (at most once every 10s when idle)
      if (Date.now() - lastQuotaCheckMs > 10000) {
        const quota = await quotaService.getSenderQuotaState(config.gmailUser || 'unconfigured');
        lastQuotaCheckMs = Date.now();
        if (quota.is_cooldown_active) {
          await sleep(10000);
          continue;
        }
      }

      // Enforce exact 5-second wait locally using persisted target timestamp (avoids 5 redundant DB polls)
      const waitRemainingMs = localNextSendAllowedMs - Date.now();
      if (waitRemainingMs > 0) {
        await sleep(Math.min(waitRemainingMs, 5050));
        continue;
      }

      isExecutingStep = true;
      const claimStart = Date.now();
      const claim = await queueRepository.claimNextRecipient(workerId);
      const claimDurationMs = Date.now() - claimStart;

      if (!claim || !claim.has_work) {
        isExecutingStep = false;
        await sleep(2500);
        continue;
      }

      console.log(
        `\n[QueueWorker] Claimed ${claim.recipient.recipient_email} (Campaign: "${claim.campaign.campaign_name}", Attempt #${claim.attempt_number}, claim=${claimDurationMs}ms)`
      );

      const outcome = await queueService.processClaimedRecipient(claim, workerId, {
        claimDurationMs,
        intervalWaitMs: 5000,
      });

      if (outcome.nextSendAllowedAt) {
        localNextSendAllowedMs = new Date(outcome.nextSendAllowedAt).getTime();
      } else {
        localNextSendAllowedMs = Date.now() + 5000;
      }

      if (outcome.outcome === 'quota_blocked') {
        lastQuotaCheckMs = Date.now();
        console.warn(`[QueueWorker] Provider daily limit reached! Campaigns paused cleanly until ${outcome.nextSendAllowedAt}.`);
      } else {
        console.log(
          `[QueueWorker] Completed (${outcome.outcome.toUpperCase()}) | smtp=${outcome.timings?.smtp_duration_ms ?? '?'}ms total=${outcome.timings?.total_duration_ms ?? '?'}ms | next=${outcome.nextSendAllowedAt}`
        );
      }

      isExecutingStep = false;
    } catch (loopErr) {
      isExecutingStep = false;
      console.error('[QueueWorker] Queue processing error:', loopErr.message);
      await sleep(3000);
    }
  }
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  runWorker().catch((err) => {
    console.error('Fatal worker loop exception:', err);
    process.exit(1);
  });
}

export { runWorker };
