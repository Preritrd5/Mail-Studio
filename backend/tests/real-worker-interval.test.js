import assert from 'node:assert/strict';
import { setTestSupabaseClient } from '../src/config/supabase.js';
import { createTestSupabaseClient } from './fixtures/inMemoryTestDb.js';
import { queueService } from '../src/queue/queueService.js';
import { queueRepository } from '../src/queue/queueRepository.js';
import { createBatch, saveBatchRows, commitBatch } from '../src/repositories/importRepository.js';
import { setSmtpTransporter } from '../src/services/smtpService.js';

process.env.NODE_ENV = 'test';

const db = createTestSupabaseClient('seeded');
for (const c of db._store.campaigns) {
  if (['running', 'queued', 'ready'].includes(c.status)) c.status = 'cancelled';
}
for (const r of db._store.campaign_recipients) {
  if (['pending', 'sending'].includes(r.status)) r.status = 'cancelled';
}
setTestSupabaseClient(db);

let sendSeq = 0;
setSmtpTransporter({
  verify: async () => true,
  sendMail: async (mailOptions) => {
    sendSeq++;
    await new Promise((r) => setTimeout(r, 25)); // realistic fast SMTP ack
    return {
      messageId: `<real-interval-${sendSeq}@snpsunexus.test>`,
      accepted: [mailOptions.to],
      rejected: [],
      response: '250 2.0.0 OK',
    };
  },
});

console.log('================================================================');
console.log('  SNPSUNEXUS Mail Studio — Real Wall-Clock 5s Interval Verification');
console.log('  Measuring actual recorded attempt timestamps (no timer mocks)');
console.log('================================================================\n');

try {
  // 1. Seed 4 recipients and start campaign
  const batch = await createBatch({
    original_filename: 'real-interval-4.csv',
    file_type: 'csv',
    file_size_bytes: 256,
    worksheet_name: 'CSV',
    header_row: 1,
    headers: ['Full Name', 'Email Address'],
    ignored_columns: [],
    mapping_config: { nameColumn: 'Full Name', emailColumn: 'Email Address' },
    total_rows: 4,
    valid_count: 4,
    warning_count: 0,
    duplicate_count: 0,
    invalid_count: 0,
    selected_count: 4,
    status: 'Ready',
    created_by: 'real-interval-admin',
  });

  await saveBatchRows(
    batch.id,
    [1, 2, 3, 4].map((n) => ({
      row_number: n,
      recipient_name: `Interval Tester ${n}`,
      recipient_email: `interval.${n}@snpsunexus.test`,
      normalized_email: `interval.${n}@snpsunexus.test`,
      validation_status: 'valid',
      validation_errors: [],
      is_selected: true,
    }))
  );

  const commit = await commitBatch(batch.id, {
    campaignName: 'Real Wall-Clock 5s Interval Test',
    adminId: 'real-interval-admin',
    idempotencyKey: `real_interval_${Date.now()}`,
    subject: 'Interval Audit {{recipient_name}}',
    html_content: '<p>Hello {{recipient_name}}, timing test.</p>',
    text_content: 'Hello {{recipient_name}}, timing test.',
    startImmediately: true,
  });

  const campaignId = commit.campaign_id;

  // Clear any prior worker throttle before test start
  for (const w of db._store.queue_worker_state) {
    w.next_send_allowed_at = new Date(Date.now() - 1000).toISOString();
    w.worker_status = 'idle';
  }

  // First immediate dispatch must process recipient #1
  const firstStep = await queueService.executeSingleQueueStep('real-clock-worker-1');
  assert.equal(firstStep.status, 'processed');

  // Immediate back-to-back call MUST be blocked by 5-second interval lock
  const blockedStep = await queueService.executeSingleQueueStep('real-clock-worker-1');
  assert.equal(blockedStep.status, 'waiting_interval', 'Immediate next call must enforce 5s wait');
  assert.ok(blockedStep.remainingMs >= 4000, `Expected >=4000ms wait remaining, got ${blockedStep.remainingMs}ms`);
  console.log(`• Immediate follow-up blocked cleanly: status=${blockedStep.status}, remainingMs=${blockedStep.remainingMs}ms`);

  // Process remaining 3 recipients using REAL wall-clock waiting
  let completed = false;
  const maxDeadline = Date.now() + 30000;
  while (!completed && Date.now() < maxDeadline) {
    await new Promise((r) => setTimeout(r, 250));
    const step = await queueService.executeSingleQueueStep('real-clock-worker-1');
    if (step.status === 'processed') {
      console.log(`• Dispatched step cleanly at ${new Date().toISOString()}`);
    } else if (step.status === 'idle') {
      completed = true;
    }
  }

  const attempts = db._store.email_attempts
    .filter((a) => a.campaign_id === campaignId)
    .sort((a, b) => new Date(a.started_at).getTime() - new Date(b.started_at).getTime());

  assert.equal(attempts.length, 4, `Expected 4 attempts, got ${attempts.length}`);

  for (let i = 1; i < attempts.length; i++) {
    const prevCompletedMs = new Date(attempts[i - 1].completed_at).getTime();
    const currStartedMs = new Date(attempts[i].started_at).getTime();
    const gapMs = currStartedMs - prevCompletedMs;
    console.log(
      `• Gap #${i} -> #${i + 1}: completed=${attempts[i - 1].completed_at}, next_started=${attempts[i].started_at}, gap=${gapMs}ms`
    );
    assert.ok(gapMs >= 5000, `Interval violation between attempt #${i} and #${i + 1}: gapMs=${gapMs}ms < 5000ms`);
  }

  const camp = db._store.campaigns.find((c) => c.id === campaignId);
  assert.equal(camp.status, 'completed');
  assert.equal(camp.sent_count, 4);

  // 2. Verify Worker Crash & Restart Recovery transitions stale 'sending' to 'outcome_unknown' without blind resend
  const crashBatch = await createBatch({
    original_filename: 'crash-recover.csv',
    file_type: 'csv',
    file_size_bytes: 128,
    worksheet_name: 'CSV',
    header_row: 1,
    headers: ['Full Name', 'Email Address'],
    ignored_columns: [],
    mapping_config: { nameColumn: 'Full Name', emailColumn: 'Email Address' },
    total_rows: 2,
    valid_count: 2,
    warning_count: 0,
    duplicate_count: 0,
    invalid_count: 0,
    selected_count: 2,
    status: 'Ready',
    created_by: 'real-interval-admin',
  });
  await saveBatchRows(crashBatch.id, [
    { row_number: 1, recipient_name: 'InFlight Crash', recipient_email: 'crash1@snpsunexus.test', normalized_email: 'crash1@snpsunexus.test', validation_status: 'valid', validation_errors: [], is_selected: true },
    { row_number: 2, recipient_name: 'Still Pending', recipient_email: 'crash2@snpsunexus.test', normalized_email: 'crash2@snpsunexus.test', validation_status: 'valid', validation_errors: [], is_selected: true },
  ]);
  const crashCommit = await commitBatch(crashBatch.id, {
    campaignName: 'Worker Crash Recovery Audit',
    adminId: 'real-interval-admin',
    idempotencyKey: `crash_recover_${Date.now()}`,
    subject: 'Recovery Test',
    html_content: '<p>Hello {{recipient_name}}, recovery check.</p>',
    text_content: 'Hello {{recipient_name}}, recovery check.',
    startImmediately: true,
  });

  const inflightRecip = db._store.campaign_recipients.find(
    (r) => r.campaign_id === crashCommit.campaign_id && r.recipient_email === 'crash1@snpsunexus.test'
  );
  inflightRecip.status = 'sending';
  inflightRecip.attempt_count = 1;
  inflightRecip.claimed_at = new Date(Date.now() - 120000).toISOString();
  inflightRecip.claimed_by_worker = 'crashed-worker-old';

  const recRes = await queueRepository.recoverAbandonedAttempts('restarted-worker-new', 45000);
  assert.ok(recRes.recovered_count >= 1);
  assert.equal(inflightRecip.status, 'outcome_unknown', 'Interrupted slot must become outcome_unknown');

  const crashCamp = db._store.campaigns.find((c) => c.id === crashCommit.campaign_id);
  assert.equal(crashCamp.status, 'needs_review', 'Campaign must pause for review when outcome_unknown exists');
  console.log('✓ Worker crash recovery verified: stale sending -> outcome_unknown, campaign -> needs_review');

  console.log('\n✓ REAL 5-SECOND INTERVAL & WORKER RECOVERY AUDIT PASSED (0 VIOLATIONS)');
} finally {
  setSmtpTransporter(null);
}
process.exit(0);
