# Incidents

## Bug 1: Late-night leads missing from the next morning's summary

- **Symptom:** The daily lead summary generated at 9:00 AM IST omitted leads created between 12:00 AM and 5:29:59.999 AM IST (18:30:00Z to 23:59:59.999Z on the previous UTC date).
- **Root cause:** In `server/lib/digest.js`, `digestWindow()` constructed `end` with an explicit `+05:30` offset (`new Date(\`${ymd}T23:59:59.999+05:30\`)`), but constructed `start` without any timezone offset (`new Date(\`${ymd}T00:00:00\`)`). JavaScript parses an offset-less date-time string in the host machine's local timezone. When running with `TZ=UTC`, `start` resolved to `00:00:00.000Z` (5:30 AM IST) instead of `18:30:00.000Z` on the previous day (12:00 AM IST), cutting off the first 5 hours and 30 minutes of the IST day.
- **Reproduction:**
  ```bash
  node --input-type=module -e "process.env.TZ='UTC'; const {digestWindow} = await import('./server/lib/digest.js'); const result = digestWindow(new Date('2026-12-25T03:30:00.000Z')); console.log('Date:', result.ymd); console.log('Start:', result.start.toISOString()); console.log('End:', result.end.toISOString());"
  ```
  - Actual before fix: `Date: 2026-12-24`, `Start: 2026-12-24T00:00:00.000Z`, `End: 2026-12-24T18:29:59.999Z`
  - Expected: `Date: 2026-12-24`, `Start: 2026-12-23T18:30:00.000Z`, `End: 2026-12-24T18:29:59.999Z`
- **Fix implemented:** Updated `start` in `server/lib/digest.js` to include the explicit `+05:30` Asia/Kolkata offset (`new Date(\`${ymd}T00:00:00+05:30\`)`) and updated the adjacent comment so neither boundary depends on the host timezone.
- **Regression test added:** Added `test/digest.test.js`, which runs `digestWindow(new Date('2026-12-25T03:30:00.000Z'))` in a child Node.js process with `TZ=UTC` (leaving the parent test runner's timezone untouched) and asserts `ymd === '2026-12-24'`, `start === '2026-12-23T18:30:00.000Z'`, and `end === '2026-12-24T18:29:59.999Z'`.

## Bug 2: Leads Today counter sometimes resets to zero on the live site

- **Symptom:** The dashboard's "Leads Today" counter works on a single developer machine, but in production it intermittently resets to `0` or shows inconsistent counts across requests.
- **Root cause:** In `server/app.js`, `leadsToday` and `counterDay` were stored as in-memory closure variables inside `createApp()`. `POST /api/leads` incremented the local counter and `GET /api/stats` returned that local variable without querying the database or re-checking day rollover. In addition, `counterDay` used `clock().toDateString()`, which depends on the host machine's local timezone rather than IST (`+05:30`). Because production runs on AWS Lambda with multiple concurrent, ephemeral instances (idle copies are frozen and shut down), each instance maintained its own separate counter starting at `0`.
- **Reproduction:** Create two app instances with `createApp({ db, ... })` sharing the same database. Submit a lead via `POST /api/leads` on instance 1, then call `GET /api/stats` on instance 2. Before the fix, instance 2 returned `{ leadsToday: 0 }` instead of `{ leadsToday: 1 }`.
- **Fix implemented:** Removed the in-memory `leadsToday` and `counterDay` variables and the counter increment in `POST /api/leads`. Updated `GET /api/stats` in `server/app.js` to query SQLite directly (`SELECT COUNT(*) AS leadsToday FROM leads WHERE created_at >= ? AND created_at <= ?`) using explicit IST (`+05:30`) start and end bounds computed from `clock()`.
- **Regression test added:** Added `test/stats.test.js` with two tests:
  1. Verifies that a lead created via `POST /api/leads` on one app instance is reflected when `GET /api/stats` is called on a second app instance sharing the same database.
  2. Verifies that `GET /api/stats` counts only leads within the current IST calendar day (`2026-12-24T18:30:00.000Z` through `2026-12-25T18:29:59.999Z` for `2026-12-25` IST), excluding leads from the previous and next IST days.

## Bug 3: Leads list is slow even with a few hundred leads

- **Symptom:** Loading `GET /api/leads` becomes noticeably slow as the number of leads grows (even with only a few hundred leads).
- **Root cause:** `GET /api/leads` in `server/app.js` had an **N+1 query** problem. After fetching all visible leads in 1 query, it looped through every lead and ran:
  - `SELECT name FROM users WHERE id = ?` for each lead with an `owner_id`.
  - `SELECT COUNT(*) AS count FROM notes WHERE lead_id = ?` for every lead.
  Because production uses a hosted SQLite service where every query is a ~10 ms network round trip, fetching `N` leads triggered up to `1 + 2N` round trips (plus 1 for `requireUser`), taking seconds for a few hundred leads.
- **Investigation and evidence:**
  - `EXPLAIN QUERY PLAN` on the original `notes` count query showed `SCAN notes` (full table scan on every single lead because `notes(lead_id)` has no index).
  - With 50 leads (25 assigned, 25 unassigned) in the regression test, `GET /api/leads` executed **77 SQL queries** (`1` for `currentUser`, `1` for `leads`, `25` for `users`, `50` for `notes`).
  - `EXPLAIN QUERY PLAN` on the single `LEFT JOIN` + `GROUP BY` query showed:
    - `SCAN leads`
    - `SEARCH users USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN`
    - `BLOOM FILTER ON notes (lead_id=?)`
    - `SEARCH notes USING AUTOMATIC COVERING INDEX (lead_id=?) LEFT-JOIN`
    - `USE TEMP B-TREE FOR ORDER BY`
  - Keeping the raw JSON array response preserves full compatibility with `web/src/LeadList.jsx` and existing tests without introducing breaking pagination changes.
- **Fix implemented:** Replaced the N+1 loop in `GET /api/leads` (`server/app.js`) with a single SQL query using `LEFT JOIN users`, `LEFT JOIN notes`, `COUNT(notes.id) AS notes_count`, `GROUP BY leads.id`, and `ORDER BY leads.created_at DESC`, preserving `leadScope(req.user)` filtering and the exact response shape. No schema change or new dependency was needed.
- **Regression tests and results:** Added `test/leads-list.test.js`:
  1. Verifies with 50 leads (mixed ownership and note counts) that `GET /api/leads` returns all rows ordered by `created_at DESC` with accurate `owner_name` and `notes_count`, and executes `<= 2` queries total (`1` for `currentUser` + `1` for leads list). **Before fix:** failed (`77` queries). **After fix:** passed.
  2. Verifies that team and ownership scoping for `member` users is preserved.

## Bug 4: Sales manager can see Accounts team's leads

- **Symptom:** A Sales manager calling `GET /api/leads` sees leads belonging to the Accounts team (and likewise, an Accounts manager sees Sales leads). Additionally, `GET /api/leads/:id` and `POST /api/leads/:id/notes` allowed any authenticated user to read or add notes to another team's lead by ID.
- **Root cause:**
  1. In `server/lib/access.js`, `leadScope(user)` grouped `manager` with `admin` (`if (user.role === 'admin' || user.role === 'manager') return { where: '1 = 1', params: [] };`), omitting the team filter for managers.
  2. In `server/app.js`, `GET /api/leads/:id` and `POST /api/leads/:id/notes` queried `leads` only by `id` without applying `leadScope(req.user)`.
- **Reproduction:**
  - `GET /api/leads` as Sales manager returned all 7 leads (including all 3 Accounts leads); as Accounts manager returned all 7 leads (including all 4 Sales leads).
  - `GET /api/leads/:id` as Sales manager on an Accounts lead ID returned `200` (before fix) instead of `404`.
  - `POST /api/leads/:id/notes` as Sales manager on an Accounts lead ID returned `201` (before fix) instead of `404`.
- **Fix implemented:**
  1. Split the `manager` branch out of the `admin` check in `server/lib/access.js`:
     ```js
     if (user.role === 'admin') return { where: '1 = 1', params: [] };
     if (user.role === 'manager') return { where: 'leads.team = ?', params: [user.team] };
     ```
  2. Added `findVisibleLead(user, leadId)` in `server/app.js` using `WHERE leads.id = ? AND (${scope.where})` and reused it in both `GET /api/leads/:id` and `POST /api/leads/:id/notes`. Out-of-scope leads return `404 { error: 'Lead not found' }`, matching the existing missing-lead response without leaking existence.
- **Regression tests added:** Added `test/access.test.js` covering:
  - `GET /api/leads`: Sales manager, Accounts manager, admin, and Sales/Accounts members.
  - `GET /api/leads/:id`: cross-team and cross-owner denial (`404`) and allowed reads (`200`) for admin, manager, and member.
  - `POST /api/leads/:id/notes`: cross-team and cross-owner denial (`404`, no note inserted) and allowed note creation (`201`) for admin, manager, and member.

## Bug 5: Notes on every lead became empty after the latest database migration

- **Symptom:** After migration `003_notes_content.sql` ran, existing notes on every lead displayed as empty (`text: null`) in `GET /api/leads/:id`.
- **Root cause:** `server/migrations/003_notes_content.sql` added a new nullable `content` column and then ran:
  ```sql
  UPDATE notes SET content = body WHERE content IS NOT NULL;
  ```
  Because newly added `content` values default to `NULL`, `WHERE content IS NOT NULL` matched zero existing rows. `GET /api/leads/:id` in `server/app.js` reads `notes.content AS text`, so all pre-migration notes appeared empty even though their original text remained intact in `notes.body`.
- **Reproduction:** In an isolated in-memory SQLite DB, apply `001_init.sql` and `002_notes.sql`, insert leads and notes into `body`, then apply `003_notes_content.sql`. Inspecting `notes` confirmed all 3 pre-migration rows had `content: null` while `body` still contained the original text (`'Called customer'`, `'Sent proposal'`, `'Follow up Monday'`).
- **Data-preservation strategy:** Because `001`–`003` have already been applied in production and recorded in `schema_migrations`, `003_notes_content.sql` must **not** be edited (the migration runner skips already-applied files). All original note text is still safely stored in `notes.body`, so no data was lost.
- **Fix and migration details:** Added a new forward-only migration `server/migrations/004_backfill_notes_content.sql`:
  ```sql
  UPDATE notes SET content = body WHERE content IS NULL;
  ```
  It only populates rows where `content IS NULL`, never overwrites newer notes with non-NULL `content`, is idempotent, and is tracked by `schema_migrations`.
- **Regression tests and results:** Added `test/migrations.test.js`:
  1. Simulates production (`001`–`003` already applied with 3 pre-migration notes having `content: null` and 1 post-migration note having `content: 'New formatted content'`), runs `migrate(db)`, verifies all 3 notes are backfilled from `body`, verifies the existing non-NULL note is untouched, verifies idempotency on rerun, and verifies `GET /api/leads/:id` and `POST /api/leads/:id/notes` work as expected. **Before fix:** failed (`content: null` on all 3 rows). **After fix:** passed.
  2. Verifies a fresh database applies `001`–`004` cleanly and a rerun applies nothing.

## Bug 6: Some users receive the thank-you message twice and their lead appears twice

- **Symptom:** When users on slow connections tap Send more than once or retry a timed-out request, the same enquiry creates duplicate lead rows and sends duplicate thank-you emails.
- **Root cause:**
  1. `leads.submission_id` in `server/migrations/001_init.sql` had **no `UNIQUE` constraint or index**, even though `web/src/EnquiryForm.jsx` already generates and sends a per-submission UUID (`submission_id`).
  2. `POST /api/leads` in `server/app.js` called `await mailer.send(...)` **before** inserting the lead into SQLite and never checked for duplicate `submission_id` values. Both sequential retries and concurrent requests inserted duplicate rows and sent duplicate emails.
  3. The existing `outbox` table was only used as a local fake email sink by `createMailer()` — it had no `lead_id`, `status`, or `sent_at` columns for durable delivery or retry tracking.
- **Reproduction evidence:** Using `test/idempotency.test.js` with a controlled mailer before the fix:
  - Sequential duplicate `submission_id` returned `201` twice (failed `201 !== 200`).
  - Three concurrent requests with the same `submission_id` returned `[201, 201, 201]` (failed `[201, 201, 201]` vs `[200, 200, 201]`).
  - When `mailer.send()` threw on the first request, `leads` count was `0` because the email ran before the insert.
- **Fix and transactional outbox strategy:**
  1. Updated forward-only migration `server/migrations/005_unique_submission_id.sql`:
     - Partial unique index `idx_leads_submission_id` on `leads(submission_id) WHERE submission_id IS NOT NULL` (allows multiple `NULL`s).
     - Extended `outbox` with `lead_id REFERENCES leads(id)`, `status TEXT NOT NULL DEFAULT 'pending'`, `claimed_at TEXT`, `sent_at TEXT`, and partial unique index `idx_outbox_lead_id` on `outbox(lead_id) WHERE lead_id IS NOT NULL`.
     - **Migration safety:** Before applying `005_unique_submission_id.sql` in production, run the documented preflight check:
       ```sql
       SELECT submission_id, COUNT(*) AS cnt FROM leads WHERE submission_id IS NOT NULL GROUP BY submission_id HAVING cnt > 1;
       ```
       Do not automatically delete or merge existing leads; remediate any duplicates manually first.
  2. Updated `POST /api/leads` in `server/app.js`:
     - Atomically inserts the lead (`ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING`) and its `outbox` job (`status = 'sending'`, `claimed_at = <ISO>`, `sent_at = NULL`) inside a single SQLite transaction.
     - Concurrent duplicate requests see `status = 'sending'` (or `'sent'`) and return `200 { id }` without sending a second email.
     - A sequential retry after a failed send atomically claims `status = 'failed' -> 'sending'` with a fresh `claimed_at`, retries delivery, and marks `status = 'sent', sent_at = <ISO>` on success.
     - On mail failure, `status` is set to `'failed'` and `sent_at` remains `NULL` so the email is never silently lost.
  3. Updated `server/lib/mailer.js` and production execution paths:
     - `createMailer().send({ ..., outboxId })` skips inserting a duplicate `outbox` row when delivering an already-queued transactional outbox job (preserving compatibility with `runDigest` and existing tests).
     - `processPendingOutbox(db, mailer, now, { leaseMs })` performs an **atomic SQLite compare-and-swap claim** (`UPDATE outbox SET status = 'sending', claimed_at = ? WHERE id = ? AND sent_at IS NULL AND (...)`) so two concurrent workers across multiple Lambda instances never send the same job simultaneously.
     - Jobs left stuck in `status = 'sending'` past the 5-minute lease (`claimed_at <= staleBefore`) are reclaimed safely after a crash; actively sending jobs within the lease are skipped.
     - Wired into production via the existing scheduled trigger `POST /api/internal/digest` (sweeps pending outbox jobs before sending the daily digest) and exposed on demand via `POST /api/internal/outbox`.
  4. Protected both internal endpoints (`POST /api/internal/digest` and `POST /api/internal/outbox`) with `requireInternal` middleware in `server/app.js`:
     - No API Gateway, Lambda, reverse-proxy, or scheduler config exists in the repository to verify network-level isolation.
     - Checks `x-internal-token` against `INTERNAL_API_TOKEN` using `crypto.timingSafeEqual`.
     - Fails closed with `503` when `INTERNAL_API_TOKEN` is not configured and returns `401` on missing/invalid tokens.
     - Covered by `test/internal-auth.test.js`.
- **Email delivery guarantees and limitations:**
  - Lead creation and outbox job creation are **atomic** and guaranteed **at-most-once** per non-NULL `submission_id` across concurrent requests and multiple Lambda instances.
  - Because a remote email provider cannot participate in the SQLite transaction, delivery is **at-least-once** rather than true exactly-once: if the process crashes after the provider accepts the email but before `sent_at` is updated, retrying (after lease expiry) can send a duplicate unless the email provider supports idempotency keys.
  - Note: without an extra frequent scheduler (e.g., every 1–5 minutes hitting `POST /api/internal/outbox`), interrupted jobs are retried either on the next user retry or on the daily 9:00 AM IST `POST /api/internal/digest` trigger.
- **Regression tests and results:** Updated `test/idempotency.test.js` (9/9 passed):
  - Sequential duplicate `submission_id` (`201` then `200`, 1 lead, 1 `sent` outbox job, 1 send).
  - Concurrent duplicate `submission_id` (3 parallel requests → `[200, 200, 201]`, 1 lead, 1 `sent` outbox job, 1 send).
  - Different and omitted `submission_id` values still create separate leads and outbox jobs.
  - Email failure leaves job `'failed'` (`sent_at = null`); retry delivers it (`status = 'sent'`), no duplicate lead, third attempt does not re-send.
  - `processPendingOutbox()` delivers interrupted `'pending'` jobs once and skips already-sent jobs on rerun.
  - Stale `'sending'` job recovery reclaims jobs past the lease while skipping actively sending jobs within the lease.
  - Two concurrent `processPendingOutbox()` workers send the same pending job only once.
  - `POST /api/internal/outbox` recovers a failed job and skips it on subsequent runs.
  - Invalid submission (`400`) creates neither lead nor outbox job.
