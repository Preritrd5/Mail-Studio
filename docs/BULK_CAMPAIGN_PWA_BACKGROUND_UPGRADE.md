# SNPSUNEXUS Mail Studio — Major Bulk Campaign Management, PWA & Background Processing Upgrade

## 1. Phase 1 Architecture Audit — Root-Cause Defect Report

Before implementing changes, the existing bulk mail pipeline was audited end-to-end across React (`BulkImportView.tsx`, `SendingQueueView.tsx`, `AppContext.tsx`), Express (`importRepository.js`, `queueRepository.js`, `queueService.js`, `worker.js`, `smtpService.js`), and PostgreSQL (`supabase/migrations/`):

1. **Imported recipient names & email addresses not easily accessible afterward**
   - `BulkImportView.tsx` reset `activeBatch` after commit (`commitImport`), and `SendingQueueView.tsx` fetched `GET /api/queue/campaigns/:id` where `queueRepository.getCampaignDetails()` applied `.limit(100)` on `campaign_recipients` without server pagination, search, status filtering, or sorting. For batches such as 591 recipients, 491 recipients were hidden.
2. **Imported campaign subject and body could not be edited**
   - `BulkImportView.tsx` Step 5 required picking a saved template in read-only mode (`template_id` only), and `importRepository.commitBatch()` ignored custom `subject`, `html_content`, or `text_content` overrides. `queueRepository.js` had no pre-send campaign editor endpoint or snapshot lock field (`snapshot_locked_at`).
3. **Bulk sending exceeded 3 hours for 591 recipients**
   - Two issues compounded the theoretical `591 * 5s (~49.3 min)` baseline:
     - `worker.js` slept `1000ms` per idle poll and repeatedly invoked `executeSingleQueueStep()`, causing up to 5–6 redundant `worker_state` Supabase queries inside every 5-second interval wait, plus 5+ sequential queries per email attempt (`claim` + `campaign` + `attempts` + `worker_state` + `recalculateCampaignCounters`).
     - `smtpService.js` opened fresh TLS SMTP handshakes without pooled persistent reuse (`pool: true`, `maxConnections: 1`, `maxMessages: 500`), adding ~1–3s+ per message when latency spiked and lacking per-phase duration instrumentation (`claim_duration_ms`, `render_duration_ms`, `smtp_duration_ms`, `finalize_duration_ms`).
4. **False `"You are offline"` UI status during active sending**
   - `AppContext.tsx` and `SendingQueueView.tsx` treated transient API sync glitches identically to `syncStatus === 'failed'` / `"Worker Offline"` and cleared cached `worker`/`campaigns`/`recipients`, without separating `navigator.onLine` (device offline) from backend worker execution state.
5. **Switching pages or closing the website stopped sending on Vercel/serverless**
   - `api/index.js` runs on stateless serverless Vercel Functions, which terminate after each HTTP response and cannot execute multi-hour continuous loops. An active browser tab in `AppContext.tsx` drove periodic `/api/queue/worker/step` triggers when no standalone `worker.js` process was running, so closing the browser halted execution.
6. **Remaining recipients unclear when provider daily quota limits hit**
   - `smtpService.js` treated `550 5.4.5 Daily user sending quota exceeded` as a recipient-level failure (`outcome: 'failed'`), continuing into the next recipients one by one instead of pausing at the sender level, leaving administrators without a `Daily Sending Limit Reached` state, cooldown timer, or cross-campaign bypass protection.
7. **Stored campaign content not consistently inspectable**
   - `SendingQueueView.tsx` had no modal/drawer rendering stored campaign `subject`, `html_content`, `text_content`, `content_version`, `snapshot_locked_at`, or live personalized previews against actual campaign recipients.

---

## 2. Implemented Architecture & Key Features

### A. Dedicated Campaign Recipient Management (`CampaignRecipientsManager.tsx` & `/api/queue/campaigns/:id/recipients`)
- Server-side paginated (`limit` up to 100/page), searchable (`recipient_name`, `recipient_email`), status-filterable (`all`, `pending`, `sending`, `sent`, `failed`, `outcome_unknown`, `cancelled`), and sortable recipient ledger for batches of any size (including 591+ recipients).
- **Strict Two-Field Schema**: Accepts **Full Name** and **Email Address** only across manual **Add Recipient**, **Import More** (CSV/XLSX/XLS/paste), and recipient editing — zero invented columns.
- **Safe Mutation & Audit Protection**:
  - Deleting `pending` recipients with `0` attempts removes them in prepared/paused campaigns (`deleted`) or cleanly marks them `cancelled` in active/running campaigns while recalculating counters atomically.
  - Historical `sent`, `sending`, `failed`, `outcome_unknown`, or attempted records are strictly audit-protected (`409 RECIPIENT_HISTORY_PROTECTED`).
  - Per-recipient drawer displays attempt ledger (`attempt_number`, `status`, `smtp_message_id`, `failure_reason`, `smtp_duration_ms`, `total_duration_ms`).

### B. Editable Campaign Content Before Sending + Immutable Snapshot Lock (`CampaignContentModal.tsx` & `BulkImportView.tsx`)
- **Bulk Import Step 5** now supports full editing of **Campaign Title**, **Email Subject**, **Visual Blocks**, **HTML Source**, and **Plain-Text Fallback**, initialized from any template or blank custom message with **Live Personalized Preview** populated from staged recipient data and auto-saved locally in IndexedDB.
- **Pre-Send Editing & Snapshot Locking**: Before sending starts (`snapshot_locked_at IS NULL`), `PATCH /api/queue/campaigns/:id/content` updates content and increments `content_version`. Calling `startCampaign` locks `snapshot_locked_at` and captures the immutable snapshot.
- **Remainder Revision Flow**: For started/paused campaigns whose snapshot is locked, administrators can launch **Create Revision for Remaining Recipients**, moving unsent `pending` rows cleanly into a new `ready` campaign without modifying already-sent audit history or sending duplicates.

### C. 591-Recipient Throughput Optimization (Strictly Preserving Mandatory >= 5-Second Interval)
- Preserved the strict database-enforced `>= 5000ms` gap from the completion of one SMTP attempt to the start of the next (`next_send_allowed_at`).
- Enabled persistent pooled SMTP reuse (`pool: true`, `maxConnections: 1`, `maxMessages: 500`) in `smtpService.js` with `closeSmtpTransporter()` on clean shutdown.
- Parallelized DB queries inside `queueRepository.js` (`claimNextRecipient`, `finalizeAttempt`, `recalculateCampaignCounters`) and eliminated redundant DB interval polls inside `worker.js` using local cooldown-target sleep.
- Added per-phase latency instrumentation (`claim_duration_ms`, `render_duration_ms`, `smtp_duration_ms`, `finalize_duration_ms`, `total_duration_ms`, `interval_wait_ms`) and live ETA calculation (`SendingQueueView.tsx` + `BulkImportView.tsx`).
- **Expected Theoretical Timeline for 591 Recipients**:
  - `590 * 5.0s` mandatory interval waits = `49m 10s`
  - Plus pooled SMTP handshakes (`~0.25s - 0.8s/email`) + DB finalize (`~0.1s/email`) = **`~52m - 58m` total** (down from >3 hours under repeated unpooled/redundant loops).

### D. Provider Daily Sending Quota Management (`quotaService.js` & `sender_quota_state`)
- Configurable policies: `gmail_standard` (500/24h), `google_workspace` (2,000/24h), `trial_restricted` (100/24h), `custom_smtp` (1,000/24h).
- `classifySmtpError()` separates `daily_quota_exceeded` (`550 5.4.5`), `temporary_rate_limit` (`421`/`450`), `network_timeout` (`outcome_unknown`), `auth_failure`, and `recipient_rejection`.
- On a daily quota hit:
  1. The current recipient remains `pending` (0 unsent recipients are marked `failed`), and already-sent records stay `sent`.
  2. Active campaigns transition to `paused_daily_limit` (**Daily Sending Limit Reached**) with an estimated rolling-window `next_eligible_send_at`.
  3. Global `sender_quota_state` blocks both cross-campaign dispatch and individual email sends until cooldown expires (`QUOTA_COOLDOWN_ACTIVE`).
  4. **Resume Campaign** unlocks cleanly after cooldown and continues sequentially from the first unsent recipient with zero duplicate sends.

### E. PWA Support, Account-Scoped IndexedDB Drafts & Offline Distinction
- `public/manifest.webmanifest` + square icons (`public/icons/icon-192.png`, `icon-512.png`, `icon-512-maskable.png`).
- `public/sw.js`: Caches approved static shell assets only (`snpsunexus-shell-v1`); strictly bypasses `/api/*`, non-same-origin requests (Supabase auth/DB), WebSockets/HMR, and non-`GET` methods.
- `src/services/indexedDbDraftStore.ts`: Stores Compose & Bulk Import UI drafts in browser IndexedDB keyed by `userId` with 7-day TTL and full purge on sign-out (`AuthContext.tsx`).
- `src/components/layout/OfflineStatusBanner.tsx` & `SendingQueueView.tsx`: Explicitly distinguish **Device Offline** vs **Backend Worker Status** without wiping queue telemetry during temporary client disconnects.

---

## 3. Database Migration & Persistent Worker Deployment

### Step 1: Apply Phase 11 SQL Migration in Supabase
Run [20261130000011_bulk_campaign_quota_and_timing.sql](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/supabase/migrations/20261130000011_bulk_campaign_quota_and_timing.sql) (or the updated [consolidated_schema_migration.sql](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/supabase/consolidated_schema_migration.sql)) in the Supabase SQL Editor. The backend also retains backward-compatible fallbacks (`isSchemaFallbackError`) if queried before SQL execution.

### Step 2: Deploy Independent Background Worker (`backend/src/queue/worker.js`)
Vercel Serverless Functions handle web & `/api/*` requests (`vercel.json`), whereas continuous unattended 5-second bulk sending (continuing when the admin closes all browser tabs/devices) requires running the persistent worker on an always-on host:
- **Docker**: Build and run using [Dockerfile.worker](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/Dockerfile.worker) with `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `GMAIL_USER`, and `GMAIL_APP_PASSWORD` environment variables.
- **Render**: Use [render.yaml](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/render.yaml) (`type: worker`, start command `node backend/src/queue/worker.js`).
- **VPS / systemd / Docker Compose**: `npm run worker`.

---

## 4. Verification Scope & Honest Boundaries

- **Verified Automated Suite**: `node backend/tests/run-full-suite.js` passed **239 / 239 tests across 11 suites** (including 10 new Phase 11 tests covering 591-recipient pagination/search, recipient CRUD + audit protection, content edits + snapshot locking + clone revision, pooled SMTP + per-phase durations, `550 5.4.5` quota pause + cooldown + cross-campaign lock + safe resume, global `WorkerLock` fencing, crash recovery, and manifest/SW security). Note: automated SMTP transmission tests use mocked Nodemailer transports against in-memory Supabase test fixtures.
- **Verified Production Build**: `tsc && vite build` passed with exit code `0`.
- **Verified Standalone Worker vs Live Supabase**: `node backend/src/queue/worker.js` connected to `https://spbxafucskpsjsapkdnt.supabase.co`, executed stale-attempt crash recovery, and respected the active singleton lease held in `queue_worker_state`.
- **Verified Local Browser UI**: Chromium verification on `http://localhost:5173` confirmed 0 console errors, HTTP 200 for `/manifest.webmanifest`, icons, `/sw.js`, SNPSUNEXUS logo, `/sending-queue` route reload persistence, and responsive layout at `1440x900` and `390x844` (tested in unauthenticated sign-in gate state without sending real emails).
- **Not Executed Live (Safety & Quota Boundaries)**: No live 591-email send was transmitted to external inboxes, no live Gmail daily `550 5.4.5` quota exhaustion/cooldown wait was induced on the production Gmail account, and tab-closed unattended sending on Vercel requires deploying the standalone worker container using `Dockerfile.worker` / `render.yaml`.
