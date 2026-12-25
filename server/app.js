import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { createMailer, processPendingOutbox } from './lib/mailer.js';
import { leadScope } from './lib/access.js';
import { runDigest } from './lib/digest.js';

const TEAMS = ['sales', 'accounts'];
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function istDayBounds(now) {
  const ymd = new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
  return {
    start: new Date(`${ymd}T00:00:00+05:30`).toISOString(),
    end: new Date(`${ymd}T23:59:59.999+05:30`).toISOString(),
  };
}

export function createApp({
  db,
  mailer = createMailer(db),
  clock = () => new Date(),
  internalToken = process.env.INTERNAL_API_TOKEN,
} = {}) {
  const app = express();
  app.use(express.json());

  function currentUser(req) {
    const id = Number(req.get('x-user-id'));
    if (!id) return null;
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
  }

  function requireUser(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    req.user = user;
    next();
  }

  function requireInternal(req, res, next) {
    if (!internalToken) {
      return res.status(503).json({ error: 'Internal API token not configured' });
    }
    const provided = req.get('x-internal-token') ?? '';
    const expectedBuf = Buffer.from(internalToken);
    const providedBuf = Buffer.from(provided);
    if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
  }

  app.get('/api/health', (req, res) => res.json({ ok: true }));

  app.get('/api/users', (req, res) => {
    res.json(db.prepare('SELECT id, name, role, team FROM users ORDER BY id').all());
  });

  // Public enquiry form.
  app.post('/api/leads', async (req, res) => {
    const { name, email, phone, message, team, submission_id } = req.body ?? {};
    if (!name?.trim() || !email?.includes('@') || !message?.trim()) {
      return res.status(400).json({ error: 'Name, a valid email and a message are required' });
    }
    const leadTeam = TEAMS.includes(team) ? team : 'sales';
    const submissionId = typeof submission_id === 'string' && submission_id.trim() ? submission_id.trim() : null;
    const trimmedName = name.trim();
    const trimmedEmail = email.trim();
    const trimmedMessage = message.trim();
    const emailSubject = 'Thanks for your enquiry';
    const emailBody = `Hi ${trimmedName}, thanks for getting in touch. Our ${leadTeam} team will reply shortly.`;

    let leadId;
    let inserted = false;
    let outboxJob = null;

    db.exec('BEGIN');
    try {
      if (submissionId) {
        const result = db
          .prepare(
            `INSERT INTO leads (name, email, phone, message, team, submission_id)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING`,
          )
          .run(trimmedName, trimmedEmail, phone ?? null, trimmedMessage, leadTeam, submissionId);

        if (result.changes === 1) {
          leadId = Number(result.lastInsertRowid);
          inserted = true;
        } else {
          leadId = db.prepare('SELECT id FROM leads WHERE submission_id = ?').get(submissionId).id;
        }
      } else {
        const result = db
          .prepare('INSERT INTO leads (name, email, phone, message, team, submission_id) VALUES (?, ?, ?, ?, ?, NULL)')
          .run(trimmedName, trimmedEmail, phone ?? null, trimmedMessage, leadTeam);
        leadId = Number(result.lastInsertRowid);
        inserted = true;
      }

      const nowIso = clock().toISOString();
      if (inserted) {
        const outboxRes = db
          .prepare("INSERT INTO outbox (to_addr, subject, body, lead_id, status, claimed_at) VALUES (?, ?, ?, ?, 'sending', ?)")
          .run(trimmedEmail, emailSubject, emailBody, leadId, nowIso);
        outboxJob = { id: Number(outboxRes.lastInsertRowid), to_addr: trimmedEmail, subject: emailSubject, body: emailBody };
      } else {
        // Retry a previously failed outbox job, but do not double-send if already sending or sent.
        const claimed = db
          .prepare("UPDATE outbox SET status = 'sending', claimed_at = ? WHERE lead_id = ? AND sent_at IS NULL AND status = 'failed'")
          .run(nowIso, leadId);
        if (claimed.changes === 1) {
          outboxJob = db.prepare('SELECT id, to_addr, subject, body FROM outbox WHERE lead_id = ?').get(leadId);
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    if (!outboxJob) {
      return res.status(200).json({ id: leadId });
    }

    try {
      await mailer.send({
        to: outboxJob.to_addr,
        subject: outboxJob.subject,
        body: outboxJob.body,
        outboxId: outboxJob.id,
      });
      db.prepare("UPDATE outbox SET status = 'sent', sent_at = ? WHERE id = ?").run(new Date().toISOString(), outboxJob.id);
    } catch (err) {
      db.prepare("UPDATE outbox SET status = 'failed' WHERE id = ?").run(outboxJob.id);
      throw err;
    }

    res.status(inserted ? 201 : 200).json({ id: leadId });
  });

  app.get('/api/stats', (req, res) => {
    const { start, end } = istDayBounds(clock());
    const { leadsToday } = db
      .prepare('SELECT COUNT(*) AS leadsToday FROM leads WHERE created_at >= ? AND created_at <= ?')
      .get(start, end);
    res.json({ leadsToday });
  });

  app.get('/api/leads', requireUser, (req, res) => {
    const scope = leadScope(req.user);
    const rows = db
      .prepare(
        `SELECT leads.*, users.name AS owner_name, COUNT(notes.id) AS notes_count
         FROM leads
         LEFT JOIN users ON users.id = leads.owner_id
         LEFT JOIN notes ON notes.lead_id = leads.id
         WHERE ${scope.where}
         GROUP BY leads.id
         ORDER BY leads.created_at DESC`,
      )
      .all(...scope.params);

    res.json(rows);
  });

  function findVisibleLead(user, leadId) {
    const scope = leadScope(user);
    return db
      .prepare(`SELECT * FROM leads WHERE leads.id = ? AND (${scope.where})`)
      .get(leadId, ...scope.params);
  }

  app.get('/api/leads/:id', requireUser, (req, res) => {
    const lead = findVisibleLead(req.user, Number(req.params.id));
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const notes = db
      .prepare(
        `SELECT notes.id, notes.content AS text, notes.created_at, users.name AS author
         FROM notes JOIN users ON users.id = notes.author_id
         WHERE notes.lead_id = ? ORDER BY notes.created_at`,
      )
      .all(lead.id);

    res.json({ ...lead, notes });
  });

  app.post('/api/leads/:id/notes', requireUser, (req, res) => {
    const text = req.body?.text?.trim();
    if (!text) return res.status(400).json({ error: 'Note text is required' });
    const lead = findVisibleLead(req.user, Number(req.params.id));
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const result = db
      .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
      .run(lead.id, req.user.id, text, text);
    res.status(201).json({ id: Number(result.lastInsertRowid) });
  });

  // Called by the scheduler every morning at 9:00 AM IST.
  app.post('/api/internal/digest', requireInternal, async (req, res) => {
    const outbox = await processPendingOutbox(db, mailer, clock());
    const digest = await runDigest(db, mailer, clock());
    res.json({ ...digest, outbox });
  });

  // On-demand/scheduled sweep for unsent transactional outbox jobs.
  app.post('/api/internal/outbox', requireInternal, async (req, res) => {
    res.json(await processPendingOutbox(db, mailer, clock()));
  });

  return app;
}
