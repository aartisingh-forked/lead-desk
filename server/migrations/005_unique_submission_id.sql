-- Preflight check required before applying in production if duplicates may already exist:
--   SELECT submission_id, COUNT(*) AS cnt
--   FROM leads
--   WHERE submission_id IS NOT NULL
--   GROUP BY submission_id
--   HAVING cnt > 1;
-- Do NOT delete or merge existing leads automatically; resolve any duplicates manually first.

-- Enforce uniqueness of non-NULL submission_id values so retries and
-- concurrent double-taps cannot create duplicate lead records.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads(submission_id)
  WHERE submission_id IS NOT NULL;

-- Extend outbox so it can act as a transactional delivery queue for thank-you emails.
ALTER TABLE outbox ADD COLUMN lead_id INTEGER REFERENCES leads(id);
ALTER TABLE outbox ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE outbox ADD COLUMN claimed_at TEXT;
ALTER TABLE outbox ADD COLUMN sent_at TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_lead_id
  ON outbox(lead_id)
  WHERE lead_id IS NOT NULL;
