# SNPSUNEXUS Mail Studio — PostgreSQL `42703` Schema Drift Fix & Audit Report

## 1. Root Cause of `ERROR 42703: column email_attempts.smtp_duration_ms does not exist`

1. **Unapplied Production Schema Migration**:
   - Commit `2b7af24` introduced Phase 11 backend queries referencing `email_attempts.smtp_duration_ms` (alongside sibling duration columns `claim_duration_ms`, `render_duration_ms`, `finalize_duration_ms`, `total_duration_ms`, `interval_wait_ms`) and added [20261130000011_bulk_campaign_quota_and_timing.sql](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/supabase/migrations/20261130000011_bulk_campaign_quota_and_timing.sql) in Git, **but that migration had not yet been applied to the production Supabase database (`spbxafucskpsjsapkdnt`)**.
   - Production `supabase_migrations.schema_migrations` only contained the initial 9 migrations (`20261128003755` through `20261128004257`). Local automated suites passed because [inMemoryTestDb.js](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/backend/tests/fixtures/inMemoryTestDb.js) mirrored the upgraded schema, whereas live Postgres returned `42703`.
2. **Repeated Error Loop (~16 Errors/Minute)**:
   - The **Sending Queue** view ([SendingQueueView.tsx](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/src/views/SendingQueueView.tsx)) polls `GET /api/queue/campaigns/:id` every `3` seconds during active monitoring.
   - `QueueRepository.getCampaignDetails()` calls `getCampaignPerformanceMetrics()` ([queueRepository.js](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/backend/src/queue/queueRepository.js)), which executed `SELECT status, started_at, completed_at, smtp_duration_ms, ... FROM email_attempts`.
   - `isSchemaFallbackError()` originally checked `PGRST204` (`Could not find the ...`) but missed PostgreSQL SQLSTATE `42703` (`undefined_column`), and lacked a negative capability cache — causing every 3-second poll to fail against Postgres repeatedly instead of falling back cleanly once.

---

## 2. All Files Referencing `email_attempts.smtp_duration_ms`

- [backend/src/queue/queueRepository.js](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/backend/src/queue/queueRepository.js): `recordAttemptTimings()`, `finalizeAttempt()`, `getCampaignPerformanceMetrics()` (`SELECT`, `UPDATE`)
- [backend/src/queue/queueService.js](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/backend/src/queue/queueService.js): `processClaimedRecipient()` (calculates `smtpDurationMs` for queue sends)
- [backend/src/queue/worker.js](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/backend/src/queue/worker.js): logs `smtp=${outcome.timings?.smtp_duration_ms ?? '?'}ms`
- [backend/src/repositories/emailRepository.js](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/backend/src/repositories/emailRepository.js) & [backend/src/services/emailService.js](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/backend/src/services/emailService.js): `finalizeEmailRecords()` (synchronized to also persist `smtp_duration_ms` on individual sends, with `NULL` preserved on `outcome_unknown` and `42703` fallback)
- [backend/src/services/smtpService.js](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/backend/src/services/smtpService.js): measures `Date.now() - smtpStartMs` on explicit SMTP acceptance (`sent`) and rejection (`failed`), and preserves `smtpDurationMs: null` on uncertain/timed-out connections (`outcome_unknown`)
- [src/services/queueService.ts](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/src/services/queueService.ts) & [src/components/queue/CampaignRecipientsManager.tsx](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/src/components/queue/CampaignRecipientsManager.tsx): `EmailAttemptRecord.smtp_duration_ms` display
- [supabase/migrations/20261130000011_bulk_campaign_quota_and_timing.sql](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/supabase/migrations/20261130000011_bulk_campaign_quota_and_timing.sql) & [supabase/consolidated_schema_migration.sql](file:///c:/Users/Ananya/SNPSUNEXUS-Mail-Studio/supabase/consolidated_schema_migration.sql)

---

## 3. Production Schema Audit Findings (Before Fix on `spbxafucskpsjsapkdnt`)

| Table / Object | Production State Before Fix | Action Taken |
|---|---|---|
| `email_attempts` | Had 11 columns (`id`, `campaign_id`, `recipient_id`, `attempt_number`, `status`, `smtp_message_id`, `failure_reason`, `started_at`, `completed_at`, `created_at`, `worker_id`); `557` existing rows; missing all 6 duration columns | Added nullable `BIGINT` columns (`claim_duration_ms`, `render_duration_ms`, `smtp_duration_ms`, `finalize_duration_ms`, `total_duration_ms`, `interval_wait_ms`) with `>= 0` CHECK constraints + `idx_email_attempts_campaign_status_completed`; preserved all `557` rows with `NULL` |
| `campaigns` | Missing `html_content`, `text_content`, `content_version`, `snapshot_locked_at`, `pause_reason`, `quota_blocked_at`, `next_eligible_send_at`, `cancelled_count`; `campaigns_status_check` lacked `'paused_daily_limit'` | Added all 8 columns safely (`IF NOT EXISTS`) and updated `campaigns_status_check` to include `'paused_daily_limit'` |
| `campaign_recipients` | Missing `deferred_reason` | Added `deferred_reason TEXT` |
| `sender_quota_state` | Missing table (`PGRST205`) | Created `public.sender_quota_state` with RLS enabled, admin policies, and explicit `GRANT`s |
| RPCs (`sync_campaign_counters`, `claim_next_queue_recipient`) | Pre-Phase-11 versions without `cancelled_count`, `snapshot_locked_at`, or `sender_quota_state` cooldown guard | Replaced cleanly with `CREATE OR REPLACE FUNCTION` + `NOTIFY pgrst, 'reload schema'` |
| `delete_email_template_permanently` (Migration 000009) | Not present in `pg_proc` on production (`templateRepository.js` safely falls back on `PGRST202`) | Documented; `execute_sql` blocked `DELETE FROM` inside function DDL due to interactive confirmation auto-cancel — can be pasted cleanly in Supabase SQL Editor if needed |
| `email_templates`, `import_batches`, `import_batch_rows`, `queue_worker_state`, `queue_events`, `admin_users`, `app_settings` | Matched expected application columns cleanly | Verified intact |

---

## 4. Accurate SMTP Duration Semantics

- **Elapsed SMTP Time Only**: `smtp_duration_ms` measures solely `transporter.sendMail(mailOptions)` start-to-completion time (`BIGINT`, milliseconds, `CHECK (smtp_duration_ms IS NULL OR smtp_duration_ms >= 0)`).
- **Separated from 5-Second Queue Delay**: The mandatory `next_send_allowed_at = attempt_completed_at + 5 seconds` waiting delay is stored separately in `queue_worker_state.next_send_allowed_at` and logged in `interval_wait_ms` — never folded into `smtp_duration_ms`.
- **Null Preservation**: All `557` historical `email_attempts` rows retain `smtp_duration_ms = NULL` (no fabricated defaults or approximations), and interrupted `outcome_unknown` sends preserve `NULL`.

---

## 5. Verification & Deployment Status

1. **Production DDL Verification (`spbxafucskpsjsapkdnt`)**:
   - `information_schema.columns` confirmed all 6 `BIGINT` nullable timing columns on `email_attempts`, all 8 new columns on `campaigns`, `deferred_reason` on `campaign_recipients`, and `sender_quota_state`.
   - `pg_constraint` confirmed all 6 `email_attempts_*_nonneg` check constraints and updated `campaigns_status_check`.
   - Row preservation confirmed: `email_attempts` remained `557` rows (`557` historical `smtp_duration_ms IS NULL`), `campaigns` = `6`, `campaign_recipients` = `597`.
2. **Production PostgREST & Query Logs**:
   - Live Node/PostgREST verification via `supabaseAdmin` returned `OK` across `email_attempts.smtp_duration_ms`, `campaigns.html_content`, `campaign_recipients.deferred_reason`, `sender_quota_state`, `queueService.getCampaignDetails()` (`completed_attempts: 549`, `avg_smtp_ms: 1543`), `ReportsRepository.getOverviewMetrics('7d')`, and `ActivityRepository.getActivityList()`.
   - Re-querying Supabase `postgres_logs` after applying the DDL and running live backend queries returned `[]` (zero new `42703` errors).
3. **Advisors Notes**:
   - `get_advisors` (`performance`) flagged `multiple_permissive_policies` on `public.sender_quota_state` (`{sender_quota_state_select, sender_quota_state_write}`); repository SQL files were updated to consolidate onto one `FOR ALL` policy for future installs, and `DROP POLICY IF EXISTS "sender_quota_state_select" ON public.sender_quota_state;` can be run cleanly in Supabase SQL Editor if desired (no security impact).
4. **Automated Build & Tests**:
   - `npx tsc --noEmit` & `npm run build`: exited `0` (`dist/` built in `16.76s`).
   - `node backend/tests/run-full-suite.js`: **241 / 241 tests passed across 11 suites** in `16.5s` (including new tests #11 for `smtp_duration_ms` / `NULL` `outcome_unknown` and #12 for `42703` schema-drift fallback cache).
