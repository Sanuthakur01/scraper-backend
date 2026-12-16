import express from 'express';
import { requirePermission } from '../auth.js';
import { Job, NonFilteredJob, OpeningPresence } from '../models.js';

export const PRESENCE_TTL_MS = 90_000;
const router = express.Router();
const validId = (id) => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id);

// A bounded batch of the openings currently on screen, independent of course/view/date filters.
router.post('/opening-presence/read', requirePermission('jobs-dashboard'), express.json({ limit: '16kb' }), async (req, res) => {
  const { jobs } = req.body ?? {};
  if (!Array.isArray(jobs) || jobs.length > 200 || !jobs.every(validId)) {
    return res.status(400).json({ error: 'Choose up to 200 openings.' });
  }
  const now = new Date();
  const records = await OpeningPresence.find({ job: { $in: jobs }, expiresAt: { $gt: now } }).lean();
  const workers = new Map();
  for (const record of records) {
    // Multiple tabs/editors belonging to one person should show that person just once.
    const key = `${record.job}|${record.userId}`;
    const previous = workers.get(key);
    if (previous && previous.expiresAt >= record.expiresAt) continue;
    workers.set(key, {
      job: String(record.job), name: record.name || record.email,
      mine: record.userId === req.person.userId, expiresAt: record.expiresAt,
    });
  }
  res.set('Cache-Control', 'no-store').json({ workers: [...workers.values()], serverTime: now });
});

// Advisory status, not a lock: concurrent editors keep their drafts and the existing save checks.
// The identity is always the authenticated person, never a name supplied by the browser.
router.post('/jobs/:id/presence', requirePermission('edit-hr-details'), express.json({ limit: '2kb' }), async (req, res) => {
  const { session, active } = req.body ?? {};
  if (!validId(req.params.id) || typeof session !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(session) || typeof active !== 'boolean') {
    return res.status(400).json({ error: 'Invalid opening activity.' });
  }
  const key = { job: req.params.id, session, userId: req.person.userId };
  if (!active) {
    await OpeningPresence.deleteOne(key);
    return res.json({ ok: true });
  }
  const exists = await Job.exists({ _id: req.params.id }) || await NonFilteredJob.exists({ _id: req.params.id });
  if (!exists) return res.status(404).json({ error: 'This opening is no longer stored.' });
  const expiresAt = new Date(Date.now() + PRESENCE_TTL_MS);
  await OpeningPresence.updateOne(key, { $set: {
    name: req.person.name, email: req.person.email, expiresAt,
  } }, { upsert: true });
  res.set('Cache-Control', 'no-store').json({ ok: true, expiresAt });
});

export default router;
