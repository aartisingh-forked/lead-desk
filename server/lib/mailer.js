// In production this calls the email provider. Locally it writes to the outbox table,
// with a short delay to behave like a network call.
export function createMailer(db, { delayMs = 25 } = {}) {
  return {
    async send({ to, subject, body, outboxId } = {}) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (!outboxId) {
        db.prepare('INSERT INTO outbox (to_addr, subject, body) VALUES (?, ?, ?)').run(to, subject, body);
      }
    },
  };
}

const DEFAULT_LEASE_MS = 5 * 60 * 1000;

// Atomically claims and delivers unsent transactional outbox jobs across multiple instances.
// Jobs stuck in `sending` past `leaseMs` are reclaimed as interrupted/stale jobs.
// Note: Without provider-side idempotency, a crash after the provider accepts the email
// but before `sent_at` is updated can result in a duplicate send on retry (at-least-once delivery).
export async function processPendingOutbox(db, mailer, now = new Date(), { leaseMs = DEFAULT_LEASE_MS } = {}) {
  const nowIso = now.toISOString();
  const staleBefore = new Date(now.getTime() - leaseMs).toISOString();

  const candidates = db
    .prepare(
      `SELECT id FROM outbox
       WHERE lead_id IS NOT NULL
         AND sent_at IS NULL
         AND (status IN ('pending', 'failed') OR (status = 'sending' AND (claimed_at IS NULL OR claimed_at <= ?)))
       ORDER BY id`,
    )
    .all(staleBefore);

  const claimStmt = db.prepare(
    `UPDATE outbox
     SET status = 'sending', claimed_at = ?
     WHERE id = ?
       AND sent_at IS NULL
       AND (status IN ('pending', 'failed') OR (status = 'sending' AND (claimed_at IS NULL OR claimed_at <= ?)))`,
  );
  const loadStmt = db.prepare('SELECT id, to_addr, subject, body FROM outbox WHERE id = ?');

  let sent = 0;
  let failed = 0;
  for (const { id } of candidates) {
    // Atomic compare-and-swap claim: only one worker wins across all instances.
    const claim = claimStmt.run(nowIso, id, staleBefore);
    if (claim.changes !== 1) continue;

    const job = loadStmt.get(id);
    if (!job) continue;

    try {
      await mailer.send({ to: job.to_addr, subject: job.subject, body: job.body, outboxId: job.id });
      db.prepare("UPDATE outbox SET status = 'sent', sent_at = ? WHERE id = ?").run(new Date().toISOString(), job.id);
      sent += 1;
    } catch {
      db.prepare("UPDATE outbox SET status = 'failed' WHERE id = ?").run(job.id);
      failed += 1;
    }
  }
  return { sent, failed };
}
