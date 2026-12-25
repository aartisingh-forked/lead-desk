import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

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

test('GET /api/stats reflects leads created on another app instance sharing the same DB', async () => {
  const db = openDb(':memory:');
  migrate(db);

  const instance1 = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }) }));
  const instance2 = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }) }));

  try {
    const createRes = await fetch(`${instance1.base}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Asha', email: 'asha@mail.example', message: 'Interested' }),
    });
    assert.equal(createRes.status, 201);

    const statsRes = await fetch(`${instance2.base}/api/stats`);
    assert.equal(statsRes.status, 200);
    assert.deepEqual(await statsRes.json(), { leadsToday: 1 });
  } finally {
    await instance1.close();
    await instance2.close();
  }
});

test('GET /api/stats counts only leads from the current IST calendar day', async () => {
  const db = openDb(':memory:');
  migrate(db);

  // 2026-12-25 09:00:00 IST
  const now = new Date('2026-12-25T03:30:00.000Z');
  const insert = db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)');
  // 2026-12-24 23:59:59.999 IST (yesterday — excluded)
  insert.run('Yesterday Late', 'y@mail.example', 'Hi', '2026-12-24T18:29:59.999Z');
  // 2026-12-25 00:00:00.000 IST (start of today — included)
  insert.run('Today Start', 'ts@mail.example', 'Hi', '2026-12-24T18:30:00.000Z');
  // 2026-12-25 08:30:00.000 IST (today — included)
  insert.run('Today Morning', 'tm@mail.example', 'Hi', '2026-12-25T03:00:00.000Z');
  // 2026-12-25 23:59:59.999 IST (end of today — included)
  insert.run('Today End', 'te@mail.example', 'Hi', '2026-12-25T18:29:59.999Z');
  // 2026-12-26 00:00:00.000 IST (tomorrow — excluded)
  insert.run('Tomorrow Start', 'nm@mail.example', 'Hi', '2026-12-25T18:30:00.000Z');

  const server = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: () => now }));
  try {
    const statsRes = await fetch(`${server.base}/api/stats`);
    assert.equal(statsRes.status, 200);
    assert.deepEqual(await statsRes.json(), { leadsToday: 3 });
  } finally {
    await server.close();
  }
});
