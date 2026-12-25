# Conversation Transcript Summary

**Project:** Marketing Mojito Lead Desk (`c:\lead-desk`)  
**Date:** 2026-12-25

---

## Bug 1 — Late-night leads missing from the next morning's summary

- **User prompt:** Provided a confirmed UTC reproduction showing `digestWindow()` returning `2026-12-24T00:00:00.000Z` instead of `2026-12-23T18:30:00.000Z`. Asked to fix Bug 1 only using explicit `+05:30`, add a UTC regression test that does not mutate the parent test runner's timezone, run `npm test`, update `INCIDENTS.md`, and stop before committing.
- **What was done:**
  - Inspected `server/lib/digest.js`, `package.json`, `README.md`, and existing tests.
  - Added `test/digest.test.js` (runs `digestWindow()` in a child Node.js process with `TZ=UTC`) and confirmed it failed before the fix.
  - Changed `start` in `server/lib/digest.js` to use `${ymd}T00:00:00+05:30`.
  - Created `INCIDENTS.md` with Bug 1, ran `npm test` (6/6 passed), and flagged pre-existing changes in `package.json` and `package-lock.json`.
- **Follow-up prompt:** Asked to restore only `package-lock.json`, keep `"test": "node --test"` in `package.json`, re-run `npm test`, and confirm the remaining status.
- **What was done:** Restored `package-lock.json` via `git checkout`, verified `package.json`, re-ran `npm test` (6/6 passed), and reported `git status`/`git diff`.
- **Git push prompts:** User tried pushing to `origin main` and hit HTTP `403` (cached credentials for `aartisingh07`) and then SSH `Permission denied (publickey)`.
- **What was done:** Checked remote, commit (`88e9069`), and credential helper; explained the options to re-authenticate via Windows Credential Manager / collaborator access / SSH key setup. User then committed and pushed Bug 1.

---

## Bug 2 — Leads Today counter resetting to zero in production

- **User prompt:** Confirmed Bug 1 was pushed (`88e9069`). Asked to investigate Bug 2 (`leadsToday`, `counterDay`, `POST /api/leads`, `GET /api/stats`, deployment architecture), write a multi-instance + IST-day regression test before fixing, implement a database-backed fix, run `npm test`, update `INCIDENTS.md`, and wait for review.
- **What was done:**
  - Inspected `server/app.js`, `server/migrations/001_init.sql`, and `README.md` (AWS Lambda with multiple concurrent, ephemeral instances).
  - Added `test/stats.test.js` (two `createApp` instances sharing one DB + IST calendar day scoping) and confirmed both tests failed before the fix.
  - Removed in-memory `leadsToday`/`counterDay` state from `server/app.js` and updated `GET /api/stats` to query SQLite `COUNT(*)` using explicit `+05:30` day bounds (`istDayBounds()`).
  - Updated `INCIDENTS.md` and ran `npm test` (8/8 passed).
- **Review prompt:** Asked for a focused code review without editing files (show `istDayBounds()`, `test/stats.test.js`, check all 5 IST boundary cases).
- **What was done:** Showed the exact code and pointed out that the exact end-of-day boundary (`2026-12-25T18:29:59.999Z`) was the one missing test case.
- **Follow-up prompt:** Asked to add the `Today End` record (`2026-12-25T18:29:59.999Z`) and update the expected count to `3`.
- **What was done:** Updated only `test/stats.test.js`, re-ran `node --test test/stats.test.js` and `npm test` (8/8 passed), and showed the diff. User committed Bug 2 as `d3ba12f`.

---

## Bug 3 — Leads list slow with a few hundred leads

- **User prompt:** Asked to investigate `GET /api/leads` and migrations using `EXPLAIN QUERY PLAN`, write regression tests before fixing, make the smallest safe performance improvement without breaking the frontend, update `INCIDENTS.md`, and wait for review.
- **What was done:**
  - Ran `EXPLAIN QUERY PLAN` on the original queries and confirmed an N+1 query pattern plus unindexed full `SCAN notes` per lead (77 queries for 50 leads).
  - Added `test/leads-list.test.js` and confirmed it failed before the fix (`Expected <= 2 queries, got 77`).
  - Replaced the N+1 loop in `server/app.js` with a single `LEFT JOIN users` + `LEFT JOIN notes` + `GROUP BY leads.id` query, keeping the raw JSON array response intact for `web/src/LeadList.jsx`.
  - Updated `INCIDENTS.md` and ran `npm test` (10/10 passed).
- **Review prompt:** Asked for a final focused review without modifying files (show `test/leads-list.test.js`, check SQL aggregation safety, check coverage and query counting).
- **What was done:** Showed the complete test file, confirmed `COUNT(notes.id)` and `GROUP BY leads.id` safety, explained the `db.prepare` counting behavior, and noted that ordering only checked first and last rows. User committed Bug 3 as `1739766`.

---

## Bug 4 — Sales manager can see Accounts team's leads

- **User prompt:** Asked to investigate `leadScope()` in `server/lib/access.js` and its usage in `server/app.js`, reproduce cross-team access, write regression tests before fixing, apply the smallest secure server-side fix, update `INCIDENTS.md`, and wait for review.
- **What was done:**
  - Identified that `leadScope()` grouped `manager` with `admin` (`1 = 1`), and flagged that `GET /api/leads/:id` and `POST /api/leads/:id/notes` did not call `leadScope()` at all.
  - Added `test/access.test.js` for admin, managers, and members; confirmed manager tests failed before the fix.
  - Split `manager` out in `server/lib/access.js` to filter by `leads.team = ?`, updated `INCIDENTS.md`, and ran `npm test` (14/14 passed).
- **Review feedback prompt:** Asked to finish Bug 4 by also testing and fixing `GET /api/leads/:id` and `POST /api/leads/:id/notes` so unauthorized users cannot read or add notes to other teams' leads.
- **What was done:**
  - Added tests for both `:id` endpoints in `test/access.test.js` and confirmed they failed before the fix (`200` and `201` instead of `404`).
  - Added `findVisibleLead(user, leadId)` in `server/app.js` enforcing `leadScope(req.user)` on both endpoints (returning `404`).
  - Updated `INCIDENTS.md` and ran `npm test` (16/16 passed). User committed Bug 4 as `94ae15c`.

---

## Bug 5 — Notes on every lead became empty after migration

- **User prompt:** Asked to investigate migration history safely (without touching production or local DB), reproduce in a temporary DB, add regression tests before fixing, use a forward-only fix without rewriting applied migrations, update `INCIDENTS.md`, and wait for review.
- **What was done:**
  - Inspected `server/db.js`, `server/migrate.js`, `002_notes.sql`, and `003_notes_content.sql`; found `WHERE content IS NOT NULL` instead of `WHERE content IS NULL` (all original text remained safe in `notes.body`).
  - Added `test/migrations.test.js` simulating production (`001`–`003` already applied) and confirmed both tests failed before the fix.
  - Added forward-only migration `server/migrations/004_backfill_notes_content.sql` (`UPDATE notes SET content = body WHERE content IS NULL;`) without editing `003_notes_content.sql`.
  - Updated `INCIDENTS.md` and ran `npm test` (18/18 passed). User committed Bug 5 as `8539c7a`.

---

## Bug 6 — Duplicate leads and duplicate thank-you emails

- **User prompt:** Asked to investigate `POST /api/leads`, `server/lib/mailer.js`, and migrations; reproduce sequential, concurrent, and error/retry duplicates; write regression tests before fixing; implement database-level idempotency; and update `INCIDENTS.md`.
- **What was done:**
  - Added `test/idempotency.test.js` and confirmed sequential duplicate, concurrent duplicate, and email-failure tests failed before the fix.
  - Added partial unique index migration `server/migrations/005_unique_submission_id.sql` and updated `POST /api/leads` to insert first with `ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING`.
  - Updated `INCIDENTS.md` and ran `npm test` (23/23 passed).
- **Review feedback prompt (transactional outbox):** Pointed out that if `mailer.send()` fails after inserting the lead, retries skipped sending the email. Asked to use the `outbox` table, add tests for failure/retry/crash recovery, and check migration `005` safety.
- **What was done:**
  - Extended `005_unique_submission_id.sql` with `outbox` columns (`lead_id`, `status`, `sent_at`), partial unique index `idx_outbox_lead_id`, and a documented duplicate-`submission_id` preflight query.
  - Updated `POST /api/leads` to atomically insert lead + outbox job in a transaction and reclaim `'failed'` jobs on sequential retry.
  - Added `outboxId` support and `processPendingOutbox()` in `server/lib/mailer.js`, expanded `test/idempotency.test.js`, updated `INCIDENTS.md`, and ran `npm test` (24/24 passed).
- **Audit prompt (execution path & concurrency):** Asked to verify whether `processPendingOutbox()` is actually called in production, make worker claiming concurrency-safe with crash recovery for stale `sending` jobs, and add tests.
- **What was done:**
  - Confirmed `processPendingOutbox()` was not yet called in production; wired it into `POST /api/internal/digest` and added `POST /api/internal/outbox`.
  - Added `claimed_at` to `outbox` in `005_unique_submission_id.sql` and implemented atomic compare-and-swap claiming with a 5-minute lease in `processPendingOutbox()`.
  - Added tests for stale `'sending'` recovery, concurrent workers, and `POST /api/internal/outbox`. Ran `npm test` (27/27 passed) and `git diff --check`.
- **Security review prompt (internal endpoints):** Asked to verify whether `POST /api/internal/outbox` and `POST /api/internal/digest` are protected from public callers and add minimal auth if no infrastructure config exists.
- **What was done:**
  - Confirmed no API Gateway/Lambda/proxy config exists in the repo.
  - Added fail-closed `requireInternal` middleware (`INTERNAL_API_TOKEN` + `x-internal-token` checked via `crypto.timingSafeEqual`; `503` if unset, `401` if invalid) to both internal endpoints only.
  - Added `test/internal-auth.test.js`, updated `test/idempotency.test.js` and `INCIDENTS.md`, and ran `npm test` (**29/29 passed**) and `git diff --check` (exit `0`).
  - Bug 6 changes remained uncommitted awaiting user review.

---

## Proof of Work (ChatGPT Links)

- https://chatgpt.com/share/6b2e92e7-b40c-83ee-8682-adf185fe146d
- https://chatgpt.com/share/6b2e92f0-fc2c-83ee-b0fc-ff1ae6ca9eaa
- https://chatgpt.com/share/6b2e92f8-a444-83ee-9d9f-b5ce783be192
