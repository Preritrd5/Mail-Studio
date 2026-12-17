import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTestSupabaseClient } from '../src/config/supabase.js';
import { createTestSupabaseClient } from './fixtures/inMemoryTestDb.js';
import { queueRepository } from '../src/queue/queueRepository.js';
import { queueService, substituteQueuePlaceholders } from '../src/queue/queueService.js';
import {
  createBatch,
  saveBatchRows,
  commitBatch,
  getBatchById,
  getBatchRows,
  addRowsToBatch,
  updateBatchRow,
  deleteBatchRows,
} from '../src/repositories/importRepository.js';
import { quotaService, classifySmtpError } from '../src/services/quotaService.js';
import { executeSendIndividualEmail } from '../src/services/emailService.js';
import { setSmtpTransporter, runSmtpDiagnostics } from '../src/services/smtpService.js';
import { activityRepository } from '../src/repositories/activityRepository.js';
import { WorkerLock } from '../src/queue/workerLock.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');

process.env.NODE_ENV = 'test';
const testClient = createTestSupabaseClient('seeded');
// Isolate seeded demo fixture campaigns from grabbing queue slots during this dedicated Phase 11 test suite
for (const c of testClient._store.campaigns) {
  if (['running', 'queued', 'ready'].includes(c.status)) {
    c.status = 'cancelled';
  }
}
for (const r of testClient._store.campaign_recipients) {
  if (['pending', 'sending'].includes(r.status)) {
    r.status = 'cancelled';
  }
}
setTestSupabaseClient(testClient);

let passedCount = 0;
let failedCount = 0;

async function runTest(name, fn) {
  try {
    process.stdout.write(`• Testing [${name}]... `);
    await fn();
    console.log('✓ PASSED');
    passedCount++;
  } catch (err) {
    console.log('✗ FAILED');
    console.error(`  Error in [${name}]:`, err.message);
    if (err.stack) console.error(err.stack);
    failedCount++;
  }
}

function getTemplateIdFromStore() {
  const active = testClient._store.email_templates.find((t) => t.is_active !== false);
  return active ? active.id : null;
}

async function seedReadyBatchAndCommit({
  fileName,
  recipients,
  campaignName,
  idempotencyKey,
  commitOptions = {},
}) {
  const batch = await createBatch({
    original_filename: fileName,
    file_type: 'csv',
    file_size_bytes: Math.max(256, recipients.length * 48),
    worksheet_name: 'CSV',
    header_row: 1,
    headers: ['Full Name', 'Email Address'],
    ignored_columns: [],
    mapping_config: { nameColumn: 'Full Name', emailColumn: 'Email Address' },
    total_rows: recipients.length,
    valid_count: recipients.length,
    warning_count: 0,
    duplicate_count: 0,
    invalid_count: 0,
    selected_count: recipients.length,
    status: 'Ready',
    created_by: 'test-admin',
  });

  await saveBatchRows(
    batch.id,
    recipients.map((r, idx) => ({
      row_number: idx + 1,
      recipient_name: r.name,
      recipient_email: r.email,
      normalized_email: r.email.toLowerCase(),
      validation_status: 'valid',
      validation_errors: [],
      is_selected: true,
    }))
  );

  return commitBatch(batch.id, {
    campaignName,
    templateId: getTemplateIdFromStore(),
    adminId: 'test-admin',
    idempotencyKey,
    ...commitOptions,
  });
}

console.log('================================================================');
console.log('  SNPSUNEXUS Mail Studio — Phase 11 Bulk Upgrade Test Suite');
console.log('  Verifying 591-Recipient Performance, Recipient CRUD,');
console.log('  Content Snapshot, Quota Pause/Resume, Locking & PWA Safety');
console.log('================================================================\n');

// 1. SMTP error classification accuracy
await runTest('1. classifySmtpError distinguishes daily quota vs transient vs recipient vs socket timeout', async () => {
  const quotaErr = Object.assign(new Error('550-5.4.5 Daily user sending quota exceeded.'), { responseCode: 550 });
  const rateErr = Object.assign(new Error('421 4.7.0 Try again later, closing connection'), { responseCode: 421 });
  const bounceErr = Object.assign(new Error('550 5.1.1 The email account that you tried to reach does not exist'), { responseCode: 550 });
  const netErr = Object.assign(new Error('Connection timeout waiting for socket response'), { code: 'ETIMEDOUT' });

  assert.equal(classifySmtpError(quotaErr).category, 'daily_quota_exceeded');
  assert.equal(classifySmtpError(quotaErr).isQuotaLimit, true);
  assert.equal(classifySmtpError(rateErr).category, 'temporary_rate_limit');
  assert.equal(classifySmtpError(rateErr).isQuotaLimit, false);
  assert.equal(classifySmtpError(bounceErr).category, 'recipient_rejection');
  assert.equal(classifySmtpError(netErr).category, 'network_timeout');
  assert.equal(classifySmtpError(netErr).outcomeType, 'outcome_unknown');
});

// 2. Commit 591 recipients strictly with Full Name + Email Address and editable initial content
let campaign591Id = null;
await runTest('2. Commit 591-recipient campaign with custom subject & HTML/text content', async () => {
  const recipients = Array.from({ length: 591 }, (_, i) => ({
    name: `Recipient ${String(i + 1).padStart(3, '0')}`,
    email: `recipient.${i + 1}@example.com`,
  }));

  const commitRes = await seedReadyBatchAndCommit({
    fileName: '591-recipients.csv',
    recipients,
    campaignName: '591 Scale Performance Batch',
    idempotencyKey: 'commit-591-key',
    commitOptions: {
      subject: 'Update for {{recipient_name}}',
      html_content: '<p>Hello {{recipient_name}}, your email is {{recipient_email}}.</p>',
      text_content: 'Hello {{recipient_name}}, your email is {{recipient_email}}.',
      startImmediately: false,
    },
  });

  assert.ok(commitRes.campaign_id);
  assert.equal(commitRes.recipients_count, 591);
  campaign591Id = commitRes.campaign_id;

  const details = await queueService.getCampaignDetails(campaign591Id);
  assert.equal(details.campaign.total_recipients, 591);
  assert.equal(details.campaign.pending_count, 591);
  assert.equal(details.campaign.subject, 'Update for {{recipient_name}}');
  assert.equal(details.campaign.snapshot_locked_at, null);
});

// 3. Full recipient accessibility across all 591 rows (pagination, search, status, sort)
await runTest('3. Paginated, searchable & sortable access to all 591 recipients', async () => {
  const page1 = await queueService.listCampaignRecipients(campaign591Id, { page: 1, limit: 100 });
  const page6 = await queueService.listCampaignRecipients(campaign591Id, { page: 6, limit: 100 });
  assert.equal(page1.pagination.total, 591);
  assert.equal(page1.recipients.length, 100);
  assert.equal(page6.recipients.length, 91);

  const searchRes = await queueService.listCampaignRecipients(campaign591Id, { search: 'recipient.590@example.com' });
  assert.equal(searchRes.recipients.length, 1);
  assert.equal(searchRes.recipients[0].recipient_name, 'Recipient 590');
});

// 4. Add recipient, import more recipients, delete pending vs reject duplicates
let addedRecipientId = null;
await runTest('4. Add Recipient, Import More, Reject Duplicate & Delete Pending updates campaign totals', async () => {
  const addedRes = await queueService.addCampaignRecipient(
    campaign591Id,
    { recipient_name: 'Extra Member', recipient_email: 'extra.member@example.com', adminId: 'test-admin' }
  );
  addedRecipientId = addedRes.recipient.id;
  assert.equal(addedRes.recipient.recipient_email, 'extra.member@example.com');

  await assert.rejects(
    () => queueService.addCampaignRecipient(campaign591Id, { recipient_name: 'Dup', recipient_email: 'extra.member@example.com', adminId: 'test-admin' }),
    /already exists/i
  );

  const importMore = await queueService.importRecipientsIntoCampaign(
    campaign591Id,
    [
      { 'Full Name': 'Batch Extra 1', 'Email Address': 'batch.extra1@example.com' },
      { 'Full Name': 'Batch Extra Duplicate', 'Email Address': 'extra.member@example.com' },
      { 'Full Name': 'Bad Row', 'Email Address': 'not-an-email' },
    ],
    'Email Address',
    'Full Name',
    'test-admin'
  );
  assert.equal(importMore.added_count, 1);
  assert.equal(importMore.skipped_duplicate_count, 1);
  assert.equal(importMore.invalid_count, 1);

  const extraRec = (await queueService.listCampaignRecipients(campaign591Id, { search: 'batch.extra1@example.com' })).recipients[0];
  const delRes = await queueService.deleteOrCancelCampaignRecipients(
    campaign591Id,
    [addedRecipientId, extraRec.id],
    'test-admin'
  );
  assert.equal(delRes.affected_count, 2);

  const refreshed = await queueService.getCampaignDetails(campaign591Id);
  assert.equal(refreshed.campaign.total_recipients, 591);
});

// 5. Edit campaign subject & body while ready, then lock snapshot automatically when sending starts
await runTest('5. Pre-send campaign content editing, preview & immutable snapshot lock upon start', async () => {
  const edited = await queueService.updateCampaignContent(
    campaign591Id,
    {
      campaign_name: '591 Scale Performance Batch (Edited)',
      subject: 'Final Notice for {{recipient_name}}',
      html_content: '<p>Dear {{recipient_name}}, final updated message.</p>',
      text_content: 'Dear {{recipient_name}}, final updated message.',
      adminId: 'test-admin',
    }
  );
  assert.equal(edited.subject, 'Final Notice for {{recipient_name}}');
  assert.equal(edited.content_version >= 2, true);

  const previewSubject = substituteQueuePlaceholders(edited.subject, {
    recipient_name: 'Recipient 001',
    recipient_email: 'recipient.1@example.com',
  }, edited);
  const previewHtml = substituteQueuePlaceholders(edited.html_content, {
    recipient_name: 'Recipient 001',
    recipient_email: 'recipient.1@example.com',
  }, edited);
  assert.equal(previewSubject, 'Final Notice for Recipient 001');
  assert.ok(previewHtml.includes('Dear Recipient 001, final updated message.'));

  const started = await queueService.startCampaign(campaign591Id, 'test-admin');
  assert.ok(['running', 'queued'].includes(started.status));
  assert.ok(started.snapshot_locked_at, 'snapshot_locked_at must be set once sending starts');

  await assert.rejects(
    () => queueService.updateCampaignContent(campaign591Id, { subject: 'Mutated Subject', adminId: 'test-admin' }),
    /locked/i
  );
});

// 6. Execute all 591 sends with single pooled SMTP mock, persisting phase timing & completing reliably
await runTest('6. Process all 591 recipients with pooled SMTP & persisted per-attempt durations', async () => {
  let sendCount = 0;
  setSmtpTransporter({
    isIdle: () => true,
    close: () => {},
    sendMail: async (mailOptions) => {
      sendCount++;
      return {
        messageId: `<msg-${sendCount}@snpsunexus.test>`,
        accepted: [mailOptions.to],
        rejected: [],
        response: '250 2.0.0 OK',
      };
    },
  });

  const startBench = Date.now();
  for (let i = 0; i < 591; i++) {
    testClient._store.queue_worker_state[0].next_send_allowed_at = new Date(Date.now() - 1000).toISOString();
    const res = await queueService.executeSingleQueueStep('bench-worker-591');
    assert.equal(res.status, 'processed');
    assert.equal(res.result.outcome, 'sent');
  }
  const elapsedMs = Date.now() - startBench;

  assert.equal(sendCount, 591);
  const finalState = await queueService.getCampaignDetails(campaign591Id);
  assert.equal(finalState.campaign.status, 'completed');
  assert.equal(finalState.campaign.sent_count, 591);
  assert.equal(finalState.campaign.pending_count, 0);
  assert.equal(finalState.performance.completed_attempts, 591);
  assert.ok(finalState.performance.last_successful_at);
  assert.ok(elapsedMs < 30000, `Expected 591 mocked iterations in-memory to finish fast, took ${elapsedMs}ms`);
});

// 7. Preserve sent audit trail when deleting recipients + strict >=5s interval enforcement
await runTest('7. Audit protection on sent recipients & strict >=5s interval enforcement', async () => {
  const sentRow = testClient._store.campaign_recipients.find((r) => r.campaign_id === campaign591Id && r.status === 'sent');
  await assert.rejects(
    () => queueService.deleteOrCancelCampaignRecipients(campaign591Id, [sentRow.id], 'test-admin'),
    /protected/i
  );

  testClient._store.queue_worker_state[0].next_send_allowed_at = new Date(Date.now() + 4800).toISOString();
  const waitRes = await queueService.executeSingleQueueStep('interval-check-worker');
  assert.equal(waitRes.status, 'waiting_interval');
  assert.ok(waitRes.remainingMs > 4000 && waitRes.remainingMs <= 5000);
});

// 8. Gmail daily quota detection pauses campaign cleanly, preserves unsent as pending, blocks cross-campaign bypass & resumes safely
await runTest('8. Daily quota error (550 5.4.5) pauses campaign cleanly & blocks bypass until cooldown reset', async () => {
  testClient._store.queue_worker_state[0].next_send_allowed_at = new Date(Date.now() - 1000).toISOString();

  const cRes = await seedReadyBatchAndCommit({
    fileName: 'quota-test.csv',
    recipients: [1, 2, 3, 4, 5, 6].map((n) => ({ name: `Quota User ${n}`, email: `quota.${n}@example.com` })),
    campaignName: 'Quota Protection Batch',
    idempotencyKey: 'quota-commit-1',
    commitOptions: { startImmediately: true },
  });

  const c2Res = await seedReadyBatchAndCommit({
    fileName: 'second-campaign.csv',
    recipients: [1, 2].map((n) => ({ name: `Bypass User ${n}`, email: `bypass.${n}@example.com` })),
    campaignName: 'Bypass Attempt Batch',
    idempotencyKey: 'quota-commit-2',
  });

  let attempts = 0;
  setSmtpTransporter({
    sendMail: async (mailOptions) => {
      attempts++;
      if (attempts <= 2) {
        return { messageId: `<quota-ok-${attempts}@test>`, accepted: [mailOptions.to], rejected: [], response: '250 OK' };
      }
      if (attempts === 3) {
        const qErr = new Error('550-5.4.5 Daily user sending quota exceeded.');
        qErr.responseCode = 550;
        throw qErr;
      }
      return { messageId: `<quota-resumed-${attempts}@test>`, accepted: [mailOptions.to], rejected: [], response: '250 OK' };
    },
  });

  for (let i = 0; i < 2; i++) {
    testClient._store.queue_worker_state[0].next_send_allowed_at = new Date(Date.now() - 1000).toISOString();
    const okStep = await queueService.executeSingleQueueStep('quota-worker');
    assert.equal(okStep.result.outcome, 'sent');
  }

  testClient._store.queue_worker_state[0].next_send_allowed_at = new Date(Date.now() - 1000).toISOString();
  const limitStep = await queueService.executeSingleQueueStep('quota-worker');
  assert.equal(limitStep.status, 'quota_blocked');
  assert.equal(limitStep.result.outcome, 'quota_blocked');

  const pausedDetails = await queueService.getCampaignDetails(cRes.campaign_id);
  assert.equal(pausedDetails.campaign.status, 'paused_daily_limit');
  assert.equal(pausedDetails.campaign.sent_count, 2);
  assert.equal(pausedDetails.campaign.failed_count, 0, 'Remaining unsent recipients must NOT be marked failed');
  assert.equal(pausedDetails.campaign.pending_count, 4, 'Unsent #3-#6 remain strictly pending');

  const cloned = await queueService.cloneCampaignRevision(
    cRes.campaign_id,
    {
      campaign_name: 'Quota Protection Batch (Revision 2)',
      subject: 'Updated Subject for Remaining',
      html_content: '<p>Updated body for remaining recipients</p>',
      adminId: 'test-admin',
    }
  );
  assert.equal(cloned.total_recipients, 4);
  assert.equal(cloned.pending_count, 4);

  // Original campaign keeps its 2 sent records intact and moved its 4 pending rows into revised campaign safely
  const srcAfterClone = await queueService.getCampaignDetails(cRes.campaign_id);
  assert.equal(srcAfterClone.campaign.sent_count, 2);

  await assert.rejects(() => queueService.startCampaign(c2Res.campaign_id, 'test-admin'), /daily sending limit/i);
  const directBlocked = await executeSendIndividualEmail({
    recipient_email: 'direct@example.com',
    recipient_name: 'Direct Recipient',
    subject: 'Quota Check Subject',
    html_content: '<p>Hello Direct Recipient</p>',
    idempotency_key: 'quota-block-individual-1',
  });
  assert.equal(directBlocked.statusCode, 429);
  assert.equal(directBlocked.body.status, 'quota_blocked');
  assert.equal(directBlocked.body.error.code, 'QUOTA_COOLDOWN_ACTIVE');
  await assert.rejects(() => queueService.resumeCampaign(cRes.campaign_id, 'test-admin'), /cooldown/i);

  testClient._store.sender_quota_state[0].next_eligible_send_at = new Date(Date.now() - 1000).toISOString();
  await quotaService.clearQuotaBlock();

  // Start the cloned revision carrying the 4 unsent recipients after quota reset (original #1-#2 never resent!)
  const resumed = await queueService.startCampaign(cloned.id, 'test-admin');
  assert.ok(['running', 'queued'].includes(resumed.status));

  for (let i = 0; i < 4; i++) {
    testClient._store.queue_worker_state[0].next_send_allowed_at = new Date(Date.now() - 1000).toISOString();
    const s = await queueService.executeSingleQueueStep('quota-worker');
    assert.equal(s.status, 'processed');
    assert.equal(s.result.outcome, 'sent');
  }

  const completedRevision = await queueService.getCampaignDetails(cloned.id);
  assert.equal(completedRevision.campaign.status, 'completed');
  assert.equal(completedRevision.campaign.sent_count, 4);
  assert.equal(completedRevision.campaign.pending_count, 0);

  // Verify measured smtp_duration_ms recorded on sent email_attempts rows and null preserved on outcome_unknown
  const revAttempts = testClient._store.email_attempts.filter((a) => a.campaign_id === cloned.id);
  assert.equal(revAttempts.length, 4);
  for (const att of revAttempts) {
    assert.equal(typeof att.smtp_duration_ms, 'number');
    assert.ok(att.smtp_duration_ms >= 0);
  }
});

// 9. Global worker lock exclusivity & crash recovery -> outcome_unknown
await runTest('9. Worker lock exclusivity & crash recovery transitions stale sending to outcome_unknown', async () => {
  // Clear any stale seeded lease so lockA tests fresh acquisition -> mutual exclusion -> release
  testClient._store.queue_worker_state[0].active_worker_id = null;
  testClient._store.queue_worker_state[0].heartbeat_at = null;
  testClient._store.queue_worker_state[0].worker_status = 'idle';

  const lockA = new WorkerLock({ workerId: 'lock-A' });
  const lockB = new WorkerLock({ workerId: 'lock-B' });
  const acqA = await lockA.acquireLock();
  assert.equal(acqA.acquired, true);
  const acqB = await lockB.acquireLock();
  assert.equal(acqB.acquired, false);
  await lockA.releaseLock();

  const committed = await seedReadyBatchAndCommit({
    fileName: 'crash-recovery.csv',
    recipients: [{ name: 'Crash Victim', email: 'crash@example.com' }],
    campaignName: 'Crash Recovery Campaign',
    idempotencyKey: 'crash-1',
  });
  const recRow = testClient._store.campaign_recipients.find((r) => r.campaign_id === committed.campaign_id);
  recRow.status = 'sending';
  recRow.claimed_at = new Date(Date.now() - 3 * 60 * 1000).toISOString();

  const recovered = await queueRepository.recoverAbandonedAttempts('recovery-worker');
  assert.equal(recovered.recovered_count, 1);
  assert.equal(recRow.status, 'outcome_unknown');
  const postRecCampaign = await queueService.getCampaignDetails(committed.campaign_id);
  assert.equal(postRecCampaign.campaign.status, 'needs_review');
});

// 10. PWA Manifest & Service Worker security/cache-exclusion verification
await runTest('10. PWA manifest icons exist and Service Worker excludes API/auth/credentials', async () => {
  const manifestPath = path.join(PROJECT_ROOT, 'public/manifest.webmanifest');
  const swPath = path.join(PROJECT_ROOT, 'public/sw.js');
  assert.ok(fs.existsSync(manifestPath), 'manifest.webmanifest missing');
  assert.ok(fs.existsSync(swPath), 'sw.js missing');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.theme_color, '#172E58');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
  for (const icon of manifest.icons) {
    const iconFile = path.join(PROJECT_ROOT, 'public', icon.src.replace(/^\//, ''));
    assert.ok(fs.existsSync(iconFile), `Missing manifest icon file: ${icon.src}`);
  }

  const swSource = fs.readFileSync(swPath, 'utf8');
  assert.ok(swSource.includes('/api/'), 'sw.js must explicitly bypass /api/ routes');
  assert.ok(swSource.includes('url.origin !== self.location.origin'), 'sw.js must explicitly bypass external origins like Supabase');
  assert.ok(swSource.includes("request.method !== 'GET'"), 'sw.js must only inspect GET requests');
});

// 11. Individual email smtp_duration_ms tracking & NULL preservation on outcome_unknown
await runTest('11. Individual email persists smtp_duration_ms on sent and NULL on outcome_unknown timeout', async () => {
  setSmtpTransporter({
    sendMail: async (mailOptions) => {
      await new Promise((r) => setTimeout(r, 15));
      return { messageId: '<ind-timing-1@test>', accepted: [mailOptions.to], rejected: [], response: '250 OK' };
    },
  });

  const okRes = await executeSendIndividualEmail({
    recipient_email: 'timing.sent@example.com',
    recipient_name: 'Timing Sent',
    subject: 'Timing Individual Test',
    html_content: '<p>Hello Timing Sent</p>',
    idempotency_key: 'ind-timing-sent-1',
  });
  assert.equal(okRes.statusCode, 200);
  const sentAtt = testClient._store.email_attempts.find((a) => a.id === okRes.body.data.attempt_id);
  assert.equal(typeof sentAtt.smtp_duration_ms, 'number');
  assert.ok(sentAtt.smtp_duration_ms >= 0);

  setSmtpTransporter({
    sendMail: async () => {
      const timeoutErr = new Error('Connection timeout waiting for socket response');
      timeoutErr.code = 'ETIMEDOUT';
      throw timeoutErr;
    },
  });

  const dropRes = await executeSendIndividualEmail({
    recipient_email: 'timing.drop@example.com',
    recipient_name: 'Timing Drop',
    subject: 'Timing Timeout Test',
    html_content: '<p>Hello Timing Drop</p>',
    idempotency_key: 'ind-timing-drop-1',
  });
  assert.equal(dropRes.statusCode, 504);
  const dropAtt = testClient._store.email_attempts.find((a) => a.id === dropRes.body.data.attempt_id);
  assert.equal(dropAtt.status, 'outcome_unknown');
  assert.equal(dropAtt.smtp_duration_ms ?? null, null, 'Interrupted outcome_unknown attempt must preserve NULL smtp_duration_ms');
});

// 12. Repeated PostgreSQL 42703 loop prevention via capability cache fallback
await runTest('12. 42703 missing-column error triggers single fallback & caches capability across repeated polls', async () => {
  let selectWithTimingCount = 0;
  let fallbackSelectCount = 0;

  const baseFrom = testClient.from.bind(testClient);
  const spyClient = {
    ...testClient,
    from(table) {
      const builder = baseFrom(table);
      if (table !== 'email_attempts') return builder;
      const origSelect = builder.select.bind(builder);
      builder.select = (spec, opts) => {
        if (typeof spec === 'string' && spec.includes('smtp_duration_ms')) {
          selectWithTimingCount++;
          const q = origSelect(spec, opts);
          q.then = (resolve) =>
            resolve({
              data: null,
              error: { code: '42703', message: 'column email_attempts.smtp_duration_ms does not exist' },
            });
          return q;
        }
        fallbackSelectCount++;
        return origSelect(spec, opts);
      };
      return builder;
    },
  };

  setTestSupabaseClient(spyClient);
  try {
    const first = await queueRepository.getCampaignPerformanceMetrics(campaign591Id);
    assert.equal(first.completed_attempts, 591);

    for (let i = 0; i < 6; i++) {
      const next = await queueRepository.getCampaignPerformanceMetrics(campaign591Id);
      assert.equal(next.completed_attempts, 591);
    }

    assert.equal(selectWithTimingCount, 1, 'Should probe missing column only once before caching fallback');
    assert.equal(fallbackSelectCount, 7, 'All 7 polls should safely serve fallback count without repeating 42703');
  } finally {
    setTestSupabaseClient(testClient);
  }
});

// =========================================================================
// TEST 13: Batch Recipient Management (Add, Append, Edit, Delete, Clear)
// =========================================================================
await runTest('Staged Batch Add, Append, Edit, Remove Selected, Clear List', async () => {
  const batch = await createBatch({
    original_filename: 'manage-test.csv',
    file_type: 'csv',
    file_size_bytes: 256,
    worksheet_name: 'CSV',
    header_row: 1,
    headers: ['Full Name', 'Email Address'],
    ignored_columns: [],
    mapping_config: { nameColumn: 'Full Name', emailColumn: 'Email Address' },
    total_rows: 1,
    valid_count: 1,
    warning_count: 0,
    duplicate_count: 0,
    invalid_count: 0,
    selected_count: 1,
    status: 'Ready',
    created_by: 'test-admin',
  });

  await saveBatchRows(batch.id, [
    {
      row_number: 1,
      recipient_name: 'Initial Person',
      recipient_email: 'initial@example.edu',
      normalized_email: 'initial@example.edu',
      raw_data: { 'Full Name': 'Initial Person', 'Email Address': 'initial@example.edu' },
      normalized_data: { full_name: 'Initial Person', email: 'initial@example.edu' },
      validation_status: 'valid',
      validation_errors: [],
      is_selected: true,
    },
  ]);

  // Add manual + duplicate + invalid via addRowsToBatch
  const added = await addRowsToBatch(batch.id, [
    { recipient_name: 'Manual Add', recipient_email: 'manual@example.edu' },
    { recipient_name: 'Dup Row', recipient_email: 'initial@example.edu' },
    { recipient_name: 'Bad Email', recipient_email: 'not-an-email' },
  ]);
  assert.equal(added.addedCount, 3);
  assert.equal(added.batch.total_rows, 4);
  assert.equal(added.batch.valid_count, 2);
  assert.equal(added.batch.duplicate_count, 1);
  assert.equal(added.batch.invalid_count, 1);

  // Edit invalid row into valid
  const badRow = added.rows.find((r) => r.recipient_email === 'not-an-email');
  assert.ok(badRow);
  const edited = await updateBatchRow(batch.id, badRow.id, {
    recipient_name: 'Fixed Person',
    recipient_email: 'fixed@example.edu',
  });
  assert.equal(edited.row.validation_status, 'valid');
  assert.equal(edited.batch.valid_count, 3);
  assert.equal(edited.batch.invalid_count, 0);

  // Remove duplicate row cleanly
  const dupRow = added.rows.find((r) => r.validation_status === 'duplicate');
  assert.ok(dupRow);
  const removedSingle = await deleteBatchRows(batch.id, { rowIds: [dupRow.id] });
  assert.equal(removedSingle.deletedCount, 1);
  assert.equal(removedSingle.batch.total_rows, 3);
  assert.equal(removedSingle.batch.duplicate_count, 0);

  // Clear all rows while preserving batch
  const cleared = await deleteBatchRows(batch.id, { clearAll: true });
  assert.equal(cleared.deletedAll, true);
  const batchAfterClear = await getBatchById(batch.id);
  assert.equal(batchAfterClear.total_rows, 0);
  assert.equal(batchAfterClear.selected_count, 0);
  const rowsAfterClear = await getBatchRows(batch.id, { page: 1, limit: 20 });
  assert.equal(rowsAfterClear.rows.length, 0);
});

// =========================================================================
// TEST 14: Queue Recipient Edit & Retry Failed Duplicate Protection
// =========================================================================
await runTest('Queue Recipient Edit & Retry Failed Duplicate Protection', async () => {
  const { campaign_id: campaignId } = await seedReadyBatchAndCommit({
    fileName: 'retry-edit-test.csv',
    recipients: [
      { name: 'Pending User', email: 'pending-edit@example.edu' },
      { name: 'Sent User', email: 'sent-keep@example.edu' },
      { name: 'Failed User', email: 'failed-retry@example.edu' },
      { name: 'Unknown User', email: 'unknown-keep@example.edu' },
    ],
    campaignName: 'Edit and Retry Safety Campaign',
    idempotencyKey: `edit_retry_${Date.now()}`,
  });

  const recRows = testClient._store.campaign_recipients.filter((r) => r.campaign_id === campaignId);
  const pendingRow = recRows.find((r) => r.recipient_email === 'pending-edit@example.edu');
  const sentRow = recRows.find((r) => r.recipient_email === 'sent-keep@example.edu');
  const failedRow = recRows.find((r) => r.recipient_email === 'failed-retry@example.edu');
  const unknownRow = recRows.find((r) => r.recipient_email === 'unknown-keep@example.edu');

  sentRow.status = 'sent';
  sentRow.attempt_count = 1;
  failedRow.status = 'failed';
  failedRow.attempt_count = 1;
  failedRow.failure_reason = '421 Temporary bounce';
  unknownRow.status = 'outcome_unknown';
  unknownRow.attempt_count = 1;

  // Edit untried pending recipient succeeds
  const editRes = await queueService.updateCampaignRecipient(campaignId, pendingRow.id, {
    recipient_name: 'Edited Pending Name',
    recipient_email: 'edited-pending@example.edu',
  });
  assert.equal(editRes.recipient.recipient_name, 'Edited Pending Name');
  assert.equal(editRes.recipient.recipient_email, 'edited-pending@example.edu');

  // Edit already-sent recipient is blocked
  await assert.rejects(
    queueService.updateCampaignRecipient(campaignId, sentRow.id, {
      recipient_name: 'Illegal Edit',
      recipient_email: 'illegal@example.edu',
    }),
    /cannot edit/i
  );

  // Retry failed re-queues ONLY explicit failed recipient, never sent or outcome_unknown
  const retryRes = await queueService.retryFailedCampaignRecipients(campaignId);
  assert.equal(retryRes.requeued_count, 1);
  assert.equal(failedRow.status, 'pending');
  assert.equal(failedRow.failure_reason, null);
  assert.equal(sentRow.status, 'sent');
  assert.equal(unknownRow.status, 'outcome_unknown');
});

// =========================================================================
// TEST 15: Admin SMTP Diagnostics Honest Status Reporting
// =========================================================================
await runTest('Admin SMTP Diagnostics Connection, Auth Failure & Test Send Statuses', async () => {
  // 1. Auth failure
  setSmtpTransporter({
    verify: async () => {
      throw new Error('535 5.7.8 Username and Password not accepted');
    },
    sendMail: async () => ({ messageId: 'unused' }),
  });
  const authFail = await runSmtpDiagnostics({ sendTestEmail: false });
  assert.equal(authFail.connectionStatus, 'Authentication Failed');
  assert.equal(authFail.testEmailStatus, 'Delivery Not Yet Verified');
  assert.equal(authFail.authenticated, false);

  // 2. Verify only -> SMTP Connected + Delivery Not Yet Verified
  setSmtpTransporter({
    verify: async () => true,
    sendMail: async () => ({ messageId: '<unused>' }),
  });
  const connOnly = await runSmtpDiagnostics({ sendTestEmail: false });
  assert.equal(connOnly.connectionStatus, 'SMTP Connected');
  assert.equal(connOnly.testEmailStatus, 'Delivery Not Yet Verified');
  assert.equal(connOnly.authenticated, true);

  // 3. Test send accepted
  setSmtpTransporter({
    verify: async () => true,
    sendMail: async () => ({
      messageId: '<diag-ok-1@snpsunexus.test>',
      accepted: ['admin@snpsunexus.test'],
      rejected: [],
      response: '250 2.0.0 OK',
    }),
  });
  const sendOk = await runSmtpDiagnostics({
    sendTestEmail: true,
    testRecipientEmail: 'admin@snpsunexus.test',
    testRecipientName: 'Admin',
  });
  assert.equal(sendOk.connectionStatus, 'SMTP Connected');
  assert.equal(sendOk.testEmailStatus, 'Test Email Accepted');
  assert.ok(typeof sendOk.smtpDurationMs === 'number' && sendOk.smtpDurationMs >= 0);

  // 4. Test send rejected
  setSmtpTransporter({
    verify: async () => true,
    sendMail: async () => {
      throw new Error('550 5.1.1 Mailbox unavailable');
    },
  });
  const sendErr = await runSmtpDiagnostics({
    sendTestEmail: true,
    testRecipientEmail: 'missing@snpsunexus.test',
  });
  assert.equal(sendErr.connectionStatus, 'SMTP Connected');
  assert.equal(sendErr.testEmailStatus, 'Test Email Failed');
});

// =========================================================================
// TEST 16: Worker Persistence Flag & Activity Duration Field Exposure
// =========================================================================
await runTest('Honest is_persistent_worker Flag & Activity smtp_duration_ms Exposure', async () => {
  const health = await queueService.getQueueHealth();
  assert.equal(typeof health.is_persistent_worker, 'boolean');

  const act = await activityRepository.getActivityList({ page: 1, limit: 10 });
  assert.ok(Array.isArray(act.items));
  if (act.items.length > 0) {
    assert.ok('smtp_duration_ms' in act.items[0]);
  }
});

setSmtpTransporter(null);

console.log('\n========================================================');
console.log(`  PHASE 11 UPGRADE TESTS COMPLETED: ${passedCount}/${passedCount + failedCount} PASSED`);
if (failedCount > 0) {
  console.log(`  FAILURES: ${failedCount}`);
  process.exit(1);
}
console.log('========================================================\n');
process.exit(0);
