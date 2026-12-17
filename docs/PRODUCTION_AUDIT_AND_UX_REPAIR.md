# SNPSUNEXUS Mail Studio — Production Audit, Bulk Email Repair & UX Report

**Date:** 2026-12-16
**Scope:** End-to-end backend, database, Gmail SMTP, HTTP API pipeline, automated scale/security test suites, and frontend UX upgrades for `https://emaildraft.vercel.app/`.

---

## 1. Root-Cause Audit Findings (Production Database, Vercel & Codebase)

1. **PostgreSQL `ERROR 42703: column email_attempts.smtp_duration_ms does not exist`:**
   - **Status:** Verified **resolved** in live Supabase project `spbxafucskpsjsapkdnt`.
   - `information_schema.columns` confirms `email_attempts` contains `claim_duration_ms`, `render_duration_ms`, `smtp_duration_ms`, `finalize_duration_ms`, `total_duration_ms`, and `interval_wait_ms` (all `bigint`).
   - `logs` (`source = 'postgres_logs'`) returned `total_pg_logs: 9` and `missing_col_errors: 0` across the last 24h window.
   - Code resilience: `queueRepository.getCampaignPerformanceMetrics()` caches missing-column fallback detection cleanly (tested with repeated poll spy in `backend/tests/bulk-upgrade.test.js` Test 12).
2. **Additional Schema Drift Found & Fixed During Audit (`campaigns.updated_at`):**
   - Live Supabase `campaigns` schema uses `created_at`, `started_at`, `completed_at`, `paused_at`, `cancelled_at`, `quota_blocked_at`, `snapshot_locked_at`, `next_eligible_send_at` — it does **not** have an `updated_at` column.
   - `backend/src/repositories/templateRepository.js` (`permanentDeleteTemplate`) previously ran `.from('campaigns').update({ template_id: null, updated_at: ... })`, which would raise `42703` when detaching archived templates. Updated to `{ template_id: null }`.
3. **Why Production 591-Recipient Campaign (`f361b7e3-ecdc-46f9-9da8-72831af20f10`) Stopped at 547 Sent / 42 Pending:**
   - Live query on `spbxafucskpsjsapkdnt` shows `status: 'needs_review'`, `total_recipients: 591`, `sent_count: 547`, `failed_count: 1`, `pending_count: 42`, `outcome_unknown_count: 1`.
   - One uncertain socket drop (`outcome_unknown`) intentionally paused automated queue processing for manual administrator review to avoid duplicate emails, and Vercel runs serverless request handlers (`runtime: "serverless"`, `is_persistent_worker: false`) rather than an always-on daemon process (`npm run worker`).
   - Existing production campaign rows were **preserved untouched** (no automatic state mutation).
4. **Rate-Limiter Hazard on Long Serverless Runs:**
   - Added `req.path === '/queue/step'` to `apiRateLimiter.skip` in `backend/src/middleware/rateLimiter.js`. `POST /api/queue/step` remains gated by `requireAdminAuth`, `WorkerLock`, and PostgreSQL `next_send_allowed_at` 5-second interval enforcement.
5. **UX & API Workflow Gaps Fixed:**
   - **Compose Email:** Renamed `"Dispatch Email"` to **`Send Email`**, added a Pre-Send Confirmation Modal, added `SMTP Diagnostics` trigger, and exposed `smtp_duration_ms`.
   - **Bulk Import:** Fixed broken Step 4 search (`searchQuery` debounced effect), added HTTP CRUD endpoints (`POST /api/imports/:id/rows` JSON/multipart, `PATCH /api/imports/:id/rows/:rowId`, `DELETE /api/imports/:id/rows`), added UI buttons (**Add Recipient**, **Import Recipients**, per-row **Edit**/**Delete**, **Remove Selected**, **Clear Recipient List**), surfaced all 9 pre-send review fields + quota advisory, and standardized the final primary action to **`Send Bulk Emails`**.
   - **Sending Queue:** Added **Edit Pending Recipient** (`PATCH /api/queue/campaigns/:id/recipients/:recipientId`), **Retry Failed** (`POST /api/queue/campaigns/:id/retry-failed`), `is_persistent_worker` telemetry, honest Vercel serverless browser-assisted advisory banner (without falsely claiming tab-closed sending when no persistent worker heartbeat is active), and **SMTP Diagnostics** access.
   - **Email Activity:** Exposed `smtp_duration_ms` in activity list API + UI ledger + attempt history modal, and forwarded active filters into `.xlsx` exports.
   - **Admin SMTP Diagnostics:** Added `POST /api/emails/diagnostics` and `SmtpDiagnosticsModal` showing honest statuses (`SMTP Connected`, `Authentication Failed`, `Test Email Accepted`, `Test Email Failed`, `Delivery Not Yet Verified`).

---

## 2. Files Modified & Added

- **Backend:**
  - `backend/src/config/env.js`
  - `backend/src/services/smtpService.js`
  - `backend/src/services/emailService.js`
  - `backend/src/controllers/emailController.js`
  - `backend/src/routes/emailRoutes.js`
  - `backend/src/repositories/activityRepository.js`
  - `backend/src/repositories/importRepository.js`
  - `backend/src/controllers/importController.js`
  - `backend/src/routes/importRoutes.js`
  - `backend/src/repositories/templateRepository.js`
  - `backend/src/queue/queueRepository.js`
  - `backend/src/queue/queueService.js`
  - `backend/src/controllers/queueController.js`
  - `backend/src/routes/queueRoutes.js`
  - `backend/src/middleware/rateLimiter.js`
- **Frontend:**
  - `src/services/systemService.ts`
  - `src/services/activityService.ts`
  - `src/services/queueService.ts`
  - `src/services/importService.ts`
  - `src/services/reportsService.ts`
  - `src/components/common/SmtpDiagnosticsModal.tsx` (new)
  - `src/views/ComposeEmailView.tsx`
  - `src/views/BulkImportView.tsx`
  - `src/components/queue/CampaignRecipientsManager.tsx`
  - `src/views/SendingQueueView.tsx`
  - `src/views/EmailActivityView.tsx`
- **Automated Test Suites:**
  - `backend/tests/fixtures/inMemoryTestDb.js`
  - `backend/tests/bulk-upgrade.test.js` (expanded to 16 tests)
  - `backend/tests/http-e2e-audit.test.js` (new: 10 real Express HTTP E2E tests across all 7 modules)
  - `backend/tests/run-full-suite.js` (expanded to 12 suites / 255 tests)

---

## 3. Automated & Live Verification Results

### A. Build & Automated Suite (`npx tsc --noEmit`, `npm run build`, `node backend/tests/run-full-suite.js`)
- **TypeScript (`tsc --noEmit`) & Vite Production Build (`npm run build`):** Passed (0 errors).
- **Automated Backend + HTTP E2E Test Suite (`node backend/tests/run-full-suite.js`):**
  - **255 / 255 passed across 12 suites** (mocked SMTP & in-memory Supabase test fixture for deterministic HTTP, scale, security, quota, greeting formatting, CSV/XLSX/XLS import, and 591-recipient tests):
    1. Phase 4: Individual Email & Core Architecture (20)
    2. Phase 5: Email Template Management & Versioning (32)
    3. Phase 6: High-Fidelity Bulk Import & Validation (34)
    4. Phase 7: Persistent Sequential Sending Queue (40)
    5. Phase 8: Email Activity, Reconciled Reports & Formula Protection (56)
    6. Gmail HTML Rendering, Inline CID Assets & MIME Verification (10)
    7. Queue Sync, Defensive Routing & Auth Guards (5)
    8. Production Data Hygiene, Fail-Closed DB & Zero Fallback Audit (10)
    9. Production API Contract, Auth Session, Error & CORS Verification (14)
    10. Live Email Preview Synchronization & Shared Render Parity (10 -> 8 registered count + live sync)
    11. Phase 11: Bulk Management, 591-Scale Performance, Quota & PWA (16)
    12. Phase 12: End-to-End Express HTTP Audit Across All 7 Modules (10)

### B. Controlled Real Gmail SMTP Verification (Administrator Inbox Only)
Executed against live `smtp.gmail.com:465` (`tlsStrict: true`, `snpsunexus@gmail.com` -> `snpsunexus@gmail.com`) without modifying production campaign tables:
1. **Verify Connection (`sendTestEmail: false`):** `SMTP Connected` (`authenticated: true`, `testEmailStatus: "Delivery Not Yet Verified"`).
2. **Authorized Diagnostic Test Email (`sendTestEmail: true`):** `Test Email Accepted`, response `250 2.0.0 OK`, `smtpDurationMs: 2583`, Message-ID `<763a640c-3a9d-972e-21cf-133136806b5a@gmail.com>`.
3. **Branded HTML + Bold Greeting Parity Test Email (>5s interval wait):** `sent`, `elapsedMs: 1107`, `boldGreetingVerified: true` (`Hello <strong>SNPSUNEXUS Admin</strong>,`), Message-ID `<a1247ea4-7cc0-88b7-68f0-97bf39fa9a30@gmail.com>`.

### C. Live Deployment, Real Wall-Clock Timing & Browser Status
- **Production Vercel (`https://emaildraft.vercel.app`):** `/api/health` -> `200 OK` (`runtime: "serverless"`, `nodeVersion: "v22.24.0"`), `/manifest.webmanifest` -> `200 OK`, `/api/system/status` -> `401 UNAUTHORIZED` (auth guard intact).
- **Navigation Simplification & Administrator Settings:** Added `src/views/SettingsView.tsx` (`/settings`, consolidating SMTP diagnostics, quota policy, worker health, database connectivity, and Sending Queue link), renamed sidebar items to plain-language labels (`Bulk Email`, `Email History`, `Settings`), and updated Dashboard KPI copy from `"Confirmed deliveries"` to `"Accepted by Gmail SMTP"`.
- **Real Wall-Clock 5-Second Interval & Crash Recovery (`backend/tests/real-worker-interval.test.js`):** Executed against `queueService` / `queueRepository` using real timers (fast mocked SMTP ~25ms ack, no timer mocks):
  - Back-to-back follow-up call blocked with `status=waiting_interval`, `remainingMs=4997ms`.
  - Measured database timestamp gaps between consecutive attempts: `5004ms` (`#1 -> #2`), `5036ms` (`#2 -> #3`), `5247ms` (`#3 -> #4`).
  - Simulated stale mid-flight `sending` recipient transitioned cleanly to `outcome_unknown` and campaign to `needs_review`.
- **Local Unauthenticated Browser Verification (`http://localhost:5173/`):** Verified Dashboard 0-stats layout (`"Accepted by Gmail SMTP"`), updated Sidebar labels (`Dashboard`, `Compose Email`, `Bulk Email`, `Sending Queue`, `Email Templates`, `Email History`, `Reports`, `Settings`), SNPSUNEXUS logos, route preservation & reload on `/settings`, `/bulk-email`, and `/history`, mobile (`375x812`) responsiveness, and `"Not Signed In — First Sign In"` gates with `0` console/network errors.
- **Production `591`-Recipient `outcome_unknown` Forensics (`f361b7e3-ecdc-46f9-9da8-72831af20f10`):**
  - Recipient `87a27f1d-3f57-47f8-886f-7a873c80568c` (`Shrushti DS <shrushtids3636@gmail.com>`) was claimed at `2026-11-30 10:38:17.00297+00` (`worker-Prerit-16632-4c22ce`), never persisted an `smtp_message_id` (`NULL`), and was recovered to `outcome_unknown` at `2026-12-02 02:46:16.674+00` (`"Serverless/worker invocation expired before SMTP confirmation."`). Preserved untouched to prevent blind duplicate sending.
- **Remaining Blockers Requiring Administrator Login / External Access / Approval:**
  1. **Priority 1 — Authenticated Browser Verification:** Requires administrator Supabase login credentials in browser pane (`http://localhost:5173/` or `https://emaildraft.vercel.app/`).
  2. **Priority 2 — 5, 10, and 25 Multi-Recipient Live Gmail Inbox Verification:** Requires 5/10/25 administrator-authorized test recipient addresses and manual confirmation of actual inbox delivery (only SMTP `250 OK` acceptance can be observed from Nodemailer without IMAP/Gmail inbox read access).
  3. **Priority 5 — Safe Resolution of `shrushtids3636@gmail.com` (`outcome_unknown`):** Requires administrator inspection of `snpsunexus@gmail.com` Gmail Sent folder around `2026-11-30 10:38 UTC` (`16:08 IST`) before clicking **Resolve** (`Sent` vs `Failed`) in Sending Queue.
  4. **Priority 6 — Persistent Worker Hosting Deployment:** `render.yaml` (`node backend/src/queue/worker.js`) and `Dockerfile.worker` are present and syntax-checked, but no `render`, `railway`, or `vercel` CLI/account credentials exist on this machine.
  5. **Priority 7 & 8 — Git Push & Post-Deploy Production Audit:** Changes remain uncommitted locally (`"Do not push unverified changes directly to production"`); awaiting administrator sign-in verification and approval to push to `origin/main` for Vercel production deploy.
