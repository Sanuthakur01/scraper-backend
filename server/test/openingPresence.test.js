import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server-core';
import { connectDb, disconnectDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { AuthError } from '../src/auth.js';
import { Activity, Job, NonFilteredJob, OpeningPresence } from '../src/models.js';
import { PRESENCE_TTL_MS } from '../src/api/openingPresence.js';

let mongo, server, base, job, other;
const session = 'editor-session-one';
const second = 'editor-session-two';
const post = (path, body, user = 'asha', role = 'RESEARCH_TEAM') => fetch(`${base}/${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `${user}:${role}` }, body: JSON.stringify(body),
});
const update = (id, active, user = 'asha', token = session) => post(`jobs/${id}/presence`, { session: token, active }, user);
const read = async (ids, user = 'observer') => {
  const res = await post('opening-presence/read', { jobs: ids.map(String) }, user);
  assert.equal(res.status, 200);
  return (await res.json()).workers;
};

before(async () => {
  mongo = await MongoMemoryServer.create();
  await connectDb(mongo.getUri());
  await OpeningPresence.init();
  const make = (fingerprint) => ({ fingerprint, title: 'Analyst', company: 'Example', course: 'data-analyst', primaryPlatform: 'Naukri', firstSeenAt: new Date(), lastSeenAt: new Date() });
  job = await Job.create(make('presence-filtered'));
  other = await NonFilteredJob.create(make('presence-nonfiltered'));
  server = createApp({ identify: async (req) => {
    const [userId, role] = (req.headers.authorization ?? '').split(':');
    if (!userId || userId === 'expired') throw new AuthError(401, 'Please sign in.');
    return { userId, role, name: userId, email: `${userId}@example.com` };
  } }).listen(0);
  base = `http://localhost:${server.address().port}/api`;
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await disconnectDb();
  if (mongo) await mongo.stop();
});

test('presence identifies the signed-in editor across filtered and nonfiltered jobs without changing contacts or credit', async () => {
  const before = await Job.findById(job._id).lean();
  const activities = await Activity.countDocuments();
  const response = await post(`jobs/${job.id}/presence`, { active: true, session, name: 'Forged Name', userId: 'someone-else' });
  assert.equal(response.status, 200);
  const expires = Date.parse((await response.json()).expiresAt);
  assert.ok(expires > Date.now() && expires <= Date.now() + PRESENCE_TTL_MS);
  assert.equal((await update(other.id, true, 'vanshika')).status, 200);
  const rows = await read([job.id, other.id]);
  assert.equal(rows.length, 2);
  assert.equal(rows.find((r) => r.job === job.id).name, 'asha');
  assert.equal(rows.find((r) => r.job === other.id).name, 'vanshika');
  assert.equal(rows[0].mine, false);
  assert.equal((await read([job.id], 'asha'))[0].mine, true);
  assert.equal(await Activity.countDocuments(), activities);
  assert.deepEqual(await Job.findById(job._id).lean(), before);
  await update(job.id, false);
  await update(other.id, false, 'vanshika');
});

test('simultaneous editors and multiple tabs are independent; one person cannot clear another person', async () => {
  const results = await Promise.all([update(job.id, true), update(job.id, true, 'vanshika'), update(job.id, true, 'asha', second)]);
  assert.ok(results.every((r) => r.status === 200));
  assert.equal((await read([job.id])).length, 2, 'one label per person, not per tab');
  await update(job.id, false, 'unrelated');
  assert.equal((await read([job.id])).length, 2);
  await update(job.id, false);
  assert.equal((await read([job.id])).length, 2, 'the second Asha tab remains active');
  await update(job.id, false, 'asha', second);
  assert.deepEqual((await read([job.id])).map((r) => r.name), ['vanshika']);
  await update(job.id, false, 'vanshika');
  assert.deepEqual(await read([job.id]), []);
});

test('expired editors disappear before TTL cleanup; heartbeats renew the same record', async () => {
  await update(job.id, true);
  await OpeningPresence.updateOne({ job: job._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  assert.deepEqual(await read([job.id]), []);
  await update(job.id, true);
  assert.equal((await read([job.id])).length, 1);
  assert.equal(await OpeningPresence.countDocuments({ job: job._id }), 1);
  await update(job.id, false);
});

test('presence validates jobs, sessions and permissions', async () => {
  assert.equal((await post('opening-presence/read', { jobs: [job.id] }, 'expired')).status, 401);
  assert.equal((await post('opening-presence/read', { jobs: [job.id] }, 'reader', 'STUDENT_MANAGEMENT')).status, 403);
  assert.equal((await post(`jobs/${job.id}/presence`, { active: true, session }, 'reader', 'STUDENT_MANAGEMENT')).status, 403);
  assert.equal((await post('opening-presence/read', { jobs: ['bad'] })).status, 400);
  assert.equal((await post('opening-presence/read', { jobs: Array(201).fill(job.id) })).status, 400);
  assert.equal((await post(`jobs/${job.id}/presence`, { active: true, session: { $ne: '' } })).status, 400);
  assert.equal((await post(`jobs/${job.id}/presence`, { active: 'yes', session })).status, 400);
  assert.equal((await update('000000000000000000000000', true)).status, 404);
  assert.deepEqual(await read([]), []);
});
