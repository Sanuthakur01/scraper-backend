import { randomBytes, createHash } from 'node:crypto';
import mongoose from 'mongoose';
import express from 'express';
import { config } from './config.js';

// A single request per mailbox across posts. The callback capability is short-lived and single use.
const lookupSchema = new mongoose.Schema({
  _id: String, state: String, digest: { type: String, index: true },
  phones: [String], expires: Date,
  requestedBy: { userId:String, name:String, email:String },
  requestedAt: Date, requestedFrom: mongoose.Schema.Types.ObjectId, extractedAt: Date,
}, { timestamps: true });
export const Lookup = mongoose.model('HotPhoneLookup', lookupSchema);
const hash = token => createHash('sha256').update(token).digest('hex');
export function apolloReady() {
  if (!config.apolloKey || !URL.canParse(config.apolloOrigin)) return false;
  const url = new URL(config.apolloOrigin);
  return url.protocol === 'https:' && url.origin === config.apolloOrigin;
}

export const apolloHook = express.Router();
apolloHook.post('/hot-feed/apollo/:token', express.json({limit:'128kb'}), async (req, res) => {
  const people = req.body?.people;
  const missing = req.body?.missing_records === 1 && Array.isArray(people) && !people.length;
  if (!missing && (!Array.isArray(people) || people.length !== 1 || !people[0])) return res.sendStatus(400);
  const who = people[0] ?? {};
  const filter = { digest: hash(req.params.token), state: 'pending', expires: { $gt: new Date() } };
  if (who.email) filter._id = String(who.email).trim().toLowerCase();
  const phones = [...new Set((Array.isArray(who.phone_numbers) ? who.phone_numbers : [])
    .filter(n => ['mobile','work_direct'].includes(n?.type_cd) && n.status_cd === 'valid_number')
    .map(n => n.sanitized_number).filter(n => typeof n === 'string' && /^\+[1-9]\d{7,14}$/.test(n)))];
  const failed = ['failed','error'].includes(who.status) || ['failed','error'].includes(req.body.status);
  const result = await Lookup.updateOne(filter, {
    $set: { state: failed ? 'failed' : phones.length ? 'found' : 'missing', phones: failed ? [] : phones,
      extractedAt: !failed && phones.length ? new Date() : null },
    $unset: { digest: 1 },
  });
  return res.sendStatus(result.matchedCount ? 200 : 404);
});

export async function requestPhone(email, request = fetch, retryAt, person, postId) {
  email = email.trim().toLowerCase();
  const token = randomBytes(32).toString('hex');
  const digest = hash(token);
  // Only the winning claim gets credit. A retry replaces a failed attempt's requester.
  const pending = { digest, state: 'pending', expires: new Date(Date.now()+3600000),
    requestedAt:new Date(), requestedFrom:postId ?? null,
    requestedBy:person ? { userId:person.userId, name:person.name, email:person.email?.trim().toLowerCase() } : null };
  if (retryAt) {
    // Claim this specific failure once, even if two staff retry at the same time.
    const result = await Lookup.updateOne({ _id: email, state: 'failed', updatedAt: retryAt }, { $set: pending });
    if (!result.matchedCount) return;
  } else {
    try {
      await Lookup.create({ _id: email, ...pending });
    } catch (error) {
      if (error.code === 11000) return;
      throw error;
    }
  }
  try {
    const response = await request('https://api.apollo.io/api/v1/people/match', {
      method: 'POST', headers: { 'x-api-key': config.apolloKey, 'Content-Type': 'application/json', 'Cache-Control':'no-cache' },
      body: JSON.stringify({ email, reveal_phone_number: true, reveal_personal_emails: false,
        webhook_url: config.apolloOrigin + '/api/hot-feed/apollo/' + token }),
      signal: AbortSignal.timeout(15000),
    });
    if (response.ok && (await response.json()).person) return;
    await Lookup.updateOne({digest}, {state:response.ok ? 'missing' : 'failed', $unset:{digest:1}});
  } catch {
    await Lookup.updateOne({digest}, {state:'failed', $unset:{digest:1}});
  }
}

// A timeout releases the manual retry button. Never initiate a paid lookup on a timer.
export function startApolloExpiry() {
  async function tick() {
    try {
      await Lookup.updateMany({state:'pending', expires:{$lt:new Date()}}, {state:'failed',$unset:{digest:1}});
    } catch { console.warn('Hot Feed lookup unavailable. Will check again.'); }
    setTimeout(tick, 60000).unref();
  }
  void tick();
}
