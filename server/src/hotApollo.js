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
  requestId: String, nextPollAt: Date, reason: String, httpStatus: Number, pollOnly: Boolean,
}, { timestamps: true });
lookupSchema.index({ state:1, nextPollAt:1 });
lookupSchema.index({ state:1, expires:1 });
export const Lookup = mongoose.model('HotPhoneLookup', lookupSchema);
const hash = token => createHash('sha256').update(token).digest('hex');
export function apolloReady() {
  if (!config.apolloKey || !URL.canParse(config.apolloOrigin)) return false;
  const url = new URL(config.apolloOrigin);
  return url.protocol === 'https:' && url.origin === config.apolloOrigin;
}

const clearPending = { digest:1, requestId:1, nextPollAt:1 };
const isFailure = status => ['failed','error','failure'].includes(status);
const isSkipped = status => ['skipped','not_attempted'].includes(status);

// Only store a category and HTTP status. Apollo errors can echo the address,
// API credentials or the one-time callback URL.
function failureReason(body, http) {
  const details = [body?.phone_enrichment, body?.people?.[0], body];
  const codes = details.flatMap(d => [d?.error_details?.code,d?.error_code,d?.code,d?.reason])
    .filter(v=>typeof v==='string').join(' ').toUpperCase();
  if (http===401 || /INVALID_API_KEY|UNAUTHENTICATED/.test(codes)) return 'auth';
  if (http===429 || /RATE_LIMIT|TOO_MANY_REQUESTS/.test(codes)) return 'rate-limit';
  const creditError = /(?:insufficient|not enough|out of|no remaining) (?:\w+ ){0,3}credits?\b/i;
  if (http===402 || /CREDITS?/.test(codes) || details.some(d=>
    [d?.error,d?.message,d?.error_details?.message].some(s=>typeof s==='string' && creditError.test(s)))) return 'credits';
  if (http===403 || /ACCESS_DENIED|FORBIDDEN|PERMISSION/.test(codes)) return 'permission';
  if ([400,422].includes(http) && /WEBHOOK_URL/.test(codes)) return 'webhook';
  if ([400,422].includes(http)) return 'invalid-request';
  if (http>=500) return 'unavailable';
  return http>=400 ? 'rejected' : 'enrichment';
}

// Both delivery paths race on the same pending attempt. A late callback or poll
// cannot replace a completed result or a newer manual retry.
async function finish(digest, state, phones=[], reason=null, email, httpStatus=null) {
  const resultReady = state==='found' || state==='missing';
  const filter = {digest, state:resultReady ? {$in:['pending','failed']} : 'pending', expires:{$gt:new Date()}};
  if (email) filter._id = String(email).trim().toLowerCase();
  // A lost acknowledgement does not mean Apollo stopped work. Keep accepting
  // its one-time callback until expiry or an explicit retry.
  const uncertain = ['network','request-timeout','unavailable','invalid-response'].includes(reason);
  const result = await Lookup.updateOne(filter, {
    $set:{state,phones,reason,httpStatus,extractedAt:state==='found' ? new Date() : null},
    $unset:uncertain ? {requestId:1,nextPollAt:1} : clearPending,
  });
  return result.matchedCount ? 200 : 404;
}

async function receiveResult(digest, body) {
  const people = body?.people;
  const who = people?.[0];
  if (isFailure(body?.status) || isFailure(who?.status)) return finish(digest,'failed',[],failureReason(body),who?.email);
  if (isSkipped(body?.status) || isSkipped(who?.status)) return finish(digest,'missing',[],'skipped',who?.email);
  if (body?.missing_records===1 && Array.isArray(people) && !people.length) return finish(digest,'missing');
  if (!Array.isArray(people) || people.length!==1 || !who || typeof who!=='object') return 400;
  const phones = [...new Set((Array.isArray(who.phone_numbers) ? who.phone_numbers : [])
    .filter(n => ['mobile','work_direct'].includes(n?.type_cd) && n.status_cd === 'valid_number')
    .map(n => n.sanitized_number).filter(n => typeof n === 'string' && /^\+[1-9]\d{7,14}$/.test(n)))];
  return finish(digest,phones.length?'found':'missing',phones,null,who.email);
}

export const apolloHook = express.Router();
apolloHook.post('/hot-feed/apollo/:token', express.json({limit:'128kb'}), async (req, res) => {
  res.sendStatus(await receiveResult(hash(req.params.token),req.body));
});

export async function requestPhone(email, request = fetch, retryAt, person, postId) {
  email = email.trim().toLowerCase();
  const token = randomBytes(32).toString('hex');
  const digest = hash(token);
  // Only the winning claim gets credit. A retry replaces a failed attempt's requester.
  const pending = { digest, state: 'pending', expires: new Date(Date.now()+3600000), reason:null, httpStatus:null, pollOnly:false,
    requestedAt:new Date(), requestedFrom:postId ?? null,
    requestedBy:person ? { userId:person.userId, name:person.name, email:person.email?.trim().toLowerCase() } : null };
  if (retryAt) {
    // Claim this specific failure once, even if two staff retry at the same time.
    const failed = { _id: email, state: 'failed', updatedAt: retryAt };
    // If Apollo rejected the callback URL, use its polling alternative on
    // the next manual attempt. Never send two enrichment requests per click.
    pending.pollOnly = Boolean(await Lookup.exists({...failed,reason:'webhook'}));
    const result = await Lookup.updateOne(failed, { $set: pending });
    if (!result.matchedCount) return;
  } else {
    try {
      await Lookup.create({ _id: email, ...pending });
    } catch (error) {
      if (error.code === 11000) return;
      throw error;
    }
  }
  let response,body;
  try {
    response = await request('https://api.apollo.io/api/v1/people/match', {
      method: 'POST', headers: { 'x-api-key': config.apolloKey, 'Content-Type': 'application/json', 'Cache-Control':'no-cache' },
      body: JSON.stringify({ email, reveal_phone_number: true, reveal_personal_emails: false,
        ...(pending.pollOnly ? {poll_only:true} : {webhook_url: config.apolloOrigin + '/api/hot-feed/apollo/' + token}) }),
      signal: AbortSignal.timeout(15000),
    });
    body = await response.json().catch(()=>null);
  } catch (error) {
    return finish(digest,'failed',[],error?.name==='TimeoutError'?'request-timeout':'network');
  }
  const fail = reason=>finish(digest,'failed',[],reason,null,response.status);
  const status = body?.phone_enrichment?.status;
  if (!response.ok || isFailure(status) || isFailure(body?.status) || body?.error || body?.error_details?.code)
    return fail(failureReason(body,response.status));
  if (!status && (!body || !Object.hasOwn(body,'person'))) return fail('invalid-response');
  if (isSkipped(status)) return finish(digest,'missing',[],'skipped');
  if (status!=='pending' && !body?.person) return finish(digest,'missing');
  // Only the top-level string is safe. The numeric ID can lose precision.
  const id = body?.request_id_str;
  if (status==='pending' && typeof id==='string' && /^-?\d{1,19}$/.test(id)) {
    await Lookup.updateOne({digest,state:'pending'},{$set:{requestId:id,nextPollAt:new Date(Date.now()+10000)}},
      {timestamps:false});
  } else if (pending.pollOnly) {
    return fail('no-poll-id');
  }
  // Older responses without a pollable ID can still arrive through the webhook.
}

const stopCodes = new Set([
  'WEBHOOK_RESULT.NOT_FOUND.REQUEST_ID_UNKNOWN','WEBHOOK_RESULT.NOT_FOUND.REQUEST_ID_ROUNDED',
  'WEBHOOK_RESULT.NOT_FOUND.REQUEST_ID_EXPIRED','WEBHOOK_RESULT.VALIDATION.REQUEST_ID_INVALID',
]);

async function pollResult(row, request) {
  const {digest,requestId}=row;
  const active={digest,requestId,state:'pending'};
  // Claim this check across server replicas. Recover after a worker exits mid-request.
  const claim=await Lookup.updateOne({...active,nextPollAt:row.nextPollAt},
    {$set:{nextPollAt:new Date(Date.now()+30000)}},{timestamps:false});
  if (!claim.matchedCount) return;
  let response,body;
  try {
    response=await request('https://api.apollo.io/api/v1/webhook_result/'+requestId,{
      method:'GET',headers:{'x-api-key':config.apolloKey,'Cache-Control':'no-cache'},
      signal:AbortSignal.timeout(10000),
    });
    body=await response.json().catch(()=>null);
  } catch { /* A failed status check leaves the original lookup active. */ }
  if (response?.ok && body?.webhook_result) {
    const code=await receiveResult(digest,body.webhook_result);
    if (code===200) return;
  }
  const details=body?.error_details;
  if (stopCodes.has(details?.code) || [401,403].includes(response?.status)) {
    if (row.pollOnly) return finish(digest,'failed',[],stopCodes.has(details?.code)?'no-poll-id':'poll-permission',null,response.status);
    // A key may allow enrichment but not status reads. Preserve webhook delivery.
    await Lookup.updateOne(active,{$unset:{nextPollAt:1}},{timestamps:false});
    return;
  }
  const suggestion=details?.suggestions?.find(s=>s.retry_after_seconds>0);
  const wait=Number(suggestion?.retry_after_seconds ?? response?.headers?.get('retry-after'));
  const age=Date.now()-row.requestedAt.getTime();
  const backoff=age<60000 ? 10 : age<300000 ? 30 : 120;
  const seconds=Math.max(backoff, Number.isFinite(wait) ? wait : 0, response?.status===429 ? 60 : 0);
  await Lookup.updateOne(active,{$set:{nextPollAt:new Date(Math.min(+row.expires,Date.now()+seconds*1000))}},
    {timestamps:false});
}

// Status reads only. Only a staff action can start a credit-consuming enrichment.
export async function checkApolloLookups(request=fetch) {
  const now=new Date();
  await Lookup.updateMany({state:'pending',expires:{$lte:now}},
    {$set:{state:'failed',reason:'timeout'},$unset:clearPending});
  if (!config.apolloKey) return;
  const due=await Lookup.find({state:'pending',expires:{$gt:now},nextPollAt:{$lte:now},requestId:{$type:'string'}},
    'digest requestId nextPollAt requestedAt expires pollOnly').sort({nextPollAt:1}).limit(4).lean();
  await Promise.all(due.map(row=>pollResult(row,request)));
}

export function startApolloWorker() {
  async function tick() {
    try {
      await checkApolloLookups();
    } catch { console.warn('Hot Feed lookup unavailable. Will check again.'); }
    setTimeout(tick, 5000).unref();
  }
  void tick();
}
