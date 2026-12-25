import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { addUser } from './helpers.js';

async function setup() {
  const db = openDb(':memory:');
  migrate(db);

  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'manager', team: 'sales' });
  addUser(db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(db, { id: 4, role: 'member', team: 'sales' });
  addUser(db, { id: 5, role: 'member', team: 'sales' });
  addUser(db, { id: 6, role: 'member', team: 'accounts' });

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const leadIds = {
    salesMgr: Number(insertLead.run('Sales Mgr Lead', 'sm@mail.example', 'Hi', 'sales', 2, '2026-12-25T01:00:00.000Z').lastInsertRowid),
    salesMember4: Number(insertLead.run('Sales Member 4 Lead', 's4@mail.example', 'Hi', 'sales', 4, '2026-12-25T02:00:00.000Z').lastInsertRowid),
    salesMember5: Number(insertLead.run('Sales Member 5 Lead', 's5@mail.example', 'Hi', 'sales', 5, '2026-12-25T03:00:00.000Z').lastInsertRowid),
    salesUnassigned: Number(insertLead.run('Sales Unassigned', 'su@mail.example', 'Hi', 'sales', null, '2026-12-25T04:00:00.000Z').lastInsertRowid),
    accountsMgr: Number(insertLead.run('Accounts Mgr Lead', 'am@mail.example', 'Hi', 'accounts', 3, '2026-12-25T05:00:00.000Z').lastInsertRowid),
    accountsMember6: Number(insertLead.run('Accounts Member 6 Lead', 'a6@mail.example', 'Hi', 'accounts', 6, '2026-12-25T06:00:00.000Z').lastInsertRowid),
    accountsUnassigned: Number(insertLead.run('Accounts Unassigned', 'au@mail.example', 'Hi', 'accounts', null, '2026-12-25T07:00:00.000Z').lastInsertRowid),
  };

  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function request(path, { method = 'GET', body, userId } = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(userId ? { 'x-user-id': String(userId) } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  async function listLeadNames(userId) {
    const res = await request('/api/leads', { userId });
    assert.equal(res.status, 200);
    return res.body.map((r) => r.name);
  }

  return {
    db,
    leadIds,
    request,
    listLeadNames,
    close: () => new Promise((r) => server.close(r)),
  };
}

test('sales manager sees all sales leads and no accounts leads', async () => {
  const t = await setup();
  try {
    const names = await t.listLeadNames(2);
    assert.deepEqual(names, [
      'Sales Unassigned',
      'Sales Member 5 Lead',
      'Sales Member 4 Lead',
      'Sales Mgr Lead',
    ]);
  } finally {
    await t.close();
  }
});

test('accounts manager sees all accounts leads and no sales leads', async () => {
  const t = await setup();
  try {
    const names = await t.listLeadNames(3);
    assert.deepEqual(names, [
      'Accounts Unassigned',
      'Accounts Member 6 Lead',
      'Accounts Mgr Lead',
    ]);
  } finally {
    await t.close();
  }
});

test('admin sees all leads across both teams', async () => {
  const t = await setup();
  try {
    const names = await t.listLeadNames(1);
    assert.deepEqual(names, [
      'Accounts Unassigned',
      'Accounts Member 6 Lead',
      'Accounts Mgr Lead',
      'Sales Unassigned',
      'Sales Member 5 Lead',
      'Sales Member 4 Lead',
      'Sales Mgr Lead',
    ]);
  } finally {
    await t.close();
  }
});

test('members see only own and unassigned leads in their own team', async () => {
  const t = await setup();
  try {
    const salesMemberNames = await t.listLeadNames(4);
    assert.deepEqual(salesMemberNames, [
      'Sales Unassigned',
      'Sales Member 4 Lead',
    ]);

    const accountsMemberNames = await t.listLeadNames(6);
    assert.deepEqual(accountsMemberNames, [
      'Accounts Unassigned',
      'Accounts Member 6 Lead',
    ]);
  } finally {
    await t.close();
  }
});

test('GET /api/leads/:id enforces leadScope across admin, manager, and member', async () => {
  const t = await setup();
  try {
    // Sales manager cannot read Accounts lead
    const salesMgrAccounts = await t.request(`/api/leads/${t.leadIds.accountsMgr}`, { userId: 2 });
    assert.equal(salesMgrAccounts.status, 404);
    assert.deepEqual(salesMgrAccounts.body, { error: 'Lead not found' });

    // Sales manager can read Sales lead (including another Sales member's)
    const salesMgrSales = await t.request(`/api/leads/${t.leadIds.salesMember5}`, { userId: 2 });
    assert.equal(salesMgrSales.status, 200);
    assert.equal(salesMgrSales.body.name, 'Sales Member 5 Lead');

    // Accounts manager cannot read Sales lead
    const acctMgrSales = await t.request(`/api/leads/${t.leadIds.salesMgr}`, { userId: 3 });
    assert.equal(acctMgrSales.status, 404);

    // Member cannot read another member's lead or another team's lead
    const memberOther = await t.request(`/api/leads/${t.leadIds.salesMember5}`, { userId: 4 });
    assert.equal(memberOther.status, 404);
    const memberOtherTeam = await t.request(`/api/leads/${t.leadIds.accountsMgr}`, { userId: 4 });
    assert.equal(memberOtherTeam.status, 404);

    // Member can read own and unassigned lead in their own team
    const memberOwn = await t.request(`/api/leads/${t.leadIds.salesMember4}`, { userId: 4 });
    assert.equal(memberOwn.status, 200);
    const memberUnassigned = await t.request(`/api/leads/${t.leadIds.salesUnassigned}`, { userId: 4 });
    assert.equal(memberUnassigned.status, 200);

    // Admin can read leads in both teams
    const adminSales = await t.request(`/api/leads/${t.leadIds.salesMember5}`, { userId: 1 });
    assert.equal(adminSales.status, 200);
    const adminAccounts = await t.request(`/api/leads/${t.leadIds.accountsMgr}`, { userId: 1 });
    assert.equal(adminAccounts.status, 200);
  } finally {
    await t.close();
  }
});

test('POST /api/leads/:id/notes enforces leadScope across admin, manager, and member', async () => {
  const t = await setup();
  try {
    // Sales manager cannot add note to Accounts lead
    const salesMgrOnAccounts = await t.request(`/api/leads/${t.leadIds.accountsMgr}/notes`, {
      method: 'POST',
      userId: 2,
      body: { text: 'Unauthorized note' },
    });
    assert.equal(salesMgrOnAccounts.status, 404);
    assert.equal(
      t.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(t.leadIds.accountsMgr).n,
      0,
    );

    // Accounts manager cannot add note to Sales lead
    const acctMgrOnSales = await t.request(`/api/leads/${t.leadIds.salesMgr}/notes`, {
      method: 'POST',
      userId: 3,
      body: { text: 'Unauthorized note' },
    });
    assert.equal(acctMgrOnSales.status, 404);

    // Sales member cannot add note to another member's lead or Accounts lead
    const memberOnOther = await t.request(`/api/leads/${t.leadIds.salesMember5}/notes`, {
      method: 'POST',
      userId: 4,
      body: { text: 'Unauthorized note' },
    });
    assert.equal(memberOnOther.status, 404);

    // Sales manager can add note to Sales lead
    const salesMgrOnSales = await t.request(`/api/leads/${t.leadIds.salesMember5}/notes`, {
      method: 'POST',
      userId: 2,
      body: { text: 'Manager note' },
    });
    assert.equal(salesMgrOnSales.status, 201);

    // Member can add note to own lead
    const memberOnOwn = await t.request(`/api/leads/${t.leadIds.salesMember4}/notes`, {
      method: 'POST',
      userId: 4,
      body: { text: 'Own note' },
    });
    assert.equal(memberOnOwn.status, 201);

    // Admin can add note to Accounts lead
    const adminOnAccounts = await t.request(`/api/leads/${t.leadIds.accountsMgr}/notes`, {
      method: 'POST',
      userId: 1,
      body: { text: 'Admin note' },
    });
    assert.equal(adminOnAccounts.status, 201);
  } finally {
    await t.close();
  }
});
