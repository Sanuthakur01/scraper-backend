import express from 'express';
import { requirePermission } from '../auth.js';
import { HotPost, postUrl } from '../hotFeed.js';
import { hotFeedFilters } from '../hotFeedFilters.js';
import { hotFeedPage } from '../hotFeedPage.js';
import { priorAssignments } from '../hotFeedAssignments.js';
import { config } from '../config.js';
import { Lookup, apolloReady, requestPhone } from '../hotApollo.js';
import { contactKey, parseOutcomeInput } from '../outcomes.js';
import { activityRange, knownStudents, rosterNames } from './routes.js';
import { hotFeedReport } from '../hotFeedReport.js';
import { alreadyGiven, alreadyGivenText } from '../alreadyGiven.js';

const router = express.Router();
router.use(requirePermission('hot-feed'));

router.get('/report', requirePermission('all-sections'), async (req,res)=>{
  const range = activityRange(req.query);
  res.set('Cache-Control','private, no-store').json(await hotFeedReport(range, req.query.view));
});

// The feed can assign students without granting permission to edit job openings.
router.get('/student-suggestions', async (req,res)=>{
  res.json(await knownStudents(req));
});

const actor = ({name,email}) => ({name,email});
function view(post, lookups, history, range) {
  const { _id, __v, source='LinkedIn', postedAt, author, headline, profile, position, text, review, emails, phones, notes, closed, changedBy } = post;
  const contacts = [];
  function contact(field, value, source, email, extraction) {
    const key = contactKey(field,value);
    const existing = contacts.find(c=>c.field===field && c.key===key);
    if (existing) {
      if (extraction) existing.extractions.push(extraction);
      return;
    }
    const outcomes = post.assignments.filter(a=>a.field===field && a.key===key && !a.endedAt).map(a=>{
      const last = a.history.at(-1);
      return { student:a.student, assignedBy:a.assignedBy, assignedAt:a.assignedAt, status:last?.status ?? '',
        note:last?.note ?? '', updatedBy:last?.by ?? a.assignedBy, updatedAt:last?.at ?? a.assignedAt, history:a.history };
    });
    contacts.push({field,value,key,source,email,outcomes,extractions:extraction ? [extraction] : undefined,
      previousAssignments:history?.get(field+':'+key)});
  }
  for (const phone of phones) contact('phone',phone,source);
  const hasPhone = phones.length > 0 || emails.some(email=>lookups.get(email)?.state==='found');
  for (const email of emails) {
    const found = lookups.get(email);
    if (!phones.length && found?.state==='found') {
      const at = found.extractedAt ?? found.updatedAt;
      if (!range || (at>=range.start && at<range.end)) {
        const extraction = { email, at, estimated:!found.extractedAt,
          by:found.requestedBy?.email ? actor(found.requestedBy) : null };
        for (const number of found.phones) contact('phone',number,'Apollo',email,extraction);
      }
    }
    contact('email',email,source);
    if (!hasPhone) {
      const c = contacts.at(-1);
      c.lookup = found?.state || 'ready';
      if (c.lookup==='pending') c.lookupStartedAt = found.requestedAt ?? found.createdAt;
      if (found?.reason) c.lookupReason = found.reason;
      if (['ready','failed'].includes(c.lookup) && !apolloReady()) c.lookup = 'offline';
      if (c.lookup==='failed') {
        c.retryAt = found.updatedAt;
        if (found.httpStatus>=400) c.lookupHttpStatus = found.httpStatus;
      }
    }
  }
  const {version,phoneKeys,filtered,...fields}=post.feedIndex || hotFeedFilters(post);
  return { id:String(_id), version:__v, source, url:postUrl(post),
    postedAt, author, headline, profile, position, text, review, contacts, notes, closed, changedBy, hottest:phones.length>0,
    ...fields, archived: post.assignments.filter(a=>a.endedAt) };
}

async function phoneLookups(posts) {
  const emails = posts.filter(p=>!p.phones.length).flatMap(p=>p.emails);
  if (!emails.length) return new Map();
  const rows = await Lookup.find({_id:{$in:emails}}, 'phones state updatedAt requestedBy extractedAt requestedAt createdAt reason httpStatus').lean();
  return new Map(rows.map(r=>[r._id,r]));
}

async function historyForPost(post, lookups) {
  const apollo = post.emails.flatMap(email=>{
    const lookup = lookups.get(email);
    return lookup?.state==='found' ? lookup.phones : [];
  });
  const histories = await priorAssignments([{_id:post._id,postedAt:post.postedAt,phones:post.phones,emails:post.emails,apollo}]);
  return histories.get(String(post._id));
}

async function sendPage(req,res,known=null) {
  const {posts,pinned,meta,stamps,histories,range} = await hotFeedPage(req.query,known);
  const lookups = await phoneLookups(pinned ? [...posts,pinned] : posts);
  res.set('Cache-Control','private, no-cache').json({...meta,posts:posts.map(p=>({
    ...view(p,lookups,histories.get(String(p._id)),range), stamp:stamps.get(String(p._id)),
  })),
    pinned:pinned ? view(pinned,lookups,await historyForPost(pinned,lookups),range) : null, apollo:apolloReady(), experience:config.experience});
}
router.get('/', (req,res)=>sendPage(req,res));
router.post('/refresh',express.json({limit:'2mb'}),(req,res)=>{
  if (!Array.isArray(req.body?.known)) return res.sendStatus(400);
  return sendPage(req,res,req.body.known);
});

router.post('/:id/apollo',express.json({limit:'2kb'}), async (req,res)=>{
  if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(400).json({error:'Invalid post.'});
  const post = await HotPost.findById(req.params.id).lean();
  if (!post) return res.status(404).json({error:'Post unavailable.'});
  const email = typeof req.body?.email==='string' ? req.body.email.trim().toLowerCase() : '';
  if (!email || !post.emails.includes(email)) return res.status(400).json({error:'Select an email from this post.'});
  const lookups = await phoneLookups([post]);
  if (post.phones.length || post.emails.some(e=>lookups.get(e)?.state==='found')) {
    return res.status(409).json({error:'This post already has a phone number.'});
  }
  const previous = lookups.get(email);
  if (previous?.state==='pending' || previous?.state==='missing') return res.json({state:previous.state});
  if (!apolloReady()) return res.status(503).json({error:'Apollo is not connected. Ask an admin to complete setup.'});
  if (previous?.state==='failed' && req.body.retryAt!==previous.updatedAt.toISOString()) {
    return res.status(409).json({error:'The lookup failed. Check the latest result before retrying.'});
  }
  await requestPhone(email,req.app.locals.apolloFetch,previous?.updatedAt,req.person,post._id);
  const result = await Lookup.findById(email,'state').lean();
  res.status(result.state==='pending'?202:200).json({state:result.state});
});

router.put('/:id',express.json({limit:'8kb'}), async (req,res)=>{
  if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.sendStatus(400);
  const post = await HotPost.findById(req.params.id);
  if (!post) return res.status(404).json({error:'Post unavailable.'});
  const conflict = () => res.status(409).json({error:'This post changed. Check the latest details and try again.'});
  const body = req.body ?? {};
  if (body.version !== post.__v) return conflict();
  const by = actor(req.person);
  const at = new Date();
  const fail = error => res.status(400).json({error});
  const lookups = await phoneLookups([post]);
  if (body.action === 'close' || body.action === 'reopen') {
    post.closed = body.action === 'close';
    post.notes.push({text:post.closed?'Marked done':'Reopened',by,at});
  } else if (body.action === 'title') {
    const title = String(body.title??'').trim();
    if (!title || title.length>180) return fail('Enter a position up to 180 characters.');
    post.position = title;
    post.review = false;
    post.notes.push({text:'Confirmed position: '+title,by,at});
  } else if (body.action === 'review') {
    if (!post.review) return fail('This post no longer needs review.');
    if (!['filtered','nonfiltered'].includes(body.decision)) return fail('Choose Filtered or Non-filtered.');
    const text = body.text ?? '';
    if (typeof text !== 'string' || text.length > 1000) return fail('Enter a note up to 1,000 characters.');
    post.reviewDecision = body.decision;
    post.review = false;
    const decision = body.decision === 'filtered' ? 'Approved for Filtered' : 'Reviewed as Non-filtered';
    post.notes.push({text:[decision,text.trim()].filter(Boolean).join(' · '),by,at});
  } else if (body.action === 'note') {
    const text = String(body.text??'').trim();
    if (!text || text.length>1000) return fail('Enter a note up to 1,000 characters.');
    post.notes.push({text,by,at});
  } else if (body.action === 'outcome') {
    const parsed = parseOutcomeInput({...body,job:req.params.id});
    if (parsed.error) return fail(parsed.error);
    const input = parsed.value;
    const {field,key} = input;
    const contact = view(post.toObject(),lookups).contacts.find(c=>c.field===field && c.key===key);
    if (!contact) return fail('Select a contact from this post.');
    let student = input.student;
    const same = post.assignments.find(a=>!a.endedAt && a.field===field && a.key===key && a.student.toLowerCase()===student.toLowerCase());
    if (input.add) {
      if (same) return fail('Already assigned to this student.');
      if (req.app.locals.lms?.db) {
        try { student = (await rosterNames(req.app.locals.lms)).get(student.toLowerCase()); }
        catch { return res.status(503).json({error:'Cannot verify the student list. Please try again.'}); }
        if (!student) return fail('Choose a student from the list.');
      }
      if (!input.again) {
        const other = await HotPost.exists({ assignments:{$elemMatch:{field,key,student,endedAt:null}} }).collation({locale:'en',strength:2});
        const given = await alreadyGiven({field,key,student,exceptJobs:[]});
        if (other || given) return res.status(409).json({code:'already-has',error:other ? student+' already has this contact on another post.' : alreadyGivenText(field,given)});
      }
      post.assignments.push({field,key,student,assignedAt:at,assignedBy:by});
    } else {
      if (!same) return fail('Assign the student before recording feedback.');
      if (input.remove) { same.endedAt=at; same.endedBy=by; }
      else same.history.push({status:input.status,note:input.note,at,by});
    }
  } else return fail('Unknown action.');
  post.changedBy = by;
  const history = await historyForPost(post,lookups);
  try { await post.save(); } catch (err) { if (err.name==='VersionError') return conflict(); throw err; }
  const result = view(post.toObject(),lookups,history);
  req.app.locals.feedChanged?.(result);
  res.json(result);
});
export default router;
