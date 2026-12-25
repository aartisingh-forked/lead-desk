import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { processPendingOutbox } from '../server/lib/mailer.js';

function createControlledMailer(db, { delayMs = 20, failOnce = false } = {}) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    async send({ to, subject, body, outboxId } = {}) {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (failOnce && calls === 1) {
        throw new Error('SMTP timeout');
      }
      if (!outboxId) {
        db.prepare('INSERT INTO outbox (to_addr, subject, body) VALUES (?, ?, ?)').run(to, subject, body);
      }
    },
  };
}

async function setup(mailerOpts = {}) {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = createControlledMailer(db, mailerOpts);
  const app = createApp({ db, mailer });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function submit(body) {
    const res = await fetch(`${base}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  return {
    db,
    mailer,
    submit,
    close: () => new Promise((r) => server.close(r)),
  };
}

test('sequential duplicate submission_id creates only one lead and one sent outbox job', async () => {
  const t = await setup({ delayMs: 5 });
  try {
    const payload = {
      name: 'Riya',
      email: 'riya@mail.example',
      message: 'Need a quote',
      submission_id: 'sub-seq-1',
    };

    const first = await t.submit(payload);
    const second = await t.submit(payload);

    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);

    const jobs = t.db.prepare('SELECT lead_id, status, sent_at FROM outbox').all();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].lead_id, first.body.id);
    assert.equal(jobs[0].status, 'sent');
    assert.ok(jobs[0].sent_at);
    assert.equal(t.mailer.calls, 1);
  } finally {
    await t.close();
  }
});

test('concurrent duplicate submission_id creates only one lead and sends one email', async () => {
  const t = await setup({ delayMs: 25 });
  try {
    const payload = {
      name: 'Kabir',
      email: 'kabir@mail.example',
      message: 'Slow network double tap',
      submission_id: 'sub-conc-1',
    };

    const results = await Promise.all([t.submit(payload), t.submit(payload), t.submit(payload)]);
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 200, 201]);

    const ids = new Set(results.map((r) => r.body.id));
    assert.equal(ids.size, 1);

    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    const jobs = t.db.prepare('SELECT status, sent_at FROM outbox').all();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, 'sent');
    assert.ok(jobs[0].sent_at);
    assert.equal(t.mailer.calls, 1);
  } finally {
    await t.close();
  }
});

test('different submission_ids and omitted submission_ids still create separate leads', async () => {
  const t = await setup({ delayMs: 5 });
  try {
    const r1 = await t.submit({ name: 'A', email: 'a@mail.example', message: 'Hi', submission_id: 'sub-1' });
    const r2 = await t.submit({ name: 'B', email: 'b@mail.example', message: 'Hi', submission_id: 'sub-2' });
    const r3 = await t.submit({ name: 'C', email: 'c@mail.example', message: 'Hi' });
    const r4 = await t.submit({ name: 'D', email: 'd@mail.example', message: 'Hi' });

    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.equal(r3.status, 201);
    assert.equal(r4.status, 201);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 4);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE status = 'sent'").get().n, 4);
  } finally {
    await t.close();
  }
});

test('email failure leaves outbox job retryable and retry delivers without duplicating lead', async () => {
  const t = await setup({ delayMs: 5, failOnce: true });
  try {
    const payload = {
      name: 'Neha',
      email: 'neha@mail.example',
      message: 'Retry after error',
      submission_id: 'sub-err-1',
    };

    // First attempt fails during mail send; lead and outbox job remain persisted
    const first = await t.submit(payload);
    assert.equal(first.status, 500);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);

    const jobAfterFail = t.db.prepare('SELECT status, sent_at FROM outbox').get();
    assert.equal(jobAfterFail.status, 'failed');
    assert.equal(jobAfterFail.sent_at, null);

    // Retry reclaims the failed outbox job and delivers the email
    const second = await t.submit(payload);
    assert.equal(second.status, 200);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

    const jobAfterRetry = t.db.prepare('SELECT status, sent_at FROM outbox').get();
    assert.equal(jobAfterRetry.status, 'sent');
    assert.ok(jobAfterRetry.sent_at);
    assert.equal(t.mailer.calls, 2);

    // Third attempt does NOT re-send an already-sent email
    const third = await t.submit(payload);
    assert.equal(third.status, 200);
    assert.equal(third.body.id, second.body.id);
    assert.equal(t.mailer.calls, 2);
  } finally {
    await t.close();
  }
});

test('processPendingOutbox delivers interrupted jobs once and skips already-sent jobs', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = createControlledMailer(db, { delayMs: 5 });

  // Simulate process crash after atomic lead + outbox commit but before email delivery
  const leadRes = db
    .prepare('INSERT INTO leads (name, email, message, team, submission_id) VALUES (?, ?, ?, ?, ?)')
    .run('Vikram', 'vikram@mail.example', 'Hello', 'sales', 'sub-crash-1');
  const leadId = Number(leadRes.lastInsertRowid);
  db.prepare("INSERT INTO outbox (to_addr, subject, body, lead_id, status) VALUES (?, ?, ?, ?, 'pending')").run(
    'vikram@mail.example',
    'Thanks for your enquiry',
    'Hi Vikram',
    leadId,
  );

  // First worker run sends the pending job
  const firstRun = await processPendingOutbox(db, mailer);
  assert.deepEqual(firstRun, { sent: 1, failed: 0 });
  assert.equal(mailer.calls, 1);

  const job = db.prepare('SELECT status, sent_at FROM outbox WHERE lead_id = ?').get(leadId);
  assert.equal(job.status, 'sent');
  assert.ok(job.sent_at);

  // Second worker run skips already-sent jobs (no duplicate delivery)
  const secondRun = await processPendingOutbox(db, mailer);
  assert.deepEqual(secondRun, { sent: 0, failed: 0 });
  assert.equal(mailer.calls, 1);
});

test('invalid submission is rejected without inserting lead or outbox job', async () => {
  const t = await setup({ delayMs: 5 });
  try {
    const res = await t.submit({ name: 'Bad', message: 'Missing email', submission_id: 'sub-bad-1' });
    assert.equal(res.status, 400);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 0);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0);
    assert.equal(t.mailer.calls, 0);
  } finally {
    await t.close();
  }
});

test('processPendingOutbox reclaims stale sending jobs but skips actively sending jobs', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = createControlledMailer(db, { delayMs: 5 });
  const now = new Date('2026-12-25T10:00:00.000Z');

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, team, submission_id) VALUES (?, ?, ?, ?, ?)',
  );
  const staleLeadId = Number(insertLead.run('Stale', 'stale@mail.example', 'Hi', 'sales', 'sub-stale').lastInsertRowid);
  const activeLeadId = Number(insertLead.run('Active', 'active@mail.example', 'Hi', 'sales', 'sub-active').lastInsertRowid);

  // Stale job: claimed 10 minutes ago (past default 5-minute lease)
  db.prepare("INSERT INTO outbox (to_addr, subject, body, lead_id, status, claimed_at) VALUES (?, ?, ?, ?, 'sending', ?)").run(
    'stale@mail.example',
    'Thanks',
    'Hi Stale',
    staleLeadId,
    '2026-12-25T09:50:00.000Z',
  );
  // Active job: claimed 30 seconds ago (within lease — must NOT be reclaimed)
  db.prepare("INSERT INTO outbox (to_addr, subject, body, lead_id, status, claimed_at) VALUES (?, ?, ?, ?, 'sending', ?)").run(
    'active@mail.example',
    'Thanks',
    'Hi Active',
    activeLeadId,
    '2026-12-25T09:59:30.000Z',
  );

  const result = await processPendingOutbox(db, mailer, now);
  assert.deepEqual(result, { sent: 1, failed: 0 });
  assert.equal(mailer.calls, 1);

  assert.equal(db.prepare('SELECT status FROM outbox WHERE lead_id = ?').get(staleLeadId).status, 'sent');
  assert.equal(db.prepare('SELECT status FROM outbox WHERE lead_id = ?').get(activeLeadId).status, 'sending');
});

test('two concurrent processPendingOutbox workers send the same pending job only once', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = createControlledMailer(db, { delayMs: 25 });

  const leadId = Number(
    db
      .prepare('INSERT INTO leads (name, email, message, team, submission_id) VALUES (?, ?, ?, ?, ?)')
      .run('Race', 'race@mail.example', 'Hi', 'sales', 'sub-worker-race')
      .lastInsertRowid,
  );
  db.prepare("INSERT INTO outbox (to_addr, subject, body, lead_id, status) VALUES (?, ?, ?, ?, 'pending')").run(
    'race@mail.example',
    'Thanks',
    'Hi Race',
    leadId,
  );

  const [r1, r2] = await Promise.all([
    processPendingOutbox(db, mailer),
    processPendingOutbox(db, mailer),
  ]);

  assert.equal(r1.sent + r2.sent, 1);
  assert.equal(r1.failed + r2.failed, 0);
  assert.equal(mailer.calls, 1);
  assert.equal(db.prepare('SELECT status FROM outbox WHERE lead_id = ?').get(leadId).status, 'sent');
});

test('POST /api/internal/outbox recovers a failed outbox job', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = createControlledMailer(db, { delayMs: 5 });

  const leadId = Number(
    db
      .prepare('INSERT INTO leads (name, email, message, team, submission_id) VALUES (?, ?, ?, ?, ?)')
      .run('Failed', 'failed@mail.example', 'Hi', 'sales', 'sub-failed-endpoint')
      .lastInsertRowid,
  );
  db.prepare("INSERT INTO outbox (to_addr, subject, body, lead_id, status) VALUES (?, ?, ?, ?, 'failed')").run(
    'failed@mail.example',
    'Thanks',
    'Hi Failed',
    leadId,
  );

  const app = createApp({ db, mailer, internalToken: 'test-internal-token' });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/internal/outbox`, {
      method: 'POST',
      headers: { 'x-internal-token': 'test-internal-token' },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { sent: 1, failed: 0 });
    assert.equal(mailer.calls, 1);

    // Second sweep skips already-sent job
    const res2 = await fetch(`${base}/api/internal/outbox`, {
      method: 'POST',
      headers: { 'x-internal-token': 'test-internal-token' },
    });
    assert.equal(res2.status, 200);
    assert.deepEqual(await res2.json(), { sent: 0, failed: 0 });
    assert.equal(mailer.calls, 1);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
