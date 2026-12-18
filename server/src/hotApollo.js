import { randomBytes, createHash } from 'node:crypto';
import mongoose from 'mongoose';
import express from 'express';
import { config } from './config.js';
import { HotPost } from './hotFeed.js';

// A single request per mailbox across posts. The callback capability is short-lived and single use.
const lookupSchema = new mongoose.Schema({
  _id: String, state: String, digest: { type: String, index: true },
  phones: [String], expires: Date,
}, { timestamps: true });
export const Lookup = mongoose.model('HotPhoneLookup', lookupSchema);
const hash = token => createHash('sha256').update(token).digest('hex');
export function apolloReady() {
  return Boolean(config.apolloKey && /^https:\/\/[^/?#]+(?:\/[^?#]*)?$/.test(config.apolloOrigin));
}

export const apolloHook = express.Router();
apolloHook.post('/hot-feed/apollo/:token', express.json({limit:'128kb'}), async (req, res) => {
  const people = req.body?.people;
  if (!Array.isArray(people) || people.length !== 1 || !people[0]) return res.sendStatus(400);
  const who = people[0];
  const filter = { digest: hash(req.params.token), state: 'pending', expires: { $gt: new Date() } };
  if (who.email) filter._id = String(who.email).trim().toLowerCase();
  const phones = [...new Set((Array.isArray(who.phone_numbers) ? who.phone_numbers : [])
    .filter(n => ['mobile','work_direct'].includes(n?.type_cd) && n.status_cd === 'valid_number')
    .map(n => n.sanitized_number).filter(n => typeof n === 'string' && /^\+[1-9]\d{7,14}$/.test(n)))];
  const result = await Lookup.updateOne(filter, { $set: { state: phones.length ? 'found' : 'missing', phones }, $unset: { digest: 1 } });
  return res.sendStatus(result.matchedCount ? 200 : 404);
});

export async function requestPhone(email, request = fetch) {
  const token = randomBytes(32).toString('hex');
  const digest = hash(token);
  try {
    await Lookup.create({ _id: email, digest, state: 'pending', expires: new Date(Date.now()+3600000) });
  } catch (error) {
    if (error.code === 11000) return;
    throw error;
  }
  try {
    const response = await request('https://api.apollo.io/api/v1/people/match', {
      method: 'POST', headers: { 'x-api-key': config.apolloKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, reveal_phone_number: true,
        webhook_url: config.apolloOrigin + '/api/hot-feed/apollo/' + token }),
      signal: AbortSignal.timeout(15000),
    });
    if (response.ok && (await response.json()).person) return;
    await Lookup.updateOne({digest}, {state:response.ok ? 'missing' : 'failed', $unset:{digest:1}});
  } catch {
    await Lookup.updateOne({digest}, {state:'failed', $unset:{digest:1}});
  }
}

// Only start on a configured server. Keep failures visible instead of repeatedly spending credits.
export function startApollo() {
  if (!apolloReady()) return;
  async function tick() {
    try {
      await Lookup.updateMany({state:'pending', expires:{$lt:new Date()}}, {state:'failed',$unset:{digest:1}});
      const emails = await HotPost.distinct('emails', {review:false,closed:false,phones:{$size:0}});
      const done = new Set(await Lookup.distinct('_id',{_id:{$in:emails}}));
      const email = emails.find(e => !done.has(e));
      if (email) await requestPhone(email);
    } catch { console.warn('Hot Feed lookup unavailable. Will check again.'); }
    setTimeout(tick, 10000).unref();
  }
  void tick();
}
