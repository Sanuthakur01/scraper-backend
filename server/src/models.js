import mongoose from 'mongoose';

// One document per unique job. The same job seen on several platforms is one document
// with several entries in `platforms` and `links`.
const jobSchema = new mongoose.Schema(
  {
    fingerprint: { type: String, required: true }, // company|title|city of the first listing, see normalize.js
    fingerprints: [String], // the same key for every listing merged into this job
    title: { type: String, required: true },
    company: String,
    course: { type: String, required: true },
    cities: [String],
    isRemote: Boolean,
    experienceMin: Number,
    experienceMax: Number,
    experienceText: String,
    experienceBand: String, // fresher | 1 … 5 | 5+ (more than 5) | unknown (normalize.js experienceBand)
    salaryText: String,
    skills: [String],
    postedAt: Date, // the platform's own posting date (best effort)
    firstSeenAt: { type: Date, required: true }, // when our collector first found it: drives "new jobs"
    lastSeenAt: { type: Date, required: true },
    primaryPlatform: { type: String, required: true }, // the one platform that gets the count
    platforms: [String],
    links: mongoose.Schema.Types.Mixed, // { LinkedIn: url, Naukri: url, ... }
    sourceKeys: [String], // "Naukri:120526025748": every platform listing merged into this job
    // Contact details written in the postings themselves. Only the collector changes these: from the search
    // results when the job is found, and from the full Naukri page afterwards (collector/naukriDetails.js).
    foundPhones: [String], // "+91 98765 43210"
    foundEmails: [String],
    // Naukri jobs: the posting's full page was read for contact details (collector/naukriDetails.js): when, and
    // status 'ok' or 'gone' (the posting was no longer on Naukri). website: the company's site, when Naukri gives
    // it. Absent = not read yet (only jobs first seen in the last NAUKRI_DETAILS_DAYS days are read).
    naukriDetail: {
      type: new mongoose.Schema({ at: Date, status: String, website: String }, { _id: false }),
      default: undefined,
    },
    // HR contact and the students the job is assigned to, typed in on the dashboard (api/followUp.js).
    // Only the dashboard changes this, so a collection never overwrites it, and a job with it is never
    // removed by the cleanup. Shown instead of the found phone/email. Absent = nothing entered.
    // phoneKeys: the phone number(s) as bare digits (see phoneKey), so a number can't be entered twice.
    starredContact: {
      type: new mongoose.Schema({ field: { type: String, enum: ['phone', 'email'] }, key: String }, { _id: false }),
      default: undefined,
    },
    manual: {
      type: new mongoose.Schema(
        {
          hrNames: { type: [String], default: undefined }, // the HR people's names
          hrProfiles: { type: [String], default: undefined }, // links to their profiles (e.g. LinkedIn)
          foundBy: String, // where the HR contact was found: signalhire | apollo | linkedin | naukri | indeed | apify | incoming-call (followUp.js HR_SOURCES)
          phone: String,
          phoneKeys: { type: [String], default: undefined },
          email: String,
          remarks: String,
          assignedTo: { type: [String], default: undefined }, // students this job is assigned to
          updatedAt: Date,
        },
        { _id: false },
      ),
      default: undefined,
    },
    // NonFilteredJob only: why the keep rules leave it out: 'big-company' | 'experience' (under the
    // minimum) | 'senior' (over the maximum: 5+ years) | 'no-experience' (not stated, and not the same job as a
    // kept one). See leftOutReason.
    leftOutBy: String,
    // NonFilteredJob only: one of a course's extra searches (extraSearchTerms) found it, and no main search
    // kept it (else it would be a kept job). Such a job that passes the keep rules has leftOutBy 'extra-search'.
    fromExtraSearch: Boolean,
    // A job a staff member added by hand on the dashboard (an opening the collector missed: src/addedJobs.js),
    // on the site "Added by team". Absent = found by the collector. Such a job is never removed by the cleanup or
    // by reclassify, and its course (the staff's choice) is never changed.
    addedBy: {
      type: new mongoose.Schema({ userId: String, email: String, name: String, at: Date }, { _id: false }),
      default: undefined,
    },
  },
  { versionKey: false, minimize: false },
);

// A platform listing ("Naukri:120526025748") can belong to only one stored job: the database itself
// refuses a second record for it, as a last guard against duplicates.
jobSchema.index({ sourceKeys: 1 }, { unique: true, partialFilterExpression: { sourceKeys: { $type: 'string' } } });
jobSchema.index({ fingerprint: 1, lastSeenAt: -1 });
jobSchema.index({ firstSeenAt: -1 });
jobSchema.index({ course: 1, firstSeenAt: -1 });
jobSchema.index({ lastSeenAt: 1 });
// "Is this phone number already on another job?" (api/followUp.js)
jobSchema.index({ 'manual.phoneKeys': 1 });
jobSchema.index({ foundPhones: 1 });
// The jobs the team added by hand (GET /added-jobs, and their links when one is added again): only those.
jobSchema.index({ 'addedBy.at': -1 }, { partialFilterExpression: { 'addedBy.at': { $exists: true } } });

export const Job = mongoose.model('Job', jobSchema);

// "Non-filtered" jobs: openings that fit a course but that the keep rules leave out (a large IT
// services firm, under the minimum experience, or experience not stated). Same shape and indexes as
// Job, in their own collection, so the filtered jobs above are never mixed with them; the dashboard's
// Filtered / Non-filtered switch picks the collection. A platform listing is never in both.
export const NonFilteredJob = mongoose.model('NonFilteredJob', jobSchema.clone(), 'nonfilteredjobs');

// Temporary editing presence, shared by every API instance. It never changes contact credit or activity.
// Reads check expiresAt themselves: MongoDB's TTL cleanup can run later.
const openingPresenceSchema = new mongoose.Schema({
  job: { type: mongoose.Schema.Types.ObjectId, required: true },
  session: { type: String, required: true },
  userId: { type: String, required: true },
  name: String,
  email: String,
  expiresAt: { type: Date, required: true },
});
openingPresenceSchema.index({ job: 1, userId: 1, session: 1 }, { unique: true });
openingPresenceSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const OpeningPresence = mongoose.model('OpeningPresence', openingPresenceSchema);

// One document per collector run, so the dashboard can show "last refreshed" and failures can be traced.
const searchSchema = new mongoose.Schema(
  {
    platform: String,
    course: String,
    term: String,
    extra: Boolean, // one of the course's extraSearchTerms
    location: String, // only for platforms searched city by city
    status: String, // ok | error
    items: Number,
    error: String,
    note: String,
    actorRunId: String,
    durationMs: Number,
  },
  { _id: false },
);

// One per platform, written as soon as that platform's results are saved.
const platformSchema = new mongoose.Schema(
  {
    platform: String,
    via: String, // apify | scraper
    searches: Number,
    failedSearches: Number,
    fetched: Number,
    inIndia: Number,
    matched: Number, // matched a course
    bigCompany: Number, // left out: excluded company (config/filters.js)
    outsideExperience: Number, // left out: minimum experience outside the 2-5 year range
    noExperience: Number, // didn't state experience...
    noExperienceKept: Number, // ...but matched a 2-5 year job on another platform, so added to it
    kept: Number,
    extraSearch: Number, // matched a course in an extra search: non-filtered unless a main search also found it
    newJobs: Number,
    knownJobs: Number,
    rawFile: String, // raw results on disk; `npm run replay` can load them again
    saveError: String,
    savedLater: Boolean, // the first save failed; a later retry in the same run saved it
    savedAt: Date,
  },
  { _id: false },
);

const collectorRunSchema = new mongoose.Schema(
  {
    startedAt: { type: Date, required: true },
    // The run lock: stops two collections running at once (see startRun in collector/collect.js).
    lockedAt: Date, // real start time
    lockedBy: { host: String, pid: Number }, // the PC and process running it
    heartbeatAt: Date, // updated every 30 seconds while it runs
    finishedAt: Date,
    lookbackDays: Number, // postings searched from the last N days (1 = daily; more = a backfill)
    onlyCourses: { type: [String], default: undefined }, // `--course`: the only courses searched (none = all)
    coverageFrom: Date, // startedAt minus lookbackDays: the earliest posting date this run looked for
    status: { type: String, enum: ['running', 'success', 'partial', 'failed'], default: 'running' },
    platforms: [platformSchema],
    searches: [searchSchema],
    totals: {
      fetched: Number,
      inIndia: Number,
      matched: Number,
      bigCompany: Number,
      outsideExperience: Number,
      noExperience: Number,
      noExperienceKept: Number,
      extraSearch: Number, // matched a course in an extra search (non-filtered unless a main search found it too)
      unique: Number,
      inserted: Number,
      updated: Number,
      removedOld: Number,
      // Non-filtered jobs (NonFilteredJob) saved by this run. alreadyKept: left-out listings that are
      // the same opening as a kept job, so not added; removedAsKept: stored non-filtered jobs that
      // turned out to be the same opening as a kept job, so removed (the kept job wins).
      nonFiltered: {
        inserted: Number,
        updated: Number,
        alreadyKept: Number,
        removedAsKept: Number,
        removedOld: Number,
      },
    },
    nonFilteredError: String, // the non-filtered save failed (the kept jobs are saved regardless)
    error: String,
    // The Naukri job pages read after this run for contact details (collector/naukriDetails.js): how many were
    // read, were gone from Naukri, or couldn't be read (tried again next run), and what they gave.
    naukriDetails: {
      type: new mongoose.Schema(
        { candidates: Number, read: Number, gone: Number, failed: Number, jobsWithNewContacts: Number, phones: Number, emails: Number, durationMs: Number },
        { _id: false },
      ),
      default: undefined,
    },
  },
  { versionKey: false },
);

collectorRunSchema.index({ startedAt: -1 });

export const CollectorRun = mongoose.model('CollectorRun', collectorRunSchema);

// One document per change someone made on the dashboard: who (from their Clerk sign-in, not from the
// browser), when, which job, and what changed in its HR details (src/activity.js). Kept for good, also
// after the job itself is removed, so the job's title and company are copied in.
const changeSchema = new mongoose.Schema(
  {
    // hrName | hrProfile | phone | email | assignedTo | remarks, or about one number/email in the
    // performance report: contactStudent (who it was given to) | contactRemark (how it went)
    field: { type: String, required: true },
    change: { type: String, required: true }, // added | edited | removed
    before: [String], // the values before (the notes as one value)
    after: [String],
    added: [String], // in a list: values that are new …
    removed: [String], // … and values that are gone
    // contactStudent / contactRemark: which number or email; for contactRemark also whose call (student; '' or
    // missing: a remark made before anyone was given it, or from before a number could go to several students)
    contact: { type: new mongoose.Schema({ field: String, value: String, student: String }, { _id: false }), default: undefined },
    // phone / email: of the values added, the ones the same company's other jobs already had (copied, not found:
    // the Performance report doesn't count them)
    known: { type: [String], default: undefined },
  },
  { _id: false },
);

const activitySchema = new mongoose.Schema(
  {
    at: { type: Date, required: true },
    actor: {
      userId: { type: String, required: true }, // Clerk user id
      email: { type: String, required: true },
      name: String,
      role: String, // their role at the time
    },
    action: { type: String, required: true }, // added | edited | removed: all the changes together (a job added or removed by hand: added | removed)
    via: String, // 'ai': made with IJF AI (confirmed by the person in the chat)
    job: {
      id: { type: mongoose.Schema.Types.ObjectId, required: true },
      set: String, // filtered | nonfiltered
      title: String,
      company: String,
      course: String,
    },
    changes: { type: [changeSchema], required: true },
    // Immutable snapshot when an active assignment ends, including pre-history remarks.
    endedAssignment: {
      type: new mongoose.Schema({
        field: String, key: String, student: String, assignedAt: Date,
        assignedBy: { email: String, name: String },
        history: [new mongoose.Schema({ status: String, note: String, at: Date, by: { email: String, name: String } }, { _id: false })],
      }, { _id: false }),
      default: undefined,
    },
    // "Use this HR": the HR contact was copied from this job of the same company (POST /jobs/:id/copy-hr)
    copiedFrom: {
      type: new mongoose.Schema({ id: mongoose.Schema.Types.ObjectId, set: String, title: String, company: String }, { _id: false }),
      default: undefined,
    },
    // The job itself was added by hand (POST /added-jobs): its link, and whether its company was new to the HR
    // database (no job of it in either set before). The HR contact typed with it is in `changes`, as for any save.
    newJob: { type: new mongoose.Schema({ url: String, newCompany: Boolean }, { _id: false }), default: undefined },
    // A job added by hand was removed again (DELETE /added-jobs/:id): its link.
    removedJob: { type: new mongoose.Schema({ url: String }, { _id: false }), default: undefined },
  },
  { versionKey: false },
);

activitySchema.index({ at: -1 });
activitySchema.index({ 'job.id': 1, at: -1 });
activitySchema.index({ 'actor.email': 1, at: -1 });

export const Activity = mongoose.model('Activity', activitySchema);

// The follow-up of one HR phone number or email of a job given to one student (src/outcomes.js): the student
// and how their call went. A number can go to several students, each with a remark of their own: one per job,
// number/email (key: bare digits, or the address in lower case) and student (the same name in any case is the
// same student); student '' (or missing) holds a remark made before anyone was given it. Kept apart from the
// job's typed-in details, so editing those never touches it.
const contactOutcomeSchema = new mongoose.Schema(
  {
    job: { type: mongoose.Schema.Types.ObjectId, required: true },
    field: { type: String, required: true }, // phone | email
    key: { type: String, required: true },
    value: String, // as written
    student: String,
    assignedAt: Date,
    assignedBy: { email: String, name: String },
    status: String, // dnp | busy | switched-off | wrong | not-person | cv-shared | no-openings | expired | other (outcomes.js REMARKS)
    note: String, // the words of an "Others" remark
    // Every remark recorded on this call, oldest first (a new one is added, never replacing the ones before);
    // status and note are the latest. Absent on a record from before 23 Nov 2026: its one remark is status/note.
    history: {
      type: [new mongoose.Schema({ status: String, note: String, at: Date, by: { email: String, name: String } }, { _id: false })],
      default: undefined,
    },
    updatedAt: Date,
    updatedBy: { email: String, name: String },
  },
  { versionKey: false },
);
export const STUDENT_COLLATION = { locale: 'en', strength: 2 }; // "Riya" and "riya" are one student
contactOutcomeSchema.index({ job: 1, field: 1, key: 1, student: 1 }, { unique: true, collation: STUDENT_COLLATION });

export const ContactOutcome = mongoose.model('ContactOutcome', contactOutcomeSchema);

// An HR person's call to one of our students, logged by the team (src/incomingCalls.js): kept for good.
const incomingCallSchema = new mongoose.Schema(
  {
    at: { type: Date, required: true }, // when the call came
    phone: { type: String, required: true }, // the HR's number, as written
    phoneKey: { type: String, required: true }, // bare digits (phoneKey)
    hrName: String,
    email: String,
    company: { type: String, required: true }, // as chosen from our HR database, or typed
    companyKey: { type: String, required: true }, // companyKey(company): the same company however it is spelled
    // The opening the call was about (a stored job of the company), if chosen.
    job: { type: new mongoose.Schema({ id: mongoose.Schema.Types.ObjectId, set: String, title: String, course: String }, { _id: false }), default: undefined },
    course: { type: String, required: true }, // the course of the student called
    student: String,
    source: String, // where the HR found the student: incomingCalls.js CALL_SOURCES
    outcome: String, // what came of it: incomingCalls.js CALL_OUTCOMES ('' = not said yet)
    note: String,
    // The HR number in our HR database: added to the opening now (added), or already saved on a job (added: false,
    // job: that one); problem: why it couldn't be added.
    number: {
      type: new mongoose.Schema(
        { added: Boolean, job: { id: mongoose.Schema.Types.ObjectId, set: String, title: String, company: String }, problem: String },
        { _id: false },
      ),
      default: undefined,
    },
    createdAt: { type: Date, required: true },
    createdBy: { email: String, name: String },
    updatedAt: Date,
    updatedBy: { email: String, name: String },
  },
  { versionKey: false },
);
incomingCallSchema.index({ at: -1 });
incomingCallSchema.index({ companyKey: 1, at: -1 });

export const IncomingCall = mongoose.model('IncomingCall', incomingCallSchema, 'incomingcalls');

// ---------- IJF AI (src/ai/) ----------

// A change IJF AI suggested in a chat, done only when the person clicks Confirm.
const chatActionSchema = new mongoose.Schema({
  type: { type: String, required: true }, // add-hr-details | set-follow-up
  summary: String, // what it will do, in words (contacts written as the person typed them)
  summaryForModel: String, // the same with stand-ins, for the AI's next turns
  payload: mongoose.Schema.Types.Mixed, // what is sent when confirmed (real values, never shown to the AI)
  status: { type: String, default: 'pending' }, // pending | done | failed | cancelled
  error: String,
  doneAt: Date,
});

const chatMessageSchema = new mongoose.Schema({
  role: { type: String, required: true }, // user | assistant
  content: { type: String, default: '' }, // as shown to the person
  modelContent: String, // a question as sent to the AI: phone numbers and emails replaced by [phone 1], [email 1]
  at: { type: Date, default: Date.now },
  cards: { type: [mongoose.Schema.Types.Mixed], default: undefined }, // what the screen shows beside the answer (contacts, jobs…)
  actions: { type: [chatActionSchema], default: undefined },
  tools: { type: [{ name: String, args: mongoose.Schema.Types.Mixed, _id: false }], default: undefined }, // what it looked up
  context: mongoose.Schema.Types.Mixed, // the page the question was asked on
  feedback: String, // up | down
  tokens: { prompt: Number, completion: Number },
  error: String,
});

// One conversation with IJF AI, kept for its person (only they can open it).
const chatSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    email: { type: String, required: true },
    name: String,
    title: String, // the first question, shortened
    messages: { type: [chatMessageSchema], default: [] },
    // [phone 1] / [email 1] -> the number or address the person typed (only on this server).
    secrets: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, versionKey: false },
);
chatSchema.index({ userId: 1, updatedAt: -1 });

export const Chat = mongoose.model('Chat', chatSchema);

// Questions and tokens per person per IST day: the daily limit, and the usage for admins.
const aiUsageSchema = new mongoose.Schema(
  {
    email: { type: String, required: true },
    day: { type: String, required: true }, // 2026-10-22 (IST)
    questions: { type: Number, default: 0 },
    promptTokens: { type: Number, default: 0 },
    completionTokens: { type: Number, default: 0 },
  },
  { versionKey: false },
);
aiUsageSchema.index({ email: 1, day: 1 }, { unique: true });

export const AiUsage = mongoose.model('AiUsage', aiUsageSchema);

// The day's briefing ("what changed since yesterday"), written once per IST day for everyone.
const aiBriefingSchema = new mongoose.Schema(
  {
    day: { type: String, required: true, unique: true },
    text: String,
    createdAt: Date,
    tokens: { prompt: Number, completion: Number },
  },
  { versionKey: false },
);

export const AiBriefing = mongoose.model('AiBriefing', aiBriefingSchema);
