import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { app } from '../src/app.js';
import { setTestSupabaseClient } from '../src/config/supabase.js';
import { createTestSupabaseClient } from './fixtures/inMemoryTestDb.js';
import { setSmtpTransporter } from '../src/services/smtpService.js';

process.env.NODE_ENV = 'test';

const ADMIN_AUTH = { Authorization: 'Bearer demo-admin-token' };

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    process.stdout.write(`• Testing [${name}]... `);
    await fn();
    console.log('✓ PASSED');
    passed++;
  } catch (err) {
    console.log('✗ FAILED');
    console.error(`  Error in [${name}]:`, err.message);
    if (err.stack) console.error(err.stack);
    failed++;
  }
}

async function apiJson(baseUrl, path, { method = 'GET', body, auth = true, headers = {} } = {}) {
  const reqHeaders = {
    ...(auth ? ADMIN_AUTH : {}),
    ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
    ...headers,
  };
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: reqHeaders,
    body: body ? (body instanceof FormData ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, json };
}

function buildSpreadsheetBlob(rows, bookType = 'xlsx') {
  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Recipients');
  const buf = XLSX.write(wb, { type: 'buffer', bookType });
  return new Blob([buf], {
    type:
      bookType === 'csv'
        ? 'text/csv'
        : bookType === 'xls'
        ? 'application/vnd.ms-excel'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}

console.log('================================================================');
console.log('  SNPSUNEXUS Mail Studio — End-to-End HTTP Audit Test Suite');
console.log('  Testing Live Express HTTP Pipeline Across All 7 Modules');
console.log('================================================================\n');

const testDb = createTestSupabaseClient('seeded');
// Isolate pre-seeded demo active campaigns so this suite owns the queue deterministically
for (const c of testDb._store.campaigns) {
  if (['running', 'queued', 'ready'].includes(c.status)) c.status = 'cancelled';
}
for (const r of testDb._store.campaign_recipients) {
  if (['pending', 'sending'].includes(r.status)) r.status = 'cancelled';
}
setTestSupabaseClient(testDb);

// Track all mocked SMTP dispatches cleanly
const smtpDispatches = [];
let smtpBehavior = 'accept'; // 'accept' | 'reject550' | 'timeout' | 'authfail'

setSmtpTransporter({
  verify: async () => {
    if (smtpBehavior === 'authfail') {
      throw new Error('535 5.7.8 Username and Password not accepted');
    }
    return true;
  },
  sendMail: async (mailOptions) => {
    smtpDispatches.push({
      to: mailOptions.to,
      subject: mailOptions.subject,
      html: mailOptions.html,
      text: mailOptions.text,
      replyTo: mailOptions.replyTo,
    });
    if (smtpBehavior === 'reject550') {
      const err = new Error(`550 5.1.1 <${mailOptions.to}>: Recipient address rejected`);
      err.responseCode = 550;
      throw err;
    }
    if (smtpBehavior === 'timeout') {
      const err = new Error('Connection timeout waiting for socket DATA response');
      err.code = 'ETIMEDOUT';
      throw err;
    }
    return {
      messageId: `<e2e-${smtpDispatches.length}@snpsunexus.test>`,
      accepted: [mailOptions.to],
      rejected: [],
      response: '250 2.0.0 OK',
    };
  },
});

const server = await new Promise((resolve) => {
  const srv = app.listen(0, () => resolve(srv));
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;

try {
  // 1. Auth guards on new endpoints
  await test('1. Unauthenticated requests blocked with 401 on Diagnostics, Batch Rows & Retry Failed', async () => {
    const r1 = await apiJson(baseUrl, '/api/emails/diagnostics', { method: 'POST', body: {}, auth: false });
    const r2 = await apiJson(baseUrl, '/api/imports/00000000-0000-4000-8000-000000000001/rows', {
      method: 'POST',
      body: { recipient_name: 'A', recipient_email: 'a@b.com' },
      auth: false,
    });
    const r3 = await apiJson(baseUrl, '/api/queue/campaigns/00000000-0000-4000-8000-000000000001/retry-failed', {
      method: 'POST',
      auth: false,
    });
    assert.equal(r1.status, 401);
    assert.equal(r2.status, 401);
    assert.equal(r3.status, 401);
  });

  // 2. Individual Compose Send + Bold Greeting Formatting + smtp_duration_ms
  await test('2. POST /api/emails/send validates, formats bold greeting, sends via SMTP, and returns smtp_duration_ms', async () => {
    smtpBehavior = 'accept';
    const beforeLen = smtpDispatches.length;

    const bad = await apiJson(baseUrl, '/api/emails/send', {
      method: 'POST',
      body: {
        recipient_name: 'Test',
        recipient_email: 'not-an-email',
        subject: '',
        html_content: '<p>Hi</p>',
      },
    });
    assert.equal(bad.status, 422);

    const ok = await apiJson(baseUrl, '/api/emails/send', {
      method: 'POST',
      body: {
        recipient_name: 'Adarsh',
        recipient_email: 'adarsh@snpsunexus.test',
        raw_subject: 'Hello {{recipient_name}}',
        subject: 'Hello Adarsh',
        html_content: '<p>Hello Adarsh, Welcome to SNPSUNEXUS!</p>',
        text_content: 'Hello Adarsh,\n\nWelcome to SNPSUNEXUS!',
        idempotency_key: `e2e_indiv_${Date.now()}`,
      },
    });

    assert.equal(ok.status, 200);
    assert.equal(ok.json.success, true);
    assert.ok(typeof ok.json.data.smtp_duration_ms === 'number');
    assert.equal(smtpDispatches.length, beforeLen + 1);
    const sent = smtpDispatches[smtpDispatches.length - 1];
    assert.ok(sent.to.includes('adarsh@snpsunexus.test'));
    assert.ok(sent.html.includes('<strong>Adarsh</strong>'), 'Recipient name should be bold inside greeting');
  });

  // 3. Individual Explicit Bounce & Outcome Unknown HTTP responses
  await test('3. POST /api/emails/send handles 550 bounce and connection timeout accurately', async () => {
    smtpBehavior = 'reject550';
    const bounceRes = await apiJson(baseUrl, '/api/emails/send', {
      method: 'POST',
      body: {
        recipient_name: 'Invalid',
        recipient_email: 'bounce@snpsunexus.test',
        subject: 'Bounce Test',
        text_content: 'Testing explicit bounce handling.',
        idempotency_key: `e2e_bounce_${Date.now()}`,
      },
    });
    assert.equal(bounceRes.status, 502);
    assert.equal(bounceRes.json.status, 'smtp_rejected');

    smtpBehavior = 'timeout';
    const timeoutRes = await apiJson(baseUrl, '/api/emails/send', {
      method: 'POST',
      body: {
        recipient_name: 'Uncertain',
        recipient_email: 'timeout@snpsunexus.test',
        subject: 'Timeout Test',
        text_content: 'Testing uncertain timeout handling.',
        idempotency_key: `e2e_timeout_${Date.now()}`,
      },
    });
    assert.equal(timeoutRes.status, 504);
    assert.equal(timeoutRes.json.status, 'outcome_unknown');
    smtpBehavior = 'accept';
  });

  // 4. Admin SMTP Diagnostics endpoint
  await test('4. POST /api/emails/diagnostics covers verify, authfail, accepted test email & rejected test email', async () => {
    smtpBehavior = 'authfail';
    const rAuth = await apiJson(baseUrl, '/api/emails/diagnostics', { method: 'POST', body: {} });
    assert.equal(rAuth.status, 200);
    assert.equal(rAuth.json.data.connectionStatus, 'Authentication Failed');
    assert.equal(rAuth.json.data.testEmailStatus, 'Delivery Not Yet Verified');

    smtpBehavior = 'accept';
    const rConn = await apiJson(baseUrl, '/api/emails/diagnostics', { method: 'POST', body: { sendTestEmail: false } });
    assert.equal(rConn.json.data.connectionStatus, 'SMTP Connected');
    assert.equal(rConn.json.data.testEmailStatus, 'Delivery Not Yet Verified');

    const rSend = await apiJson(baseUrl, '/api/emails/diagnostics', {
      method: 'POST',
      body: { sendTestEmail: true, testRecipientEmail: 'admin-check@snpsunexus.test', testRecipientName: 'Admin' },
    });
    assert.equal(rSend.json.data.connectionStatus, 'SMTP Connected');
    assert.equal(rSend.json.data.testEmailStatus, 'Test Email Accepted');

    smtpBehavior = 'reject550';
    const rFail = await apiJson(baseUrl, '/api/emails/diagnostics', {
      method: 'POST',
      body: { sendTestEmail: true, testRecipientEmail: 'bad-inbox@snpsunexus.test' },
    });
    assert.equal(rFail.json.data.testEmailStatus, 'Test Email Failed');
    smtpBehavior = 'accept';
  });

  // 5. CSV, XLSX, and XLS file import uploads + Full Name + Email Address validation
  let activeBatchId = null;
  await test('5. POST /api/imports ingests CSV, XLSX, and XLS files cleanly via HTTP multipart upload', async () => {
    for (const [ext, fname] of [
      ['csv', 'students.csv'],
      ['xls', 'students.xls'],
      ['xlsx', 'students.xlsx'],
    ]) {
      const fd = new FormData();
      const blob = buildSpreadsheetBlob(
        [
          { 'Full Name': 'Riya Sharma', 'Email Address': `riya.${ext}@snpsunexus.test` },
          { 'Full Name': 'Aman Verma', 'Email Address': `aman.${ext}@snpsunexus.test` },
          { 'Full Name': 'Dup Aman', 'Email Address': `aman.${ext}@snpsunexus.test` },
          { 'Full Name': 'Broken Row', 'Email Address': 'bad-address' },
        ],
        ext
      );
      fd.append('file', blob, fname);

      const res = await apiJson(baseUrl, '/api/imports', { method: 'POST', body: fd });
      assert.equal(res.status, 201, `Upload failed for ${fname}: ${JSON.stringify(res.json)}`);
      assert.equal(res.json.data.batch.total_rows, 4);
      assert.equal(res.json.data.batch.valid_count, 2);
      assert.equal(res.json.data.batch.duplicate_count, 1);
      assert.equal(res.json.data.batch.invalid_count, 1);
      activeBatchId = res.json.data.batch.id;
    }
  });

  // 6. Batch Recipient Management over HTTP (Add, Append CSV, Edit, Search, Delete Selected)
  await test('6. HTTP Batch Recipient CRUD (Add, Append CSV, Edit Row, Search, Delete Selected)', async () => {
    // Manual add
    const addRes = await apiJson(baseUrl, `/api/imports/${activeBatchId}/rows`, {
      method: 'POST',
      body: { recipient_name: 'Neha Patel', recipient_email: 'neha.patel@snpsunexus.test' },
    });
    assert.equal(addRes.status, 200);
    assert.equal(addRes.json.data.batch.total_rows, 5);
    assert.equal(addRes.json.data.batch.valid_count, 3);

    // Append CSV
    const appendFd = new FormData();
    appendFd.append(
      'file',
      buildSpreadsheetBlob([{ 'Full Name': 'Karan Rao', 'Email Address': 'karan.rao@snpsunexus.test' }], 'csv'),
      'append.csv'
    );
    const appRes = await apiJson(baseUrl, `/api/imports/${activeBatchId}/rows`, { method: 'POST', body: appendFd });
    assert.equal(appRes.status, 200);
    assert.equal(appRes.json.data.batch.total_rows, 6);
    assert.equal(appRes.json.data.batch.valid_count, 4);

    // Search rows for 'neha'
    const searchRes = await apiJson(baseUrl, `/api/imports/${activeBatchId}/rows?search=neha`);
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.json.data.rows.length, 1);
    assert.equal(searchRes.json.data.rows[0].recipient_email, 'neha.patel@snpsunexus.test');

    // Edit the invalid row into a valid row
    const invalidList = await apiJson(baseUrl, `/api/imports/${activeBatchId}/rows?status=invalid`);
    const badRow = invalidList.json.data.rows[0];
    const editRes = await apiJson(baseUrl, `/api/imports/${activeBatchId}/rows/${badRow.id}`, {
      method: 'PATCH',
      body: { recipient_name: 'Fixed Student', recipient_email: 'fixed.student@snpsunexus.test' },
    });
    assert.equal(editRes.status, 200);
    assert.equal(editRes.json.data.row.validation_status, 'valid');
    assert.equal(editRes.json.data.batch.invalid_count, 0);

    // Delete the duplicate row
    const dupList = await apiJson(baseUrl, `/api/imports/${activeBatchId}/rows?status=duplicate`);
    const dupRow = dupList.json.data.rows[0];
    const delRes = await apiJson(baseUrl, `/api/imports/${activeBatchId}/rows`, {
      method: 'DELETE',
      body: { rowIds: [dupRow.id] },
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.data.batch.duplicate_count, 0);
    assert.equal(delRes.json.data.batch.total_rows, 5);
    assert.equal(delRes.json.data.batch.valid_count, 5);
  });

  // 7. Commit Batch with Custom Subject & HTML -> Post-Commit Edit -> Sequential Execution
  let campaignId = null;
  await test('7. Commit Bulk Campaign -> Edit Pre-Send Content & Recipient -> Start -> Step Execution -> Complete', async () => {
    const commitRes = await apiJson(baseUrl, `/api/imports/${activeBatchId}/commit`, {
      method: 'POST',
      body: {
        campaignName: 'HTTP Audit Bulk Campaign',
        idempotencyKey: `e2e_commit_${Date.now()}`,
        subject: 'Initial Subject for {{recipient_name}}',
        html_content: '<p>Hello {{recipient_name}}, Initial custom campaign body.</p>',
        text_content: 'Hello {{recipient_name}}, Initial custom campaign body.',
        startImmediately: false,
      },
    });
    assert.equal(commitRes.status, 201);
    assert.equal(commitRes.json.data.recipients_count, 5);
    campaignId = commitRes.json.data.campaign_id;

    // Edit campaign subject/body post-commit before starting
    const editCamp = await apiJson(baseUrl, `/api/queue/campaigns/${campaignId}/content`, {
      method: 'PATCH',
      body: {
        campaign_name: 'Updated HTTP Audit Bulk Campaign',
        subject: 'Final Subject for {{recipient_name}}',
        html_content: '<p>Hello {{recipient_name}}, Updated verified campaign body!</p>',
        text_content: 'Hello {{recipient_name}}, Updated verified campaign body!',
      },
    });
    assert.equal(editCamp.status, 200);
    assert.equal(editCamp.json.data.subject, 'Final Subject for {{recipient_name}}');

    // Preview saved content
    const previewRes = await apiJson(baseUrl, `/api/queue/campaigns/${campaignId}/preview`, {
      method: 'POST',
      body: { recipient_name: 'Riya Sharma', recipient_email: 'riya.xlsx@snpsunexus.test' },
    });
    assert.equal(previewRes.status, 200);
    assert.ok(previewRes.json.data.rendered_subject.includes('Riya Sharma'));
    assert.ok(previewRes.json.data.rendered_html.includes('<strong>Riya Sharma</strong>'));

    // Add 1 extra recipient inside campaign & edit another pending recipient
    const addCampRec = await apiJson(baseUrl, `/api/queue/campaigns/${campaignId}/recipients`, {
      method: 'POST',
      body: { recipient_name: 'Extra Added', recipient_email: 'extra@snpsunexus.test' },
    });
    assert.equal(addCampRec.status, 201);

    const recList = await apiJson(baseUrl, `/api/queue/campaigns/${campaignId}/recipients?limit=20`);
    assert.equal(recList.json.data.recipients.length, 6);
    const extraRec = recList.json.data.recipients.find((r) => r.recipient_email === 'extra@snpsunexus.test');
    const updRec = await apiJson(baseUrl, `/api/queue/campaigns/${campaignId}/recipients/${extraRec.id}`, {
      method: 'PATCH',
      body: { recipient_name: 'Extra Edited', recipient_email: 'extra.edited@snpsunexus.test' },
    });
    assert.equal(updRec.status, 200);
    assert.equal(updRec.json.data.recipient.recipient_email, 'extra.edited@snpsunexus.test');

    // Start campaign
    const startRes = await apiJson(baseUrl, `/api/queue/campaigns/${campaignId}/start`, { method: 'POST' });
    assert.equal(startRes.status, 200);
    assert.ok(['queued', 'running'].includes(startRes.json.data.status));

    // Process all 6 sequential recipients respecting DB next_send_allowed_at by advancing DB gate inside each test step
    let guard = 0;
    while (guard < 12) {
      guard++;
      const pastIso = new Date(Date.now() - 1000).toISOString();
      for (const w of testDb._store.queue_worker_state) {
        w.next_send_allowed_at = pastIso;
      }
      const campRow = testDb._store.campaigns.find((c) => c.id === campaignId);
      if (campRow) campRow.next_send_allowed_at = pastIso;
      const stepRes = await apiJson(baseUrl, '/api/queue/step', { method: 'POST' });
      assert.equal(stepRes.status, 200);
      if (stepRes.json.data.status === 'idle') break;
      assert.equal(stepRes.json.data.status, 'processed');
    }

    const detailAfter = await apiJson(baseUrl, `/api/queue/campaigns/${campaignId}`);
    assert.equal(detailAfter.json.data.campaign.sent_count, 6);
    assert.equal(detailAfter.json.data.campaign.pending_count, 0);
    assert.equal(detailAfter.json.data.campaign.status, 'completed');
  });

  // 8. Pause / Resume / Retry Failed / Cancel Lifecycle + Outcome Unknown Resolution via HTTP
  await test('8. HTTP Pause, Resume, Retry Failed, Cancel & Outcome Unknown Resolution work cleanly', async () => {
    const fd = new FormData();
    fd.append(
      'file',
      buildSpreadsheetBlob(
        [
          { 'Full Name': 'Fail Candidate', 'Email Address': 'fail-cand@snpsunexus.test' },
          { 'Full Name': 'Cancel Candidate', 'Email Address': 'cancel-cand@snpsunexus.test' },
        ],
        'csv'
      ),
      'lifecycle.csv'
    );
    const up = await apiJson(baseUrl, '/api/imports', { method: 'POST', body: fd });
    const comm = await apiJson(baseUrl, `/api/imports/${up.json.data.batch.id}/commit`, {
      method: 'POST',
      body: {
        campaignName: 'Lifecycle HTTP Campaign',
        idempotencyKey: `e2e_life_${Date.now()}`,
        subject: 'Lifecycle {{recipient_name}}',
        html_content: '<p>Hello {{recipient_name}}, lifecycle body.</p>',
        text_content: 'Hello {{recipient_name}}, lifecycle body.',
      },
    });
    const cId = comm.json.data.campaign_id;

    // Start, then immediately fail 1st recipient via 550
    await apiJson(baseUrl, `/api/queue/campaigns/${cId}/start`, { method: 'POST' });
    smtpBehavior = 'reject550';
    for (const w of testDb._store.queue_worker_state) {
      w.next_send_allowed_at = new Date(Date.now() - 1000).toISOString();
    }
    await apiJson(baseUrl, '/api/queue/step', { method: 'POST' });
    smtpBehavior = 'accept';

    // Pause, Resume, Retry Failed
    const pauseRes = await apiJson(baseUrl, `/api/queue/campaigns/${cId}/pause`, { method: 'POST' });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.json.data.status, 'paused');

    const retryFailedRes = await apiJson(baseUrl, `/api/queue/campaigns/${cId}/retry-failed`, { method: 'POST' });
    assert.equal(retryFailedRes.status, 200);
    assert.equal(retryFailedRes.json.data.requeued_count, 1);

    const resumeRes = await apiJson(baseUrl, `/api/queue/campaigns/${cId}/resume`, { method: 'POST' });
    assert.equal(resumeRes.status, 200);

    // Timeout one recipient -> needs_review, then resolve via HTTP
    smtpBehavior = 'timeout';
    for (const w of testDb._store.queue_worker_state) {
      w.next_send_allowed_at = new Date(Date.now() - 1000).toISOString();
    }
    await apiJson(baseUrl, '/api/queue/step', { method: 'POST' });
    smtpBehavior = 'accept';

    const listUncertain = await apiJson(baseUrl, `/api/queue/campaigns/${cId}/recipients?status=outcome_unknown`);
    assert.equal(listUncertain.json.data.recipients.length, 1);
    const uncertainRecId = listUncertain.json.data.recipients[0].id;

    const resolveRes = await apiJson(baseUrl, `/api/queue/recipients/${uncertainRecId}/resolve-outcome`, {
      method: 'POST',
      body: { resolution: 'sent', notes: 'Verified in admin Sent folder during HTTP audit' },
    });
    assert.equal(resolveRes.status, 200);

    // Cancel remaining recipient
    const cancelRes = await apiJson(baseUrl, `/api/queue/campaigns/${cId}/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.json.data.status, 'cancelled');
  });

  // 9. Activity, Reports, CSV Export & Filtered XLSX Export over HTTP
  await test('9. Activity Ledger, Reports Overview/Timeline/Campaigns & CSV/XLSX Exports work cleanly over HTTP', async () => {
    const actList = await apiJson(baseUrl, '/api/activity?limit=20&search=adarsh');
    assert.equal(actList.status, 200);
    assert.ok(actList.json.data.length >= 1);
    assert.ok('smtp_duration_ms' in actList.json.data[0]);

    const actDetail = await apiJson(baseUrl, `/api/activity/${actList.json.data[0].id}`);
    assert.equal(actDetail.status, 200);
    assert.ok(Array.isArray(actDetail.json.data.attempts));

    const overview = await apiJson(baseUrl, '/api/reports/overview?date_range=all');
    assert.equal(overview.status, 200);
    assert.ok(overview.json.data.total_sent >= 1);

    const timeline = await apiJson(baseUrl, '/api/reports/timeline?days=7');
    assert.equal(timeline.status, 200);

    const camps = await apiJson(baseUrl, '/api/reports/campaigns?limit=10');
    assert.equal(camps.status, 200);

    const csvRes = await fetch(`${baseUrl}/api/reports/export/csv?type=activity&search=adarsh`, {
      headers: ADMIN_AUTH,
    });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes('adarsh@snpsunexus.test'));

    const xlsxRes = await fetch(`${baseUrl}/api/reports/export/xlsx?search=adarsh`, {
      headers: ADMIN_AUTH,
    });
    assert.equal(xlsxRes.status, 200);
    const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
    assert.ok(xlsxBuf.length > 500, 'Generated XLSX workbook should be non-empty');
  });

  // 10. Large 591-Recipient Spreadsheet Import & HTTP Pagination Audit
  await test('10. 591-Recipient CSV Upload + Commit + HTTP Pagination across all 6 pages', async () => {
    const rows591 = Array.from({ length: 591 }, (_, i) => ({
      'Full Name': `Student ${String(i + 1).padStart(3, '0')}`,
      'Email Address': `student.${i + 1}@bulk591.snpsunexus.test`,
    }));
    const fd = new FormData();
    fd.append('file', buildSpreadsheetBlob(rows591, 'csv'), 'audit-591.csv');

    const upRes = await apiJson(baseUrl, '/api/imports', { method: 'POST', body: fd });
    assert.equal(upRes.status, 201);
    assert.equal(upRes.json.data.batch.total_rows, 591);
    assert.equal(upRes.json.data.batch.valid_count, 591);

    const commRes = await apiJson(baseUrl, `/api/imports/${upRes.json.data.batch.id}/commit`, {
      method: 'POST',
      body: {
        campaignName: '591 HTTP Pagination Audit',
        idempotencyKey: `e2e_591_${Date.now()}`,
        subject: 'Hello {{recipient_name}}',
        html_content: '<p>Hello {{recipient_name}}, HTTP 591 scale audit.</p>',
        text_content: 'Hello {{recipient_name}}, HTTP 591 scale audit.',
      },
    });
    assert.equal(commRes.status, 201);
    assert.equal(commRes.json.data.recipients_count, 591);

    const p6 = await apiJson(baseUrl, `/api/queue/campaigns/${commRes.json.data.campaign_id}/recipients?page=6&limit=100`);
    assert.equal(p6.status, 200);
    assert.equal(p6.json.data.pagination.total, 591);
    assert.equal(p6.json.data.recipients.length, 91);
  });
} finally {
  setSmtpTransporter(null);
  await new Promise((resolve) => server.close(resolve));
}

console.log('\n================================================================');
console.log(`  HTTP E2E AUDIT COMPLETED: ${passed}/${passed + failed} PASSED`);
if (failed > 0) {
  console.log(`  FAILURES: ${failed}`);
  process.exit(1);
}
console.log('================================================================\n');
process.exit(0);
