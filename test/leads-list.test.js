import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { addUser } from './helpers.js';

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

test('GET /api/leads avoids N+1 queries and returns owner_name and notes_count in created_at DESC order', async () => {
  const db = openDb(':memory:');
  migrate(db);
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'member', team: 'sales' });

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertNote = db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)',
  );

  const leadCount = 50;
  for (let i = 1; i <= leadCount; i += 1) {
    const ownerId = i % 2 === 0 ? 2 : null;
    const createdAt = `2026-12-25T00:${String(i).padStart(2, '0')}:00.000Z`;
    const res = insertLead.run(`Lead ${i}`, `lead${i}@mail.example`, 'Hello', 'sales', ownerId, createdAt);
    const leadId = Number(res.lastInsertRowid);
    if (i % 3 === 0) {
      insertNote.run(leadId, 1, 'First note', 'First note');
      insertNote.run(leadId, 2, 'Second note', 'Second note');
    } else if (i % 5 === 0) {
      insertNote.run(leadId, 1, 'Only note', 'Only note');
    }
  }

  let queryCount = 0;
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    queryCount += 1;
    return origPrepare(sql);
  };

  const server = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }) }));
  try {
    queryCount = 0;
    const res = await fetch(`${server.base}/api/leads`, {
      headers: { 'x-user-id': '1' },
    });
    assert.equal(res.status, 200);
    const rows = await res.json();

    assert.equal(rows.length, leadCount);
    // Descending order: Lead 50 first, Lead 1 last
    assert.equal(rows[0].name, 'Lead 50');
    assert.equal(rows[0].owner_name, 'User 2');
    assert.equal(rows[0].notes_count, 1); // 50 % 3 !== 0, 50 % 5 === 0

    const lead48 = rows.find((r) => r.name === 'Lead 48');
    assert.equal(lead48.owner_name, 'User 2');
    assert.equal(lead48.notes_count, 2); // 48 % 3 === 0

    const lead1 = rows.at(-1);
    assert.equal(lead1.name, 'Lead 1');
    assert.equal(lead1.owner_name, null);
    assert.equal(lead1.notes_count, 0);

    // 1 query for currentUser + 1 query for leads list (no N+1)
    assert.ok(queryCount <= 2, `Expected <= 2 queries, got ${queryCount}`);
  } finally {
    db.prepare = origPrepare;
    await server.close();
  }
});

test('GET /api/leads preserves team and ownership scoping for members', async () => {
  const db = openDb(':memory:');
  migrate(db);
  addUser(db, { id: 1, role: 'member', team: 'sales' });
  addUser(db, { id: 2, role: 'member', team: 'sales' });
  addUser(db, { id: 3, role: 'member', team: 'accounts' });

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  insertLead.run('Mine', 'mine@mail.example', 'Hi', 'sales', 1, '2026-12-25T01:00:00.000Z');
  insertLead.run('Unassigned Sales', 'u@mail.example', 'Hi', 'sales', null, '2026-12-25T02:00:00.000Z');
  insertLead.run('Other Sales Owner', 'o@mail.example', 'Hi', 'sales', 2, '2026-12-25T03:00:00.000Z');
  insertLead.run('Accounts Unassigned', 'a@mail.example', 'Hi', 'accounts', null, '2026-12-25T04:00:00.000Z');

  const server = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }) }));
  try {
    const res = await fetch(`${server.base}/api/leads`, {
      headers: { 'x-user-id': '1' },
    });
    assert.equal(res.status, 200);
    const rows = await res.json();
    assert.deepEqual(
      rows.map((r) => r.name),
      ['Unassigned Sales', 'Mine'],
    );
  } finally {
    await server.close();
  }
});
