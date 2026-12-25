import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { addUser } from './helpers.js';

function applyAndRecord(db, file) {
  db.exec(readFileSync(`server/migrations/${file}`, 'utf8'));
  db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(
    file,
    '2026-12-20T00:00:00.000Z',
  );
}

test('forward migration backfills notes.content from notes.body without overwriting existing content', async () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');

  // Simulate production state: 001 and 002 applied, leads and notes created in `body`
  applyAndRecord(db, '001_init.sql');
  applyAndRecord(db, '002_notes.sql');

  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  const insertLead = db.prepare('INSERT INTO leads (id, name, email, message, team) VALUES (?, ?, ?, ?, ?)');
  insertLead.run(1, 'Lead One', 'one@mail.example', 'Hello', 'sales');
  insertLead.run(2, 'Lead Two', 'two@mail.example', 'Hi', 'sales');

  db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(1, 1, 'Called customer');
  db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(1, 1, 'Sent proposal');
  db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(2, 1, 'Follow up Monday');

  // Now simulate 003 already applied in production (leaves `content` NULL for existing rows)
  applyAndRecord(db, '003_notes_content.sql');

  // Add a post-migration note whose `content` is already populated (must NOT be overwritten)
  db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
    2,
    1,
    'old body',
    'New formatted content',
  );

  // Confirm bug state right after 003
  const after003 = db.prepare('SELECT id, lead_id, body, content FROM notes ORDER BY id').all();
  assert.equal(after003[0].content, null);
  assert.equal(after003[1].content, null);
  assert.equal(after003[2].content, null);
  assert.equal(after003[3].content, 'New formatted content');

  // Run project migration runner (should apply 004 forward-only backfill)
  migrate(db);

  const afterBackfill = db.prepare('SELECT id, lead_id, body, content FROM notes ORDER BY id').all();
  assert.deepEqual(
    afterBackfill.map((n) => ({ lead_id: n.lead_id, content: n.content })),
    [
      { lead_id: 1, content: 'Called customer' },
      { lead_id: 1, content: 'Sent proposal' },
      { lead_id: 2, content: 'Follow up Monday' },
      { lead_id: 2, content: 'New formatted content' },
    ],
  );

  // Verify idempotency: running migrate() again does nothing and preserves all notes
  const rerun = migrate(db);
  assert.deepEqual(rerun, []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 4);

  // Verify API reads migrated notes and can add new notes
  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const lead1Res = await fetch(`${base}/api/leads/1`, { headers: { 'x-user-id': '1' } });
    assert.equal(lead1Res.status, 200);
    const lead1 = await lead1Res.json();
    assert.deepEqual(
      lead1.notes.map((n) => n.text),
      ['Called customer', 'Sent proposal'],
    );

    const addNoteRes = await fetch(`${base}/api/leads/1/notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user-id': '1' },
      body: JSON.stringify({ text: 'Booked demo' }),
    });
    assert.equal(addNoteRes.status, 201);

    const lead1AfterRes = await fetch(`${base}/api/leads/1`, { headers: { 'x-user-id': '1' } });
    const lead1After = await lead1AfterRes.json();
    assert.deepEqual(
      lead1After.notes.map((n) => n.text),
      ['Called customer', 'Sent proposal', 'Booked demo'],
    );
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('fresh database applies all migrations including 004 cleanly', () => {
  const db = openDb(':memory:');
  const ran = migrate(db);
  assert.ok(ran.includes('001_init.sql'));
  assert.ok(ran.includes('002_notes.sql'));
  assert.ok(ran.includes('003_notes_content.sql'));
  assert.ok(ran.includes('004_backfill_notes_content.sql'));
  assert.deepEqual(migrate(db), []);
});
