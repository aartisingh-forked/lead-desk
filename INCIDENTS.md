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
