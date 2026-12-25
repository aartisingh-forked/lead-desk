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
