import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';

function createSpyMailer() {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    async send() {
      calls += 1;
    },
  };
}

async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    close: () => new Promise((r) => server.close(r)),
  };
}

test('internal endpoints fail closed with 503 when INTERNAL_API_TOKEN is not configured', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = createSpyMailer();
  const s = await listen(createApp({ db, mailer, internalToken: '' }));
  try {
    const outboxRes = await fetch(`${s.base}/api/internal/outbox`, { method: 'POST' });
    const digestRes = await fetch(`${s.base}/api/internal/digest`, { method: 'POST' });
    assert.equal(outboxRes.status, 503);
    assert.equal(digestRes.status, 503);
    assert.equal(mailer.calls, 0);
  } finally {
    await s.close();
  }
});

test('internal endpoints reject missing or wrong token and allow valid x-internal-token', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = createSpyMailer();
  const token = 'secret-scheduler-token';
  const s = await listen(createApp({ db, mailer, internalToken: token }));
  try {
    // Missing token
    assert.equal((await fetch(`${s.base}/api/internal/outbox`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${s.base}/api/internal/digest`, { method: 'POST' })).status, 401);

    // Wrong token
    assert.equal(
      (await fetch(`${s.base}/api/internal/outbox`, { method: 'POST', headers: { 'x-internal-token': 'wrong' } })).status,
      401,
    );
    assert.equal(
      (await fetch(`${s.base}/api/internal/digest`, { method: 'POST', headers: { 'x-internal-token': 'wrong' } })).status,
      401,
    );
    assert.equal(mailer.calls, 0);

    // Valid token
    const outboxOk = await fetch(`${s.base}/api/internal/outbox`, {
      method: 'POST',
      headers: { 'x-internal-token': token },
    });
    assert.equal(outboxOk.status, 200);
    assert.deepEqual(await outboxOk.json(), { sent: 0, failed: 0 });

    const digestOk = await fetch(`${s.base}/api/internal/digest`, {
      method: 'POST',
      headers: { 'x-internal-token': token },
    });
    assert.equal(digestOk.status, 200);
    assert.equal(mailer.calls, 1); // digest sent once
  } finally {
    await s.close();
  }
});
