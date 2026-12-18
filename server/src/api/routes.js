import mongoose from 'mongoose';
import express from 'express';
import { config } from '../config.js';
import { COURSES } from '../config/courses.js';
import { addedJobReason, EXCLUDED_COMPANIES, overExperienceText, underExperienceText } from '../config/filters.js';
import { enabledSources } from '../config/sources.js';
import { Activity, CollectorRun, ContactOutcome, IncomingCall, Job, NonFilteredJob, STUDENT_COLLATION } from '../models.js';
import { contactChanges, overallAction } from '../activity.js';
import { contactKey, parseOutcomeInput, remarkChange, remarkHistory, remarkOf, REMARKS, studentChange, validStudentName } from '../outcomes.js';
import { POINTS } from '../points.js';
import { requirePermission } from '../auth.js';
import { HIDDEN_CITIES, SKILL_NAMES, companyGroupOf, companyKey, phoneKey, shownCities } from '../normalize.js';
import { alreadyGiven, alreadyGivenText } from '../alreadyGiven.js';
import { hiringPartners } from '../companies.js';
import { skillGaps, skillPlan } from '../skillGaps.js';
import { contactView, findPhoneOwner, FOUND_BY_REQUIRED, jobRow, manualRecord, MAX_STUDENTS, mergeEdit, parseFollowUpInput, PHONE_EXISTS, phoneKeysOf, sameCompanyValues } from './followUp.js';
import { companySpellings, forgetCompanySpellings, hasTypedHr, sameCompanyOf } from '../sameCompany.js';
import { addedJobDoc, checkAddedJob, findDuplicate, findEarlierInOtherSet, parseAddedJobInput, TEAM_PLATFORM } from '../addedJobs.js';
// The HR contact details "Found by" is about (activity.js field names).
const CONTACT_DETAILS = ['hrName', 'hrProfile', 'phone', 'email'];
import { searchEverything } from './search.js';
import { AllJobs } from './allJobs.js';
import { PRODUCTION_SRE_QUERY, ROLE_BOXES, roleTitleQuery, SRE_QUERY } from '../config/roleBoxes.js';
import { missingSettings } from '../interviews.js';
import { dashboardItem, dayOrder, IN_USE } from '../lmsInterviews.js';
import { callView, HOT_DAYS, hotCompanies, parseCallChange, parseCallInput, portalKeys } from '../incomingCalls.js';

const router = express.Router();
const STARTED_AT = new Date().toISOString(); // when this server started: settings added after it need a restart

// Every route's handler, by "GET /summary", so IJF AI's tools can run the same code in-process (src/ai/
// tools.js: callRoute) and always give the same numbers as the dashboard.
export const routeHandlers = new Map();
for (const method of ['get', 'put', 'post', 'delete']) {
  const register = router[method].bind(router);
  router[method] = (path, ...handlers) => {
    routeHandlers.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
    return register(path, ...handlers);
  };
}
const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * 60_000;
const IST = 'Asia/Kolkata';

// Which jobs a request reads: the kept (filtered) jobs; with ?view=nonfiltered the jobs the keep rules
// leave out (NonFilteredJob); with ?view=all both together (allJobs.js). Every route that reads jobs uses
// this, so the dashboard's Filtered / Non-filtered / All switch changes every number and list the same way.
const viewOf = (req) => (req.query.view === 'nonfiltered' || req.query.view === 'all' ? req.query.view : 'filtered');
const jobsFor = (req) => ({ filtered: Job, nonfiltered: NonFilteredJob, all: AllJobs })[viewOf(req)];

const wrap = (handler) => (req, res, next) => handler(req, res).catch(next);
const clampDays = (value, fallback, max) => Math.min(Math.max(Number.parseInt(value, 10) || fallback, 1), max);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const istDate = (date) => new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
const istDayStart = (dateStr) => new Date(Date.parse(`${dateStr}T00:00:00Z`) - IST_OFFSET_MS);
const csvCell = (value) => {
  const text = String(value ?? '');
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const latestRun = () =>
  CollectorRun.findOne({ status: { $in: ['success', 'partial'] } })
    .sort({ startedAt: -1 })
    .lean();

// When the daily collection started. Counts from before it come from a one-off backfill (if any),
// which fetches the newest postings first and may be incomplete for older days, so the trend chart
// marks those days.
async function dailySince() {
  const run = await CollectorRun.findOne(
    { status: { $in: ['success', 'partial'] }, $or: [{ lookbackDays: { $exists: false } }, { lookbackDays: { $lte: 1 } }] },
    { startedAt: 1 },
  )
    .sort({ startedAt: 1 })
    .lean();
  return run?.startedAt ?? null;
}

// A period is compared with the one before only when every IST day of both was collected (any
// finished run). A day without a run has almost no new jobs, and the next run's count then holds two
// days, so comparing would show a huge jump that didn't happen ("+5900% vs previous day"). Days
// before the daily collection began have no runs, so they are never compared either.
// A missed day still counts when a short catch-up (`--days 2` or `--days 3`, every course) ran within
// those days after it: it dates its jobs by when they were posted, and a posting from a day or two ago is
// almost always still listed. A longer backfill (e.g. 30 days) doesn't: the postings already taken down
// by then are missing, so its days would look quieter than they were.
const CATCH_UP_DAYS = 3;

async function collectedEveryDay(from, to) {
  const runs = await CollectorRun.find(
    { status: { $in: ['success', 'partial'] }, startedAt: { $gte: from, $lt: new Date(to.getTime() + CATCH_UP_DAYS * DAY_MS) } },
    { startedAt: 1, lookbackDays: 1, onlyCourses: 1 },
  ).lean();
  const collected = new Set();
  for (const run of runs) {
    const lookback = run.lookbackDays ?? 1;
    const reachesBack = lookback <= CATCH_UP_DAYS && !run.onlyCourses?.length ? lookback - 1 : 0;
    const day = istDayStart(istDate(run.startedAt)).getTime();
    for (let k = 0; k <= reachesBack; k++) collected.add(istDate(new Date(day - k * DAY_MS)));
  }
  for (let day = from.getTime(); day < to.getTime(); day += DAY_MS) {
    if (!collected.has(istDate(new Date(day)))) return false;
  }
  return true;
}

// The latest finished run of every course that searched the newest postings: a daily run or a short
// catch-up. A backfill (e.g. 30 days) or a run of only some courses doesn't count: run after midnight,
// it made "the latest day" a day the daily run hadn't collected yet (27 Oct 2026: an overnight backfill
// left it showing 7 kept and 0 non-filtered jobs). With no such run, the latest run of any kind.
const latestDailyRun = async () =>
  (await CollectorRun.findOne({
    status: { $in: ['success', 'partial'] },
    'onlyCourses.0': { $exists: false },
    $or: [{ lookbackDays: { $exists: false } }, { lookbackDays: { $lte: CATCH_UP_DAYS } }],
  })
    .sort({ startedAt: -1 })
    .lean()) ?? latestRun();

// Days are IST calendar days ending on the day of the latest daily run, so the dashboard
// shows the latest daily update even before today's run has happened.
async function dayRange(days) {
  const run = await latestDailyRun();
  const anchor = istDate(run?.startedAt ?? new Date());
  const end = new Date(istDayStart(anchor).getTime() + DAY_MS);
  const start = new Date(end.getTime() - days * DAY_MS);
  return { anchor, start, end, run };
}

// Used both to count what the dashboard shows (cards, charts) and to list the jobs behind a number
// (the job list's filters below), so a number and its list always agree.
// Listed on 2+ job sites: "Added by team" is not one (a job added by hand that a collection found on one site is
// on one site). It is in a job's platforms at most once, so: 3 or more entries, or 2 without it.
const ON_SEVERAL_SITES = {
  $or: [{ 'platforms.2': { $exists: true } }, { 'platforms.1': { $exists: true }, platforms: { $ne: TEAM_PLATFORM } }],
};
// HR details: an HR name, profile link, phone, email or note typed in, or a phone or email found in the
// posting. Students assigned alone don't count.
const typedIn = (field) => ({ [`manual.${field}`]: { $nin: [null, ''] } });
const listedIn = (field) => ({ [`manual.${field}.0`]: { $exists: true } });
const HAS_HR_DETAILS = {
  $or: [listedIn('hrNames'), listedIn('hrProfiles'), typedIn('phone'), typedIn('email'), typedIn('remarks'), { 'foundPhones.0': { $exists: true } }, { 'foundEmails.0': { $exists: true } }],
};
const SALARY_SHOWN = { salaryText: { $nin: [null, ''], $not: /not disclosed/i } };

// How old a posting was when our collector first found it: 'day' (up to 24 hours), '3days', 'week',
// 'month', 'older', or 'unknown' when the site shows no posting date.
const AGE_HOURS = { $divide: [{ $subtract: ['$firstSeenAt', '$postedAt'] }, 3_600_000] };
const POSTING_AGE = {
  $switch: {
    branches: [
      { case: { $not: [{ $ifNull: ['$postedAt', false] }] }, then: 'unknown' },
      { case: { $lte: [AGE_HOURS, 24] }, then: 'day' },
      { case: { $lte: [AGE_HOURS, 72] }, then: '3days' },
      { case: { $lte: [AGE_HOURS, 168] }, then: 'week' },
      { case: { $lte: [AGE_HOURS, 720] }, then: 'month' },
    ],
    default: 'older',
  },
};
const POSTING_AGES = ['day', '3days', 'week', 'month', 'older', 'unknown'];

// "2026-10-17" -> the start of that IST day, or null when it isn't a real date.
const dayParam = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value ?? ''))) return null;
  const start = istDayStart(String(value));
  return Number.isNaN(start.getTime()) ? null : start;
};

// A mistake in the request: answered with 400 and this message (app.js).
const badRequest = (message) => Object.assign(new Error(message), { status: 400, publicMessage: message });

const MAX_RANGE_DAYS = 366;

// The period a request asks for, as IST days:
// - ?from=2026-10-12&to=2026-10-15: those days, both included (a custom range; from=to is one day);
// - otherwise ?days=N: the last N days up to the latest collection day (see dayRange).
// days = how many days it covers, so "the period before" is the same length.
async function periodRange(query, fallbackDays, maxDays = 90) {
  const custom = customRange(query);
  if (custom) {
    const run = await latestDailyRun();
    return { ...custom, anchor: istDate(run?.startedAt ?? new Date()), run };
  }
  const days = clampDays(query.days, fallbackDays, maxDays);
  const range = await dayRange(days);
  return { days, ...range, from: istDate(range.start), to: range.anchor, custom: false };
}

// ?from=&to= (IST days, both included; from alone is one day) as { days, start, end, from, to, custom },
// or null when the request has neither. A date that doesn't exist, from after to, or too long: 400.
function customRange(query) {
  if (!query.from && !query.to) return null;
  const start = dayParam(query.from);
  const last = dayParam(query.to ?? query.from);
  const real = (date, value) => date && istDate(date) === String(value); // not "2026-02-31"
  if (!real(start, query.from) || !real(last, query.to ?? query.from)) throw badRequest('from and to must be dates like 2026-10-21.');
  if (start > last) throw badRequest('from must be on or before to.');
  const days = Math.round((last.getTime() - start.getTime()) / DAY_MS) + 1;
  if (days > MAX_RANGE_DAYS) throw badRequest(`Choose at most ${MAX_RANGE_DAYS} days.`);
  return { days, start, end: new Date(last.getTime() + DAY_MS), from: istDate(start), to: istDate(last), custom: true };
}

// A period of the activity record (people's changes, not collected jobs), so its days end today (IST),
// not on the latest collection day: ?days=N is today and the N-1 days before; or ?from=&to=.
export function activityRange(query) {
  const custom = customRange(query);
  if (custom) return custom;
  const days = clampDays(query.days, 1, MAX_RANGE_DAYS);
  const end = new Date(istDayStart(istDate(new Date())).getTime() + DAY_MS);
  const start = new Date(end.getTime() - days * DAY_MS);
  return { days, start, end, from: istDate(start), to: istDate(new Date(end.getTime() - DAY_MS)), custom: false };
}

function jobFilter(query, { start, end }) {
  // id: one job, whenever it was found (e.g. opened from the activity record).
  if (query.id && /^[a-f\d]{24}$/i.test(String(query.id))) return { _id: String(query.id) };
  // day: one IST day (a day clicked on the trend chart) instead of the period.
  const day = dayParam(query.day);
  const filter = { firstSeenAt: day ? { $gte: day, $lt: new Date(day.getTime() + DAY_MS) } : { $gte: start, $lt: end } };
  if (query.course === 'production-sre') filter.$and = [PRODUCTION_SRE_QUERY];
  else if (query.course === 'sre') filter.$and = [SRE_QUERY];
  else if (query.course) filter.course = String(query.course);
  if (query.platform) filter.platforms = String(query.platform); // listed on that site
  if (query.primary) filter.primaryPlatform = String(query.primary); // counted there: posted there first
  if (query.company) filter.company = String(query.company);
  if (query.city) filter.cities = String(query.city);
  if (query.skill) filter.skills = String(query.skill);
  if (query.exp) filter.experienceBand = String(query.exp);
  if (POSTING_AGES.includes(query.age)) filter.$expr = { $eq: [POSTING_AGE, query.age] };
  if (query.sites === '2') filter.$and = [...(filter.$and ?? []), ON_SEVERAL_SITES]; // its $or is not the search's
  if (query.salary === 'shown') Object.assign(filter, SALARY_SHOWN);
  // hr: 'none' = no HR details yet, 'some' = has them (the same test as the job list's withContact).
  if (query.hr === 'none') filter.$nor = [HAS_HR_DETAILS];
  if (query.hr === 'some') filter.$and = [...(filter.$and ?? []), HAS_HR_DETAILS];
  const search = String(query.q ?? '').trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    // A student's name finds the jobs assigned to them; an HR person's name finds their jobs.
    filter.$or = [{ title: rx }, { company: rx }, { 'manual.assignedTo': rx }, { 'manual.hrNames': rx }];
  }
  return filter;
}

const countBy = (rows) => Object.fromEntries(rows.map((r) => [r._id, r.count]));
// Group jobs by a field, keeping each value's jobs per course: { _id, count, byCourse: [{ k: course, v: n }] }.
const byCourseGroup = (field) => [
  { $group: { _id: { value: field, course: '$course' }, count: { $sum: 1 } } },
  { $group: { _id: '$_id.value', count: { $sum: '$count' }, byCourse: { $push: { k: '$_id.course', v: '$count' } } } },
];

// Platforms searched now, plus any switched off that still have jobs in the window
// (so platform totals always add up to the overall total).
async function platformsInUse(match, J = Job) {
  const searched = enabledSources(config.disabledSources).map((s) => s.platform);
  const inData = await J.distinct('platforms', match);
  return [...searched, ...inData.filter((p) => !searched.includes(p)).sort()];
}

const runSummary = (run) =>
  run && {
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    status: run.status,
    totals: run.totals,
    failedSearches: [
      ...(run.searches ?? [])
        .filter((s) => s.status === 'error')
        .map((s) => `${s.platform}: ${s.term}${s.location ? ` in ${s.location}` : ''}`),
      ...(run.platforms ?? [])
        .filter((p) => p.saveError)
        .map((p) => `${p.platform}: results not saved (run npm run replay)`),
    ],
  };

router.get('/meta', requirePermission('view'), wrap(async (req, res) => {
  const J = jobsFor(req);
  const since = new Date(Date.now() - 30 * DAY_MS);
  const [run, cities, platforms, oldest, newest] = await Promise.all([
    latestRun(),
    J.aggregate([
      { $match: { firstSeenAt: { $gte: since } } },
      { $unwind: '$cities' },
      { $match: { cities: { $nin: HIDDEN_CITIES } } },
      { $group: { _id: '$cities', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 60 },
    ]),
    platformsInUse({ firstSeenAt: { $gte: since } }, J),
    J.findOne({}, { firstSeenAt: 1 }).sort({ firstSeenAt: 1 }).lean(),
    J.findOne({}, { firstSeenAt: 1 }).sort({ firstSeenAt: -1 }).lean(),
  ]);
  const lastRunDay = istDate(run?.startedAt ?? new Date());
  const newestDay = newest ? istDate(newest.firstSeenAt) : lastRunDay;
  res.json({
    courses: COURSES.map(({ id, name }) => ({ id, name })),
    platforms,
    cities: cities.map((c) => c._id).sort((a, b) => a.localeCompare(b)),
    scheduleLabel: config.scheduleLabel,
    // The rules jobs must pass to be kept (config/filters.js), shown on the dashboard.
    filters: { experience: config.experience, excludedCompanies: EXCLUDED_COMPANIES },
    lastRun: runSummary(run),
    aiEnabled: Boolean(req.app?.locals.ai), // IJF AI is set up (OPEN_AI_API_KEY)
    // The days jobs are stored for (oldest to newest): what a custom period can choose from.
    dataDays: { first: oldest ? istDate(oldest.firstSeenAt) : null, last: newestDay > lastRunDay ? newestDay : lastRunDay },
    demo: config.demo,
  });
}));

// New jobs per course in the chosen window, plus the window before it for "vs previous" (empty when
// the two can't be compared fairly: see collectedEveryDay), and how many of the window's jobs have HR
// details (withHrDetails: the job list's test, so ?hr=some lists exactly those and ?hr=none the rest).
router.get('/summary', requirePermission('view'), wrap(async (req, res) => {
  const J = jobsFor(req);
  const { days, anchor, start, end, from, to } = await periodRange(req.query, 1);
  const prevStart = new Date(start.getTime() - days * DAY_MS);
  const byCourse = (from, to, also = {}) =>
    J.aggregate([
      { $match: { firstSeenAt: { $gte: from, $lt: to }, ...also } },
      { $group: { _id: '$course', count: { $sum: 1 } } },
    ]).then(countBy);
  const [current, previous, comparable, withHrDetails, productionSreCurrent, productionSrePrevious] = await Promise.all([
    byCourse(start, end),
    byCourse(prevStart, start),
    collectedEveryDay(prevStart, end),
    byCourse(start, end, HAS_HR_DETAILS),
    J.countDocuments({ firstSeenAt: { $gte: start, $lt: end }, ...PRODUCTION_SRE_QUERY }),
    J.countDocuments({ firstSeenAt: { $gte: prevStart, $lt: start }, ...PRODUCTION_SRE_QUERY }),
  ]);
  res.json({ days, anchor, from, to, current, previous: comparable ? previous : {}, comparable, withHrDetails,
    productionSre: { current: productionSreCurrent, previous: comparable ? productionSrePrevious : 0 },
  });
}));

// New jobs per platform and course. Each job counts once, under its primary platform.
router.get('/platforms', requirePermission('jobs-dashboard'), wrap(async (req, res) => {
  const J = jobsFor(req);
  const range = await periodRange(req.query, 1);
  const { days } = range;
  const inRange = { firstSeenAt: { $gte: range.start, $lt: range.end } };
  const [rows, multiPlatform] = await Promise.all([
    J.aggregate([
      { $match: inRange },
      { $group: { _id: { platform: '$primaryPlatform', course: '$course' }, count: { $sum: 1 } } },
    ]),
    J.countDocuments({ ...inRange, ...ON_SEVERAL_SITES }),
  ]);
  const platforms = await platformsInUse(inRange, J);
  const result = platforms.map((platform) => {
    const byCourse = Object.fromEntries(COURSES.map((c) => [c.id, 0]));
    for (const r of rows) if (r._id.platform === platform) byCourse[r._id.course] = r.count;
    return { platform, byCourse, total: Object.values(byCourse).reduce((a, b) => a + b, 0) };
  });
  res.json({ days, anchor: range.anchor, from: range.from, to: range.to, multiPlatform, platforms: result.sort((a, b) => b.total - a.total) });
}));

// New jobs per IST day and course, with every day present (zeros included).
router.get('/trends', requirePermission('jobs-dashboard'), wrap(async (req, res) => {
  const J = jobsFor(req);
  const range = await periodRange(req.query, 30);
  const { days } = range;
  const rows = await J.aggregate([
    { $match: { firstSeenAt: { $gte: range.start, $lt: range.end } } },
    {
      $group: {
        _id: { day: { $dateToString: { format: '%Y-%m-%d', date: '$firstSeenAt', timezone: IST } }, course: '$course' },
        count: { $sum: 1 },
      },
    },
  ]);
  // Start on the first day we have data, so days before collection began don't show as zero.
  const first = await J.findOne({}, { firstSeenAt: 1 }).sort({ firstSeenAt: 1 }).lean();
  const firstDay = first ? istDayStart(istDate(first.firstSeenAt)).getTime() : range.end.getTime() - DAY_MS;
  const series = [];
  for (let t = Math.max(range.start.getTime(), firstDay); t < range.end.getTime(); t += DAY_MS) {
    const day = istDate(new Date(t));
    const point = { day };
    for (const c of COURSES) point[c.id] = 0;
    series.push(point);
  }
  const byDay = new Map(series.map((p) => [p.day, p]));
  for (const r of rows) {
    const point = byDay.get(r._id.day);
    if (point) point[r._id.course] = r.count;
  }
  // Days before the daily collection started came from a one-off backfill (may be incomplete).
  const since = await dailySince();
  const backfilledBefore = since && first && first.firstSeenAt < since ? istDate(since) : null;
  res.json({ days, anchor: range.anchor, from: range.from, to: range.to, series, backfilledBefore });
}));

// Top companies, cities, experience levels and skills in the window.
router.get('/insights', requirePermission('jobs-dashboard'), wrap(async (req, res) => {
  const J = jobsFor(req);
  const range = await periodRange(req.query, 7);
  const { days } = range;
  const match = jobFilter(req.query, range);
  const [facets] = await J.aggregate([
    { $match: match },
    {
      $facet: {
        // Each top company and city with its jobs per course too (shown when a bar is hovered).
        companies: [
          { $match: { company: { $nin: [null, ''] } } },
          ...byCourseGroup('$company'),
          { $sort: { count: -1, _id: 1 } },
          { $limit: 10 },
        ],
        cities: [
          { $unwind: '$cities' },
          { $match: { cities: { $nin: HIDDEN_CITIES } } },
          ...byCourseGroup('$cities'),
          { $sort: { count: -1, _id: 1 } },
          { $limit: 10 },
        ],
        experience: byCourseGroup('$experienceBand'),
        skills: [
          { $unwind: '$skills' },
          { $group: { _id: { course: '$course', skill: '$skills' }, count: { $sum: 1 } } },
          // Equal counts in name order, so the list doesn't change between page loads.
          { $sort: { count: -1, '_id.skill': 1 } },
        ],
        total: [{ $count: 'n' }],
      },
    },
  ]);
  const skillsByCourse = Object.fromEntries(COURSES.map((c) => [c.id, []]));
  for (const s of facets.skills) {
    const list = skillsByCourse[s._id.course];
    if (list && list.length < 8) list.push({ name: s._id.skill, count: s.count });
  }
  const courseCounts = (r) => Object.fromEntries(r.byCourse.map(({ k, v }) => [k, v]));
  const toList = (rows) => rows.map((r) => ({ name: r._id, count: r.count, byCourse: courseCounts(r) }));
  res.json({
    days,
    anchor: range.anchor,
    from: range.from,
    to: range.to,
    total: facets.total[0]?.n ?? 0,
    companies: toList(facets.companies),
    cities: toList(facets.cities),
    experience: countBy(facets.experience),
    experienceByCourse: Object.fromEntries(facets.experience.map((r) => [r._id, courseCounts(r)])),
    skills: skillsByCourse,
  });
}));

// Everything about one course's new jobs in the window: totals, where they came from, how old the
// postings were when found, how fresh the data is, and the usual breakdowns.
router.get('/course/:id', requirePermission('all-sections'), wrap(async (req, res) => {
  const J = jobsFor(req);
  const course = COURSES.find((c) => c.id === req.params.id);
  if (!course) return res.status(404).json({ error: 'Unknown course' });
  const range = await periodRange(req.query, 1);
  const { days } = range;
  const match = { course: course.id, firstSeenAt: { $gte: range.start, $lt: range.end } };
  const prevStart = new Date(range.start.getTime() - days * DAY_MS);
  const top = (field, limit = 10) => [
    ...(field === 'cities' || field === 'skills' ? [{ $unwind: `$${field}` }] : [{ $match: { [field]: { $nin: [null, ''] } } }]),
    ...(field === 'cities' ? [{ $match: { cities: { $nin: HIDDEN_CITIES } } }] : []),
    { $group: { _id: `$${field}`, count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
    { $limit: limit },
  ];
  const [[facets], previous, platforms, oldest, storedTotal] = await Promise.all([
    J.aggregate([
      { $match: match },
      {
        $facet: {
          total: [{ $count: 'n' }],
          counted: [{ $group: { _id: '$primaryPlatform', count: { $sum: 1 } } }],
          listed: [{ $unwind: '$platforms' }, { $group: { _id: '$platforms', count: { $sum: 1 } } }],
          multiPlatform: [{ $match: ON_SEVERAL_SITES }, { $count: 'n' }],
          postingAge: [{ $group: { _id: POSTING_AGE, count: { $sum: 1 } } }],
          experience: [{ $group: { _id: '$experienceBand', count: { $sum: 1 } } }],
          salaryShown: [{ $match: SALARY_SHOWN }, { $count: 'n' }],
          foundRange: [{ $group: { _id: null, first: { $min: '$firstSeenAt' }, last: { $max: '$firstSeenAt' } } }],
          companies: top('company'),
          cities: top('cities'),
          skills: top('skills'),
        },
      },
    ]),
    J.countDocuments({ course: course.id, firstSeenAt: { $gte: prevStart, $lt: range.start } }).then(async (count) =>
      (await collectedEveryDay(prevStart, range.end)) ? count : 0,
    ),
    platformsInUse(match, J),
    J.findOne({ course: course.id }, { firstSeenAt: 1 }).sort({ firstSeenAt: 1 }).lean(),
    J.countDocuments({ course: course.id }),
  ]);

  const counted = countBy(facets.counted);
  const listed = countBy(facets.listed);
  const experience = countBy(facets.experience);
  const toList = (rows) => rows.map((r) => ({ name: r._id, count: r.count }));
  const n = (rows) => rows[0]?.n ?? 0;
  res.json({
    course: { id: course.id, name: course.name },
    days,
    anchor: range.anchor,
    from: range.from,
    to: range.to,
    total: n(facets.total),
    previous,
    platforms: platforms
      .map((platform) => ({ platform, counted: counted[platform] ?? 0, listed: listed[platform] ?? 0 }))
      .sort((a, b) => b.counted - a.counted || b.listed - a.listed),
    multiPlatform: n(facets.multiPlatform),
    postingAge: countBy(facets.postingAge),
    experience,
    salaryShown: n(facets.salaryShown),
    companies: toList(facets.companies),
    cities: toList(facets.cities),
    skills: toList(facets.skills),
    freshness: {
      lastRefreshed: range.run?.finishedAt ?? null,
      firstFoundInView: facets.foundRange[0]?.first ?? null,
      lastFoundInView: facets.foundRange[0]?.last ?? null,
      oldestKept: oldest?.firstSeenAt ?? null,
      storedTotal,
      retentionDays: config.retentionDays,
    },
  });
}));

// ---------- Skills that would open up more jobs ----------

// For one course and period: which skill the course doesn't teach (COURSES[].teaches) would let
// students match the most additional postings (counts from skillGaps.js), and where the postings came from.
router.get('/skill-gaps', requirePermission('jobs-dashboard'), wrap(async (req, res) => {
  const J = jobsFor(req);
  const course = COURSES.find((c) => c.id === req.query.course);
  if (!course) return res.status(404).json({ error: 'Unknown course.' });
  const range = await periodRange(req.query, 1);
  const { days } = range;
  const match = { course: course.id, firstSeenAt: { $gte: range.start, $lt: range.end } };
  const [postings, platforms] = await Promise.all([
    J.find(match, { skills: 1, firstSeenAt: 1, title: 1, company: 1, cities: 1, primaryPlatform: 1, links: 1 }).lean(),
    J.distinct('platforms', match),
  ]);
  const seen = postings.map((p) => p.firstSeenAt.getTime());
  const plan = skillPlan(postings, course.teaches);
  res.json({
    course: { id: course.id, name: course.name },
    days,
    anchor: range.anchor,
    from: range.from,
    to: range.to,
    teaches: course.teaches,
    ...skillGaps(postings, course.teaches),
    // Adding skills one after another, and the jobs within reach (for trying other combinations and
    // seeing which jobs a choice would open up).
    plan: {
      ladder: plan.ladder,
      maxAdd: plan.maxAdd,
      jobs: plan.reachable.map(({ posting, missing }) => ({
        id: posting._id,
        title: posting.title,
        company: posting.company ?? '',
        cities: posting.cities ?? [],
        platform: posting.primaryPlatform,
        url: posting.links?.[posting.primaryPlatform] ?? Object.values(posting.links ?? {})[0] ?? '',
        missing,
      })),
    },
    trackedSkillCount: SKILL_NAMES.length,
    source: {
      platforms: platforms.sort(),
      firstSeenFrom: seen.length ? new Date(seen.reduce((a, b) => Math.min(a, b))) : null,
      firstSeenTo: seen.length ? new Date(seen.reduce((a, b) => Math.max(a, b))) : null,
      lastRefreshed: range.run?.finishedAt ?? null,
    },
  });
}));

// ---------- Hiring partners ----------

// Companies that posted at least PARTNER_MIN_OPENINGS openings for the courses in the last
// PARTNER_DAYS days (large IT services firms never reach the database), with their HR contacts and
// how recently they posted. See companies.js.
const PARTNER_DAYS = 90;
const PARTNER_MIN_OPENINGS = 2;

async function partnerList(J = Job) {
  const range = await dayRange(PARTNER_DAYS);
  const jobs = await J.find(
    { firstSeenAt: { $gte: range.start, $lt: range.end }, company: { $nin: [null, ''] } },
    { _id: 0, company: 1, course: 1, cities: 1, firstSeenAt: 1, foundPhones: 1, foundEmails: 1, manual: 1, primaryPlatform: 1 },
  ).lean();
  const first = jobs.length ? new Date(Math.min(...jobs.map((j) => j.firstSeenAt.getTime()))) : null;
  return {
    days: PARTNER_DAYS,
    minOpenings: PARTNER_MIN_OPENINGS,
    from: first ? istDate(first) : null,
    to: range.anchor,
    jobs: jobs.length,
    partners: hiringPartners(jobs, { minOpenings: PARTNER_MIN_OPENINGS }),
    lastRefreshed: range.run?.finishedAt ?? null,
  };
}

router.get('/partners', requirePermission('all-sections'), wrap(async (req, res) => res.json(await partnerList(jobsFor(req)))));

router.get('/partners.csv', requirePermission('all-sections'), wrap(async (req, res) => {
  const list = await partnerList(jobsFor(req));
  const header = ['Company', 'Openings', ...COURSES.map((c) => c.name), 'Cities', 'Last posted (IST)', 'HR phones', 'HR emails'];
  const lines = list.partners.map((p) =>
    [
      p.name,
      p.openings,
      ...COURSES.map((c) => p.courses[c.id] ?? 0),
      p.cities.join('; '),
      istDate(p.lastPosted),
      p.phones.join('; '),
      p.emails.join('; '),
    ]
      .map(csvCell)
      .join(','),
  );
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="hiring-partners-${list.to}.csv"`);
  res.send(`﻿${[header.join(','), ...lines].join('\r\n')}`);
}));

// ---------- One role's openings (the dashboard's "SRE Openings" box) ----------

// The openings of one role (config/roleBoxes.js) found in the period, in the view's set (Filtered; with
// ?view=nonfiltered the Non-filtered jobs, each with its leftOutBy; with ?view=all both), newest first.
// ?role=sre, ?days= or ?from=&to=, ?page=, ?limit= (at most 100). Also how many each set has. Signed in only.
router.get('/role-jobs', requirePermission('all-sections'), wrap(async (req, res) => {
  const role = ROLE_BOXES.find((r) => r.id === req.query.role);
  if (!role) return res.status(400).json({ error: `role must be one of: ${ROLE_BOXES.map((r) => r.id).join(', ')}.` });
  const range = await periodRange(req.query, 1);
  const match = { firstSeenAt: { $gte: range.start, $lt: range.end }, ...roleTitleQuery(role) };
  const pageSize = Math.min(clampDays(req.query.limit, 25, 100), 100);
  const page = clampDays(req.query.page, 1, 100_000);
  const J = jobsFor(req);
  // The same number for the period before (in the view's set), when the two can be compared.
  const prevStart = new Date(range.start.getTime() - range.days * DAY_MS);
  const [items, filtered, nonFiltered, comparable] = await Promise.all([
    J.find(match, SIGNED_IN_JOB_FIELDS).sort(JOB_SORT).skip((page - 1) * pageSize).limit(pageSize).lean(),
    Job.countDocuments(match),
    NonFilteredJob.countDocuments(match),
    collectedEveryDay(prevStart, range.end),
  ]);
  const previous = comparable ? await J.countDocuments({ ...match, firstSeenAt: { $gte: prevStart, $lt: range.start } }) : null;
  const view = viewOf(req);
  const total = { filtered, nonfiltered: nonFiltered, all: filtered + nonFiltered }[view];
  res.json({
    role: { id: role.id, name: role.name },
    view,
    days: range.days,
    from: range.from,
    to: range.to,
    total,
    filtered,
    nonFiltered,
    previous, // the period before, or null when it can't be compared
    comparable,
    page,
    pageSize,
    pages: Math.max(1, Math.ceil(total / pageSize)),
    items: await withSameCompany(items),
  });
}));

// ---------- One company's openings, and the search box ----------

// One company's openings, newest first: every spelling of its name counts (companyKey), as in Hiring
// partners. ?key= the company's key (a hiring partner's `key`, or a search result's). ?days= only the
// jobs first found in the last N days (Hiring partners pass theirs); without it, every stored job.
// ?all=1: kept and left-out jobs together (the search box), else the view's set. Signed in only.
const COMPANY_JOBS_MAX = 300;

router.get('/companies/jobs', requirePermission('jobs-dashboard'), wrap(async (req, res) => {
  const key = String(req.query.key ?? '').trim();
  if (!key || key.length > 200) return res.status(400).json({ error: 'key must be a company key.' });
  const days = req.query.days ? clampDays(req.query.days, PARTNER_DAYS, 90) : null;
  const range = days ? await dayRange(days) : null;
  const window = { company: { $nin: [null, ''] }, ...(range ? { firstSeenAt: { $gte: range.start, $lt: range.end } } : {}) };
  const sets = req.query.all === '1' ? [Job, NonFilteredJob] : [jobsFor(req)];
  const found = await Promise.all(
    sets.map(async (J) => {
      const spellings = (await J.distinct('company', window)).filter((name) => companyKey(name) === key);
      if (!spellings.length) return { items: [], total: 0 };
      const filter = { ...window, company: { $in: spellings } };
      const [items, total] = await Promise.all([J.find(filter, SIGNED_IN_JOB_FIELDS).sort(JOB_SORT).limit(COMPANY_JOBS_MAX).lean(), J.countDocuments(filter)]);
      return { items, total };
    }),
  );
  const items = found
    .flatMap((f) => f.items)
    .sort((a, b) => b.firstSeenAt - a.firstSeenAt || String(a._id).localeCompare(String(b._id)))
    .slice(0, COMPANY_JOBS_MAX);
  const spellings = new Map();
  for (const job of items) spellings.set(job.company, (spellings.get(job.company) ?? 0) + 1);
  const name = [...spellings].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0]?.[0] ?? '';
  res.json({ key, name, days, total: found.reduce((n, f) => n + f.total, 0), items: await withSameCompany(items) });
}));

// The search box on the dashboard: companies, HR names, phone numbers and emails, in kept and left-out
// jobs alike (search.js). ?q= at least 2 letters or 3 digits. Signed in only.
router.get('/search', requirePermission('jobs-dashboard'), wrap(async (req, res) => {
  res.json(await searchEverything(String(req.query.q ?? ''), { fields: SIGNED_IN_JOB_FIELDS }));
}));

// ---------- Job lists ----------

// addedBy: who added the job by hand (src/addedJobs.js): their name and when, never their Clerk user id. Their email
// only in SIGNED_IN_JOB_FIELDS. The jobs list and its CSV omit it.
const JOB_FIELDS = {
  title: 1, company: 1, course: 1, cities: 1, experienceMin: 1, experienceMax: 1,
  experienceText: 1, experienceBand: 1, salaryText: 1, skills: 1, postedAt: 1, firstSeenAt: 1,
  primaryPlatform: 1, platforms: 1, links: 1, foundPhones: 1, foundEmails: 1, manual: 1, starredContact: 1, leftOutBy: 1,
  'addedBy.name': 1, 'addedBy.at': 1,
};
const SIGNED_IN_JOB_FIELDS = { ...JOB_FIELDS, 'addedBy.email': 1 };
const JOB_SORT = { firstSeenAt: -1, postedAt: -1, _id: 1 };

router.get('/jobs', requirePermission('jobs-dashboard'), wrap(async (req, res) => {
  const J = jobsFor(req);
  const range = await periodRange(req.query, 1);
  const { days } = range;
  const filter = jobFilter(req.query, range);
  const pageSize = Math.min(clampDays(req.query.limit, 25, 100), 100);
  const page = clampDays(req.query.page, 1, 100_000);
  // withContact: how many of these jobs have HR details (HAS_HR_DETAILS).
  const hasContact = HAS_HR_DETAILS;
  let [items, total, withContact] = await Promise.all([
    J.find(filter, JOB_FIELDS).sort(JOB_SORT).skip((page - 1) * pageSize).limit(pageSize).lean(),
    J.countDocuments(filter),
    J.countDocuments({ $and: [filter, hasContact] }),
  ]);
  // One job by id (opened from the activity record or a report, which name the set it was in then) that the
  // rules have moved to the other set since (e.g. the 5+ year jobs on 30 Oct 2026): found there.
  if (req.query.id && !items.length && J !== AllJobs) {
    items = await (J === Job ? NonFilteredJob : Job).find(filter, JOB_FIELDS).limit(1).lean();
    total = items.length;
    withContact = items.filter((job) => job.manual || job.foundPhones?.length || job.foundEmails?.length).length;
  }
  res.json({
    days,
    anchor: range.anchor,
    from: range.from,
    to: range.to,
    page,
    pageSize,
    total,
    withContact,
    pages: Math.max(1, Math.ceil(total / pageSize)),
    items: await withSameCompany(items),
  });
}));

// Job rows (jobRow) with what the same company's other jobs say (sameCompany.js): `sameCompany` { earlier, firstAt,
// hr } on the jobs it has something for ("Hiring again", the HR contact "Use this HR" copies).
async function withSameCompany(docs) {
  const info = await sameCompanyOf(docs);
  return docs.map((doc) => {
    const same = info.get(String(doc._id));
    return { ...jobRow(doc), ...(same ? { sameCompany: same } : {}) };
  });
}

// Saves the HR phone, email and remarks typed in for one job (parseFollowUpInput's value) and returns the updated
// row. An empty field clears it; when all three are empty the job has no typed-in details (and shows what its
// postings say, if anything). The collector never writes these, so the next run can't undo them. A kept job or a
// non-filtered one (ids are unique across both). Every change is recorded under `person` (Activity); numbers and
// emails the same company's other jobs already have are marked in it (`known`: copied, not found). copiedFrom: the
// same company's job the HR contact was copied from ("Use this HR"; Found by isn't needed then). newJob: the job was
// just added by hand (POST /added-jobs), { url, newCompany }: recorded with the record, which is then written even
// when no HR contact came with it. edit: { sent, base }, a save from the dashboard (PUT /jobs/:id/follow-up): only
// the person's own changes, made on the job's details as they are now (mergeEdit), not value; refused with 409 and
// CHANGED_MEANWHILE when together they go over a limit (e.g. 20 emails). Returns { job, known } (known: { phone, email }, the added numbers and emails the
// same company's other jobs already have, as recorded: not new contacts) or, when refused, { status, error, detail? }:
// 404 the job is gone; 409 PHONE_EXISTS, a number another company's job already has (`detail` says which); 400
// FOUND_BY_REQUIRED. Once the job is saved it never fails: a failed same-company look-up only leaves that part out.
const JOB_GONE = 'Job not found. It may have been removed.';
// The refusal for a number another company's job already has (findPhoneOwner's answer), saying which job.
const phoneTaken = (owner, phones) => {
  const number = phones.split(', ').find((p) => phoneKey(p) === owner.key);
  const where = `"${owner.job.title}"${owner.job.company ? ` at ${owner.job.company}` : ''}`;
  return { status: 409, error: PHONE_EXISTS, detail: `${number} is already saved on ${where}.` };
};
const CHANGED_MEANWHILE = "Someone else changed this job's HR details after you opened it: reload the page (F5) to see them.";
export async function saveFollowUp(id, value, person, via, { copiedFrom, newJob, edit } = {}) {
  const fields = { foundPhones: 1, foundEmails: 1, manual: 1, title: 1, company: 1, course: 1 };
  let model = Job;
  let current = await Job.findById(id, fields).lean();
  if (!current) {
    model = NonFilteredJob;
    current = await NonFilteredJob.findById(id, fields).lean();
  }
  if (!current) return { status: 404, error: JOB_GONE };
  if (edit) {
    const merged = parseFollowUpInput(mergeEdit(contactView(current), edit.sent, edit.base));
    if (merged.error) return { status: 409, error: `${merged.error} ${CHANGED_MEANWHILE}` };
    value = merged.value;
  }
  const assigned = current.manual?.assignedTo ?? [];
  if (value.assignedTo?.length && JSON.stringify(value.assignedTo) !== JSON.stringify(assigned)) {
    return { status: 400, error: 'Use Review contacts to assign a student to a phone number or email.' };
  }
  value = { ...value, assignedTo: assigned };
  const owner = await findPhoneOwner(value.phoneKeys, current);
  if (owner) return phoneTaken(owner, value.phone);

  const now = new Date();
  // Found by: the one chosen, else the one stored. Adding or changing HR contact details needs one; saving only
  // notes or students doesn't (older contacts may have none).
  const record = manualRecord({ ...value, foundBy: value.foundBy || current.manual?.foundBy || '' }, now);
  const update = record ? { $set: { manual: record } } : { $unset: { manual: 1 } };

  // What the dashboard shows before and after this save; nothing changed (e.g. saved as it was): no record.
  const changes = contactChanges(contactView(current), contactView({ ...current, manual: record ?? undefined }));
  const contactsChanged = changes.some((c) => CONTACT_DETAILS.includes(c.field));
  if (contactsChanged && (record?.hrNames || record?.hrProfiles || record?.phone || record?.email) && !record.foundBy && !copiedFrom) {
    return { status: 400, error: FOUND_BY_REQUIRED };
  }
  const added = Object.fromEntries(CONTACT_FIELDS.map((field) => [field, changes.find((c) => c.field === field)?.added ?? []]));
  const known = await sameCompanyValues(current, added);
  for (const change of changes) if (known[change.field]?.length) change.known = known[change.field];
  // The record is written first, so a change is never saved without one. If the save then fails, the
  // record goes again.
  const entry = changes.length || newJob
    ? await Activity.create({
        at: now,
        actor: person,
        ...(via ? { via } : {}),
        action: newJob ? 'added' : overallAction(changes),
        job: { id: current._id, set: model === Job ? 'filtered' : 'nonfiltered', title: current.title, company: current.company, course: current.course },
        changes,
        ...(copiedFrom ? { copiedFrom } : {}),
        ...(newJob ? { newJob } : {}),
      })
    : null;
  const undoRecord = () => (entry ? Activity.deleteOne({ _id: entry._id }).catch((err) => console.error(`Could not remove activity ${entry._id}: ${err.message}`)) : null);
  let job;
  try {
    job = await model.findOneAndUpdate({
      _id: id, 'manual.assignedTo': current.manual?.assignedTo ?? { $exists: false },
    }, update, { returnDocument: 'after', projection: SIGNED_IN_JOB_FIELDS }).lean();
  } catch (err) {
    await undoRecord();
    throw err;
  }
  if (!job) {
    await undoRecord();
    if (await model.exists({ _id: id })) return { status: 409, error: CHANGED_MEANWHILE };
    return { status: 404, error: JOB_GONE };
  }
  let row;
  try {
    row = (await withSameCompany([job]))[0];
  } catch (err) {
    console.error(`Same-company look-up failed for job ${id}: ${err.message}`);
    row = jobRow(job);
  }
  return { job: row, known };
}

// One preferred contact per opening, kept independently of edits to HR details.
router.put('/jobs/:id/starred-contact', requirePermission('edit-hr-details'), express.json({ limit: '2kb' }), wrap(async (req, res) => {
  if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(404).json({ error: JOB_GONE });
  const { field, value, remove } = req.body ?? {};
  if (!['phone', 'email'].includes(field) || typeof value !== 'string' || !value.trim() || value.length > 200 || (remove !== undefined && typeof remove !== 'boolean')) {
    return res.status(400).json({ error: 'Choose a phone number or email from this opening.' });
  }
  const key = contactKey(field, value);
  for (const model of [Job, NonFilteredJob]) {
    const job = await model.findById(req.params.id).lean();
    if (!job) continue;
    const contact = contactView(job);
    if (!contact[field].split(/[,;\n]+/).some((v) => contactKey(field, v) === key)) {
      return res.status(400).json({ error: 'This contact is no longer on the opening. Reload and try again.' });
    }
    // Removing an old selection cannot clear a different contact starred by another person.
    const filter = remove ? { _id: job._id, 'starredContact.field': field, 'starredContact.key': key } : { _id: job._id };
    await model.updateOne(filter, remove ? { $unset: { starredContact: 1 } } : { $set: { starredContact: { field, key } } });
    const saved = await model.findById(job._id, SIGNED_IN_JOB_FIELDS).lean();
    if (!saved) return res.status(404).json({ error: JOB_GONE });
    return res.json(jobRow(saved));
  }
  return res.status(404).json({ error: JOB_GONE });
}));

// The HR details typed in for one job, from its details window. Only a signed-in person whose role may edit HR
// details (src/auth.js).
// base (sent by the dashboard since 30 Nov 2026): the details as the person's page showed them when they started
// editing. Then only their own changes are made, on the job's details as they are now, so a page opened a while ago
// can't undo what others saved since (saveFollowUp's edit). Without it (the API, an older dashboard) the details
// are replaced with what is sent.
router.put('/jobs/:id/follow-up', requirePermission('edit-hr-details'), express.json({ limit: '32kb' }), wrap(async (req, res) => {
  if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(404).json({ error: JOB_GONE });
  const input = parseFollowUpInput(req.body);
  if (input.error) return res.status(400).json({ error: input.error });
  const { base } = req.body;
  const edit = base && typeof base === 'object' && !Array.isArray(base) ? { sent: req.body, base } : undefined;
  const saved = await saveFollowUp(req.params.id, input.value, req.person, req.via, { edit });
  if (saved.error) return res.status(saved.status).json({ error: saved.error, ...(saved.detail ? { detail: saved.detail } : {}) });
  res.json(saved.job);
}));

// "Use this HR": copies the HR contact (names, profile links, numbers, emails, Found by) the team saved on another
// job of the same company ({ from: its id }) to this one, added to what this one has; its notes and students stay.
// Recorded like any change, with copiedFrom, and its numbers and emails as known ones: not new contacts in the
// Performance report. Answers the updated row. Needs edit-hr-details.
const SAME_COMPANY_ONLY = 'Only the HR contact of a job at the same company can be copied.';
router.post('/jobs/:id/copy-hr', requirePermission('edit-hr-details'), express.json({ limit: '2kb' }), wrap(async (req, res) => {
  const from = String(req.body?.from ?? '');
  if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(404).json({ error: JOB_GONE });
  if (!/^[a-f\d]{24}$/i.test(from) || from === req.params.id) return res.status(400).json({ error: 'from must be the id of another job.' });
  const fields = { title: 1, company: 1, manual: 1, foundPhones: 1, foundEmails: 1 };
  const find = async (id) => {
    const kept = await Job.findById(id, fields).lean();
    if (kept) return { ...kept, set: 'filtered' };
    const left = await NonFilteredJob.findById(id, fields).lean();
    return left && { ...left, set: 'nonfiltered' };
  };
  const [job, source] = await Promise.all([find(req.params.id), find(from)]);
  if (!job) return res.status(404).json({ error: JOB_GONE });
  if (!source) return res.status(404).json({ error: 'The job to copy from is no longer stored.' });
  const key = companyKey(job.company);
  if (!key || companyKey(source.company) !== key) return res.status(400).json({ error: SAME_COMPANY_ONLY });
  if (!hasTypedHr(source.manual)) return res.status(400).json({ error: 'That job has no HR contact to copy.' });

  const mine = contactView(job);
  const theirs = source.manual;
  const input = parseFollowUpInput({
    hrName: [...mine.hrNames, ...(theirs.hrNames ?? [])],
    hrProfile: [...mine.hrProfiles, ...(theirs.hrProfiles ?? [])],
    phone: [mine.phone, theirs.phone ?? ''],
    email: [mine.email, theirs.email ?? ''],
    remarks: mine.remarks,
    assignedTo: mine.assignedTo,
    foundBy: mine.foundBy || theirs.foundBy || '',
  });
  if (input.error) return res.status(400).json({ error: input.error });
  const copiedFrom = { id: source._id, set: source.set, title: source.title, company: source.company };
  const saved = await saveFollowUp(req.params.id, input.value, req.person, req.via, { copiedFrom });
  if (saved.error) return res.status(saved.status).json({ error: saved.error, ...(saved.detail ? { detail: saved.detail } : {}) });
  res.json(saved.job);
}));

// The activity record: who changed which job's HR details, when, and what changed. Newest first.
// Filters: ?job=<id> · ?email= one person · ?action=added|edited|removed, or new-job (the jobs added by hand:
// records with newJob) · ?q= words in the job title or
// company. ?limit= (at most 200). ?before= the `next` of the page before (its last record's time and id).
// The first page also says how many records match (total) and who has made changes (people).
// Only for signed-in people with an allowed role.
const ACTIONS = ['added', 'edited', 'removed'];
router.get('/activity', requirePermission('all-sections'), wrap(async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 200);
  const filter = {};
  if (req.query.job) {
    if (!/^[a-f\d]{24}$/i.test(String(req.query.job))) return res.status(400).json({ error: 'job must be a job id.' });
    filter['job.id'] = String(req.query.job);
  }
  if (req.query.email) filter['actor.email'] = new RegExp(`^${escapeRegex(String(req.query.email).trim())}$`, 'i');
  if (ACTIONS.includes(req.query.action)) filter.action = req.query.action;
  if (req.query.action === 'new-job') filter.newJob = { $exists: true };
  const search = String(req.query.q ?? '').trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    filter.$or = [{ 'job.title': rx }, { 'job.company': rx }];
  }

  // The page after a record: older ones, or as old with a smaller id (two changes in the same millisecond).
  let page = filter;
  if (req.query.before) {
    const [time, id] = String(req.query.before).split('_');
    const at = new Date(time);
    if (Number.isNaN(at.getTime()) || (id && !/^[a-f\d]{24}$/i.test(id))) return res.status(400).json({ error: 'before must be the next value of a page.' });
    const older = id ? { $or: [{ at: { $lt: at } }, { at, _id: { $lt: new mongoose.Types.ObjectId(id) } }] } : { at: { $lt: at } };
    page = { $and: [filter, older] };
  }

  const first = !req.query.before;
  const [items, total, people] = await Promise.all([
    Activity.find(page).sort({ at: -1, _id: -1 }).limit(limit + 1).lean(),
    first ? Activity.countDocuments(filter) : null,
    first
      ? Activity.aggregate([
          { $sort: { at: -1 } },
          { $group: { _id: '$actor.email', name: { $first: '$actor.name' }, count: { $sum: 1 } } },
          { $sort: { count: -1, _id: 1 } },
        ])
      : null,
  ]);
  const shown = items.slice(0, limit);
  const last = shown.at(-1);
  res.json({
    items: shown,
    next: items.length > limit ? `${last.at.toISOString()}_${last._id}` : null,
    ...(first ? { total, people: people.map((p) => ({ email: p._id, name: p.name ?? '', count: p.count })) } : {}),
  });
}));

// ---------- Performance report ----------

// Who added how many HR contact details (phone numbers and emails) in a period, from the activity
// record: one row per number or email a person added, with when, on which job and where it was found
// (Found by). A number only
// written differently, or one the job's posting already had, isn't one (see activity.js); nor is one
// copied from the same company's other job (copied: sent only with ?copies=1, for Assign numbers, where
// it can be given out for the new opening). The
// dashboard groups the rows person → course → company → job. Signed-in people with an allowed role.
const CONTACT_FIELDS = ['phone', 'email'];
// One follow-up as the dashboard gets it (student '': a remark made before anyone was given the number); status
// and note are the latest of its remarks (history, oldest first).
const outcomeView = (o) => ({
  student: o.student ?? '',
  status: o.status ?? '',
  note: o.note ?? '',
  history: remarkHistory(o).map(({ status, note, at, by }) => ({ status, note: note ?? '', at: at ?? null, by: by ?? null })),
  updatedAt: o.updatedAt ?? null,
  updatedBy: o.updatedBy ?? null,
});
// The one follow-up a dashboard built before a number could go to several students reads (`outcome`): the first
// student's, else the number's own remark. Kept until every dashboard reads `outcomes`.
const firstOutcome = (outcomes) => outcomes.find((o) => o.student) ?? outcomes[0] ?? null;
const MAX_PERFORMANCE_ROWS = 20_000;

// The numbers and emails added to jobs in a range (from the activity record), newest first, as GET /performance
// sends them: at most MAX_PERFORMANCE_ROWS (truncated: there were more); keep: only the rows it passes (looked at
// before their follow-ups are read). Each with its job's cities (none for a job removed since), for Assign numbers'
// rows of one number at a company's openings.
async function contactRows(range, keep = () => true) {
  const rows = await Activity.aggregate([
      { $match: { at: { $gte: range.start, $lt: range.end } } },
      { $sort: { at: -1, _id: -1 } },
      { $unwind: '$changes' },
      { $match: { 'changes.field': { $in: CONTACT_FIELDS } } },
      { $unwind: '$changes.added' },
      { $limit: MAX_PERFORMANCE_ROWS + 1 },
      {
        $project: {
          _id: 0,
          record: '$_id',
          at: 1,
          actor: { email: { $toLower: '$actor.email' }, name: '$actor.name', role: '$actor.role' },
          job: 1,
          field: '$changes.field',
          value: '$changes.added',
          // the same company's other job had it already: copied, not found (saveFollowUp)
          copied: { $in: ['$changes.added', { $ifNull: ['$changes.known', []] }] },
        },
      },
    ]);
  const shown = rows.slice(0, MAX_PERFORMANCE_ROWS).filter(keep);
  const jobIds = [...new Map(shown.map((r) => [String(r.job.id), r.job.id])).values()];
  const [outcomeDocs, sourceRecords, jobDocs] = await Promise.all([
    ContactOutcome.find({ job: { $in: jobIds.map(String) } }).sort({ _id: 1 }).lean(),
    Activity.find({ 'job.id': { $in: jobIds }, at: { $lt: range.end }, 'changes.field': 'foundBy' }, { at: 1, 'job.id': 1, changes: 1 }).sort({ at: 1, _id: 1 }).lean(),
    Promise.all([Job, NonFilteredJob].map((model) => model.find({ _id: { $in: jobIds } }, { cities: 1, manual: 1, foundEmails: 1, starredContact: 1 }).lean())),
  ]);
  const starsOf = new Map(jobDocs.flat().map((job) => [String(job._id), job.starredContact]));
  const assignedEmails = new Set(outcomeDocs.filter((o) => o.field === 'email' && o.student).map((o) => `${o.job}|${o.key}`));
  const emailAssignmentsOf = new Map(jobDocs.flat().map((job) => {
    const keys = [...new Set(contactView(job).email.split(/[,;\n]+/).map((v) => contactKey('email', v)).filter(Boolean))];
    return [String(job._id), keys.map((key) => ({ key, assigned: assignedEmails.has(`${job._id}|${key}`) }))];
  }));
  const citiesOf = new Map(jobDocs.flat().map((job) => [String(job._id), shownCities(job.cities)]));
  // Each number/email's follow-ups (the students it was given to, how each call went; the first given first):
  // the same for every row of it.
  const outcomesOf = new Map();
  for (const o of outcomeDocs) {
    const id = `${o.job}|${o.field}|${o.key}`;
    outcomesOf.set(id, [...(outcomesOf.get(id) ?? []), outcomeView(o)]);
  }
  // Where each number/email was found ("Found by", one per job): the job's source as it stood when it was
  // added, from the record that added it or the latest one before that set it ('' = none: added before
  // Found by was asked for, 28 Oct 2026).
  const sourcesOf = new Map();
  for (const record of sourceRecords) {
    const change = record.changes.find((c) => c.field === 'foundBy');
    const list = sourcesOf.get(String(record.job.id)) ?? [];
    list.push({ at: record.at, source: change?.after?.[0] ?? '' });
    sourcesOf.set(String(record.job.id), list);
  }
  const foundByOf = (row) => (sourcesOf.get(String(row.job.id)) ?? []).filter((s) => s.at <= row.at).at(-1)?.source ?? '';
  return {
    rows: shown.map((row) => {
      const key = contactKey(row.field, row.value);
      const outcomes = outcomesOf.get(`${row.job.id}|${row.field}|${key}`) ?? [];
      return {
        ...row,
        key,
        companyKey: companyKey(row.job.company),
        cities: citiesOf.get(String(row.job.id)) ?? [],
        outcomes,
        outcome: firstOutcome(outcomes),
        foundBy: foundByOf(row),
        starredContact: starsOf.get(String(row.job.id)) ?? null,
        ...(row.field === 'email' ? { emailAssignments: emailAssignmentsOf.get(String(row.job.id)) ?? [] } : {}),
      };
    }),
    truncated: rows.length > MAX_PERFORMANCE_ROWS,
  };
}

// The CVs shared in a range, for the Performance report's points (src/points.js: 5 each, to whoever found the
// number or email): from the activity record, the first time a student's call on a number got the remark
// "CV shared" (the same call again, or a later remark on it, doesn't count it twice), when that was in the range.
// Each with who recorded it, whose call it was, and who found the contact: the person who added it to the job
// (finder: whose points they are; null when it came from the job post, from the same company's earlier job, or
// from before the record began: nobody's) and when, and its company's key (as the rows have it). Newest first.
async function cvSharedEvents(range) {
  const label = REMARKS['cv-shared'];
  const jobIds = await Activity.distinct('job.id', { at: { $gte: range.start, $lt: range.end }, changes: { $elemMatch: { field: 'contactRemark', after: label } } });
  if (!jobIds.length) return [];
  // Those jobs' whole record up to the range's end, oldest first: who added each number, then each call's remarks.
  const history = await Activity.find(
    { 'job.id': { $in: jobIds }, at: { $lt: range.end }, 'changes.field': { $in: ['contactRemark', 'foundBy', ...CONTACT_FIELDS] } },
    { at: 1, actor: 1, job: 1, changes: 1 },
  )
    .sort({ at: 1, _id: 1 })
    .lean();
  const contactOf = (jobId, field, value) => `${jobId}|${field}|${contactKey(field, value)}`;
  const person = (actor) => ({ email: String(actor?.email ?? '').toLowerCase(), name: actor?.name ?? '' });
  const found = new Map(); // contact -> { at, finder }
  const sources = new Map();
  const counted = new Set(); // the calls (contact + student) with a CV shared already
  const events = [];
  for (const entry of history) {
    const source = entry.changes.find((c) => c.field === 'foundBy');
    if (source) sources.set(String(entry.job.id), source.after?.[0] ?? '');
    for (const change of entry.changes) {
      if (CONTACT_FIELDS.includes(change.field)) {
        for (const value of change.added ?? []) {
          const id = contactOf(entry.job.id, change.field, value);
          if (found.has(id)) continue;
          // The same company's other job had it already (known): copied, not found by them.
          const copied = change.known?.includes(value);
          found.set(id, { at: entry.at, foundBy: sources.get(String(entry.job.id)) ?? '', finder: copied ? null : { ...person(entry.actor), role: entry.actor?.role ?? null } });
        }
      } else if (change.field === 'contactRemark' && change.contact && remarkOf(change.after?.[0])?.status === 'cv-shared') {
        const { field, value } = change.contact;
        const student = change.contact.student ?? '';
        const id = contactOf(entry.job.id, field, value);
        const call = `${id}|${student.toLowerCase()}`;
        if (counted.has(call)) continue;
        counted.add(call);
        if (entry.at < range.start) continue;
        const { id: jobId, set, title, company, course } = entry.job;
        events.push({
          at: entry.at,
          by: person(entry.actor),
          student,
          job: { id: jobId, set, title, company, course },
          companyKey: companyKey(company),
          field,
          value,
          key: contactKey(field, value),
          finder: found.get(id)?.finder ?? null,
          addedAt: found.get(id)?.at ?? null,
          foundBy: found.get(id)?.foundBy ?? '',
        });
      }
    }
  }
  return events.sort((a, b) => b.at - a.at);
}

router.get('/performance', requirePermission('performance'), wrap(async (req, res) => {
  const range = activityRange(req.query);
  const keep = req.query.copies === '1' ? undefined : (row) => !row.copied;
  const [{ rows, truncated }, first, cvShared, openingCounts] = await Promise.all([
    contactRows(range, keep), Activity.findOne({}, { at: 1 }).sort({ at: 1 }).lean(), cvSharedEvents(range),
    jobsFor(req).aggregate([
      { $match: { firstSeenAt: { $gte: range.start, $lt: range.end } } },
      { $group: { _id: '$course', count: { $sum: 1 } } },
    ]),
  ]);
  res.json({
    openingsByCourse: Object.fromEntries(COURSES.map((c) => [c.id, openingCounts.find((r) => r._id === c.id)?.count ?? 0])),
    days: range.days,
    from: range.from,
    to: range.to,
    since: first?.at ?? null, // when the activity record began: nothing before it can be counted
    rows,
    truncated,
    cvShared, // the CVs shared in the period, for the points (cvSharedEvents)
    points: POINTS, // what each activity scores
    students: await knownStudents(req), // names to suggest when assigning
  });
}));

// ---------- Review board ----------

// The HR numbers and emails given to students in a period, and the feedback on each student's call (from the
// activity record; days end today, as in the Performance report). A number can go to several students, so a
// row is one number with one student: given to them in the period, or with feedback on their call recorded in
// it. Plus one row (student '') for each number the team added in the period that no student has now (still
// to give out); it also holds a remark recorded on the number before anyone was given it. Each row has: its
// job; when the team added the number (if in the period); who found it (the person who added it to the job;
// "copy": copied from the same company's other job; else the job post, else "earlier": before the record began); the latest time it was given to the student up
// to the period's end (by whom, whether in the period; none if taken back since); the feedback recorded in the
// period (the latest: its remark, by whom, when, and the hours since the number was given to the student);
// the student's follow-up now; and how many students have the number now. The dashboard counts, groups and
// filters these. A remark recorded before a number could go to several students names no student: it was the
// call of whoever had the number then. Signed-in people only.
// One number is one row per student even when it is at several openings: the same number at the same company's
// openings for a course, added to them on the same IST day (a role posted city by city, the number copied to each)
// is one number, given out once (a number at a company hiring again later is a number of its own). Its row has the
// openings (`openings`, each with its cities; `job` is the first: where the number was found if it is one of
// them, else the oldest), its finder (whoever found it at any of them), the latest time it was given, the
// feedback (a CV shared at any of them, else the latest), the students with it at any of them, and `contact`: the
// number's id, shared by its rows.
const MAX_REVIEW_ROWS = 5_000;
const istDayOf = (at) => (at ? istDate(new Date(at)) : ''); // '': not known
const FOUND_RANK = { team: 0, post: 1, copy: 2, earlier: 3 }; // which opening's "found" a number's row shows
const latestIn = (row) => Math.max(+(row.added?.at ?? 0), row.given?.inPeriod ? +row.given.at : 0, +(row.feedback?.at ?? 0));

// Eligibility for "Not given out yet" is company-wide and all-time, independent of
// the report period. Retaken contacts still count as previously distributed.
async function assignedReviewCompanies() {
  const [history, assignedIds] = await Promise.all([
    Activity.aggregate([
      { $match: { changes: { $elemMatch: {
        field: { $in: ['contactStudent', 'assignedTo'] }, 'added.0': { $exists: true },
      } } } },
      { $group: { _id: { id: '$job.id', company: '$job.company' } } },
    ]),
    ContactOutcome.distinct('job', { student: { $type: 'string', $ne: '' }, field: { $in: ['phone', 'email'] } }),
  ]);
  // Include legacy/current assignments that predate the activity record.
  const posts = await Promise.all([Job, NonFilteredJob].map((model) => model.find({
    $or: [{ _id: { $in: assignedIds } }, { 'manual.assignedTo.0': { $exists: true } }],
  }, { company: 1 }).lean()));
  return new Set([...history.map((entry) => companyGroupOf(entry._id)), ...posts.flat().map(companyGroupOf)]);
}

async function reviewData(range) {
  const fields = ['contactStudent', 'contactRemark', ...CONTACT_FIELDS];
  const person = (actor) => ({ email: String(actor?.email ?? '').toLowerCase(), name: actor?.name ?? '' });
  const contactOf = (jobId, field, value) => `${jobId}|${field}|${contactKey(field, value)}`;
  const inPeriod = (at) => at >= range.start;

  // The jobs anything happened on in the period, then their whole record up to its end, oldest first.
  const [jobIds, first] = await Promise.all([
    Activity.distinct('job.id', { at: { $gte: range.start, $lt: range.end }, 'changes.field': { $in: fields } }),
    Activity.findOne({}, { at: 1 }).sort({ at: 1 }).lean(),
  ]);
  const [history, outcomes, posts, assignedCompanies] = await Promise.all([
    Activity.find({ 'job.id': { $in: jobIds }, at: { $lt: range.end }, 'changes.field': { $in: fields } }, { at: 1, actor: 1, job: 1, changes: 1 })
      .sort({ at: 1, _id: 1 })
      .lean(),
    ContactOutcome.find({ job: { $in: jobIds } }).lean(),
    Promise.all([Job, NonFilteredJob].map((model) => model.find({ _id: { $in: jobIds } }, { foundPhones: 1, foundEmails: 1, cities: 1, manual: 1, primaryPlatform: 1, starredContact: 1 }).lean())),
    assignedReviewCompanies(),
  ]);

  const reviewStars = new Map(posts.flat().map((job) => [String(job._id), job.starredContact]));
  const reviewSources = new Map(posts.flat().flatMap((job) => {
    const contact = contactView(job);
    return ['phone', 'email'].map((field) => [`${job._id}|${field}`, contact[`${field}Source`] === 'posting' ? job.primaryPlatform ?? '' : contact.foundBy]);
  }));

  // Each number's story at each job as it happened: who added it (and when first), the students it is with, and
  // each student's call (when they were last given it, and the feedback recorded in the period).
  const contacts = new Map();
  const contactFor = (entry, field, value) => {
    const id = contactOf(entry.job.id, field, value);
    if (!contacts.has(id)) {
      contacts.set(id, { id, job: entry.job, field, value, finder: null, copied: false, firstAdded: null, added: null, students: new Map(), calls: new Map() });
    }
    return contacts.get(id);
  };
  const callOf = (contact, student) => {
    const k = student.toLowerCase();
    if (!contact.calls.has(k)) contact.calls.set(k, { student, given: null, feedback: null });
    return contact.calls.get(k);
  };
  for (const entry of history) {
    const by = person(entry.actor);
    for (const change of entry.changes) {
      if (CONTACT_FIELDS.includes(change.field)) {
        // Added to the job by the team (a number only written differently isn't one: activity.js), or copied
        // from the same company's other job (known).
        for (const value of change.added ?? []) {
          const contact = contactFor(entry, change.field, value);
          contact.firstAdded ??= entry.at;
          if (!contact.finder && !contact.copied) {
            if (change.known?.includes(value)) contact.copied = true;
            else contact.finder = by;
          }
          if (inPeriod(entry.at)) contact.added ??= { at: entry.at, by };
        }
      } else if (change.contact && change.field === 'contactStudent') {
        const contact = contactFor(entry, change.contact.field, change.contact.value);
        for (const name of change.removed ?? []) {
          contact.students.delete(name.toLowerCase());
          callOf(contact, name).given = null; // taken back: not given out
        }
        for (const name of change.added ?? []) {
          contact.students.set(name.toLowerCase(), name);
          callOf(contact, name).given = { at: entry.at, by, student: name };
        }
      } else if (change.contact && change.field === 'contactRemark' && inPeriod(entry.at)) {
        const contact = contactFor(entry, change.contact.field, change.contact.value);
        const student = change.contact.student ?? (contact.students.size === 1 ? [...contact.students.values()][0] : '');
        const call = callOf(contact, student);
        const label = change.after?.[0] ?? '';
        call.feedback = label ? { at: entry.at, by, label, ...remarkOf(label), givenAt: call.given?.at ?? null } : null;
      }
    }
  }

  const inPost = new Set(
    posts.flat().flatMap((job) => [...(job.foundPhones ?? []).map((v) => contactOf(job._id, 'phone', v)), ...(job.foundEmails ?? []).map((v) => contactOf(job._id, 'email', v))]),
  );
  const outcomeOf = new Map(outcomes.map((o) => [`${o.job}|${o.field}|${o.key}|${(o.student ?? '').toLowerCase()}`, o]));
  const studentsOf = new Map(); // job|field|key -> the students with it now (lower case)
  for (const o of outcomes) {
    if (!o.student) continue;
    const id = `${o.job}|${o.field}|${o.key}`;
    if (!studentsOf.has(id)) studentsOf.set(id, new Set());
    studentsOf.get(id).add(o.student.toLowerCase());
  }
  const citiesOf = new Map(posts.flat().map((job) => [String(job._id), shownCities(job.cities)]));
  const foundOf = (contact) =>
    contact.finder ? { source: 'team', by: contact.finder } : { source: contact.copied ? 'copy' : inPost.has(contact.id) ? 'post' : 'earlier', by: null };

  // The numbers, each at one or more openings (see above): where it was found, and the students with it.
  const numbers = new Map();
  for (const contact of contacts.values()) {
    contact.number = [
      companyGroupOf(contact.job),
      contact.job.course ?? '',
      contact.field,
      contactKey(contact.field, contact.value),
      istDayOf(contact.firstAdded),
    ].join('|');
    const found = foundOf(contact);
    const number = numbers.get(contact.number) ?? { found, lead: contact, students: new Set() };
    if (FOUND_RANK[found.source] < FOUND_RANK[number.found.source]) Object.assign(number, { found, lead: contact });
    for (const name of studentsOf.get(contact.id) ?? []) number.students.add(name);
    numbers.set(contact.number, number);
  }

  // Each student's call at each opening, then one row per number and student.
  const calls = [];
  for (const contact of contacts.values()) {
    const { id, set, title, company, course } = contact.job;
    const call = (c) => {
      const o = outcomeOf.get(`${contact.id}|${c.student.toLowerCase()}`);
      return {
        contact,
        job: { id, set, title, company, course },
        student: c.student,
        added: contact.added,
        given: c.given && { ...c.given, inPeriod: inPeriod(c.given.at) },
        feedback: c.feedback && {
          at: c.feedback.at,
          by: c.feedback.by,
          label: c.feedback.label,
          status: c.feedback.status,
          note: c.feedback.note,
          hours: c.feedback.givenAt ? (c.feedback.at - c.feedback.givenAt) / 3_600_000 : null,
        },
        now: o ? { student: o.student ?? '', status: o.status ?? '', note: o.note ?? '', history: outcomeView(o).history } : null,
      };
    };
    const inView = [...contact.calls.values()].filter((c) => (c.given && inPeriod(c.given.at)) || c.feedback);
    calls.push(...inView.map(call));
    // Added in the period and no student has the number now (at any of its openings): still to give out.
    if (contact.added && !numbers.get(contact.number).students.size && !inView.some((c) => !c.student)) calls.push(call({ student: '', given: null, feedback: null }));
  }
  const byRow = new Map();
  for (const c of calls) {
    const id = `${c.contact.number}|${c.student.toLowerCase()}`;
    if (!byRow.has(id)) byRow.set(id, []);
    byRow.get(id).push(c);
  }
  const latestOf = (list, time) => list.reduce((best, c) => (!best || time(c) > time(best) ? c : best), null);
  const placeOf = (c) => citiesOf.get(String(c.job.id))?.[0] ?? c.job.title ?? '';
  const rows = [...byRow].map(([id, list]) => {
    const number = numbers.get(list[0].contact.number);
    const rank = (c) => FOUND_RANK[foundOf(c.contact).source];
    const lead = list.find((c) => c.contact === number.lead) ?? list.reduce((best, c) => (rank(c) < rank(best) ? c : best));
    const fed = list.filter((c) => c.feedback);
    const feedback = latestOf(fed.filter((c) => c.feedback.status === 'cv-shared'), (c) => +c.feedback.at) ?? latestOf(fed, (c) => +c.feedback.at);
    const given = latestOf(list.filter((c) => c.given), (c) => +c.given.at);
    const remarked = latestOf(list.filter((c) => c.now?.status), (c) => +new Date(c.now.history.at(-1)?.at ?? 0));
    // The follow-up now: the one the feedback shown is from, else the latest remarked, given, … (null: the student
    // has the number at none of the openings any more).
    const now = [feedback, remarked, given, lead, ...list].find((c) => c?.now)?.now ?? null;
    const added = list.map((c) => c.added).filter(Boolean).reduce((first, a) => (!first || a.at < first.at ? a : first), null);
    const others = list.filter((c) => c !== lead).sort((a, b) => placeOf(a).localeCompare(placeOf(b)));
    return {
      id,
      contact: lead.contact.number,
      student: lead.student,
      withStudents: number.students.size,
      job: lead.job,
      companyKey: companyGroupOf(lead.job),
      companyHasAssignments: assignedCompanies.has(companyGroupOf(lead.job)),
      openings: [lead, ...others].map((c) => ({ ...c.job, cities: citiesOf.get(String(c.job.id)) ?? [] })),
      field: lead.contact.field,
      value: lead.contact.value,
      key: contactKey(lead.contact.field, lead.contact.value),
      found: number.found,
      starredContact: reviewStars.get(String(lead.job.id)) ?? null,
      foundBy: reviewSources.get(`${lead.job.id}|${lead.contact.field}`) ?? '',
      added,
      given: given?.given ?? null,
      feedback: feedback?.feedback ?? null,
      now,
    };
  });
  // The latest first: when it was added, given out or called in the period.
  rows.sort((a, b) => latestIn(b) - latestIn(a));
  return {
    days: range.days,
    from: range.from,
    to: range.to,
    since: first?.at ?? null, // when the activity record began: nothing before it can be counted
    rows: rows.slice(0, MAX_REVIEW_ROWS),
    truncated: rows.length > MAX_REVIEW_ROWS,
  };
}

router.get('/review', requirePermission('all-sections'), wrap(async (req, res) => {
  res.json(await reviewData(activityRange(req.query)));
}));

// Only yesterday's outstanding retries are visible outside the Review section.
router.get('/opening-retries', requirePermission('jobs-dashboard'), wrap(async (req, res) => {
  const data = await reviewData(activityRange({ days: '2' }));
  const today = new Set(data.rows.filter((r) => istDayOf(r.feedback?.at) > data.from).map((r) => r.contact));
  data.rows = data.rows.filter((r) => istDayOf(r.feedback?.at) === data.from &&
    ['dnp', 'busy', 'switched-off'].includes(r.feedback.status) &&
    r.now?.status === r.feedback.status && !today.has(r.contact));
  res.json(data);
}));

// ---------- Interviews ----------

// The students' interviews the staff list in their Google Sheet (src/interviews.js), in a period whose days end
// today (as in the Performance report; ?days= or ?from=&to=): the latest day first, each day by time ("ANYTIME"
// last). The sheet is read at most every 10 minutes; readAt says when. A reading that failed after a good one
// keeps the good one's interviews and says why (error); with none to show, 503. Signed-in people only.
// With the LMS database connected (LMS_MONGO_URI), the interviews come from its all_interviews instead (the LMS's
// "Today's Interviews", src/lmsInterviews.js): always current (readAt: now), source 'lms'.
router.get('/interviews', requirePermission('all-sections'), wrap(async (req, res) => {
  const range = activityRange(req.query);
  const period = { days: range.days, from: range.from, to: range.to };
  const byDayAndTime = (a, b) => b.date.localeCompare(a.date) || (a.minutes ?? 1e9) - (b.minutes ?? 1e9) || a.id.localeCompare(b.id, 'en', { numeric: true });
  if (req.app.locals.lms) {
    let docs;
    try {
      const col = await req.app.locals.lms.collection();
      docs = await col.find({ date: { $gte: range.from, $lte: range.to }, ...IN_USE }).toArray();
    } catch (err) {
      console.error(`LMS database: ${err.message}`);
      return res.status(503).json({ error: 'Could not read the interviews from the LMS database. Try again in a minute.' });
    }
    // Each day by time; the same time (or none) in the sheet's order (dayOrder: by course, then as entered).
    const items = docs.sort(dayOrder).map(dashboardItem).sort((x, y) => y.date.localeCompare(x.date) || (x.minutes ?? 1e9) - (y.minutes ?? 1e9));
    return res.json({ ...period, configured: true, source: 'lms', items, readAt: new Date().toISOString(), error: null });
  }
  const source = req.app.locals.interviews;
  // Not set up: which settings this server is missing (names only) and when it started, so whoever set them can
  // tell a typo from a server not restarted since.
  if (!source) {
    return res.json({ ...period, configured: false, missing: missingSettings(config.interviews), startedAt: STARTED_AT, items: [], readAt: null, error: null });
  }
  const sheet = await source.read();
  if (sheet.error && !sheet.readAt) return res.status(503).json({ error: `Could not read the interview sheet. ${sheet.error}` });
  const items = sheet.items.filter((item) => item.date >= range.from && item.date <= range.to).sort(byDayAndTime);
  res.json({ ...period, configured: true, source: 'sheet', items, readAt: sheet.readAt, error: sheet.error });
}));

// ---------- Incoming calls ----------

// HR calls to our students, logged by the team (src/incomingCalls.js), in a period whose days end today (as in the
// Performance report; ?days= or ?from=&to=), newest first, each with whether its company is in our HR database now;
// since: when the first call was logged. Plus the student names used so far, to suggest. Signed-in people only.
const MAX_CALLS = 2_000;
const HOT_ROW_DAYS = 30; // Assign numbers' marked numbers: a calling company's numbers added this recently
const ADMINS = ['ADMIN', 'SUPER_ADMIN'];

router.get('/incoming-calls', requirePermission('all-sections'), wrap(async (req, res) => {
  const range = activityRange(req.query);
  const [calls, inPortal, first, students] = await Promise.all([
    IncomingCall.find({ at: { $gte: range.start, $lt: range.end } }).sort({ at: -1, _id: -1 }).limit(MAX_CALLS + 1).lean(),
    portalKeys(),
    IncomingCall.findOne({}, { at: 1 }).sort({ at: 1 }).lean(),
    knownStudents(),
  ]);
  res.json({
    days: range.days,
    from: range.from,
    to: range.to,
    since: first?.at ?? null,
    items: calls.slice(0, MAX_CALLS).map((call) => callView(call, inPortal)),
    truncated: calls.length > MAX_CALLS,
    students,
  });
}));

// The companies in our HR database that called a student in the last HOT_DAYS (the latest call first), and the
// numbers and emails added to their jobs in the last HOT_ROW_DAYS (rows as GET /performance sends them): Assign
// numbers lists the ones not given out yet first, marked. Signed-in people only.
router.get('/incoming-calls/hot', requirePermission('all-sections'), wrap(async (req, res) => {
  const calls = await IncomingCall.find({ at: { $gte: new Date(Date.now() - HOT_DAYS * DAY_MS) } }).sort({ at: -1, _id: -1 }).limit(MAX_CALLS).lean();
  const companies = hotCompanies(calls, await portalKeys());
  if (!companies.length) return res.json({ days: HOT_DAYS, companies, rows: [] });
  const keys = new Set(companies.map((c) => c.key));
  const { rows } = await contactRows(activityRange({ days: HOT_ROW_DAYS }), (row) => keys.has(companyKey(row.job.company)));
  res.json({ days: HOT_DAYS, companies, rows });
}));

// Logs a call (parseCallInput). With one of the company's openings chosen (jobId) and addToJob (the default), the HR
// number, name and email are added to the opening's HR details (Found by "Incoming call"), recorded under the
// person like any change, so the number can be given to other students on Assign numbers. A number already saved
// on a job isn't added again: the call says which job has it. Answers 201 with the call. Needs record-outcomes.
router.post('/incoming-calls', requirePermission('all-sections'), express.json({ limit: '8kb' }), wrap(async (req, res) => {
  const input = parseCallInput(req.body);
  if (input.error) return res.status(400).json({ error: input.error });
  const call = input.value;

  const fields = { title: 1, company: 1, course: 1, manual: 1, foundPhones: 1, foundEmails: 1 };
  const setOf = async (id) => ((await Job.exists({ _id: id })) ? 'filtered' : 'nonfiltered');
  let job = null;
  if (call.jobId) {
    job = (await Job.findById(call.jobId, fields).lean()) ?? (await NonFilteredJob.findById(call.jobId, fields).lean());
    if (!job) return res.status(400).json({ error: 'Opening: it is no longer stored. Choose another one, or none.' });
    if (companyKey(job.company) !== call.companyKey) return res.status(400).json({ error: `Opening: "${job.title}" is not at ${call.company}.` });
    job.set = await setOf(job._id);
  }
  const ref = (j, set) => ({ id: j._id, set, title: j.title, company: j.company });

  // Where the HR number is in our HR database: on the chosen opening already, on another job, or added now.
  let number;
  if (job && phoneKeysOf(job).has(call.phoneKey)) number = { added: false, job: ref(job, job.set) };
  else {
    const owner = await findPhoneOwner([call.phoneKey], job ?? { _id: null });
    if (owner) number = { added: false, job: ref(owner.job, await setOf(owner.job._id)) };
    else if (job && call.addToJob) {
      const shown = contactView(job);
      const merged = parseFollowUpInput({
        hrName: [...shown.hrNames, call.hrName],
        hrProfile: shown.hrProfiles,
        phone: [shown.phone, call.phone],
        email: [shown.email, call.email],
        remarks: shown.remarks,
        assignedTo: shown.assignedTo,
        foundBy: 'incoming-call',
      });
      const saved = merged.error ? merged : await saveFollowUp(String(job._id), merged.value, req.person, req.via);
      number = saved.error ? { added: false, problem: saved.detail || saved.error } : { added: true, job: ref(job, job.set) };
    }
  }

  const now = new Date();
  const doc = await IncomingCall.create({
    at: call.at,
    phone: call.phone,
    phoneKey: call.phoneKey,
    ...(call.hrName ? { hrName: call.hrName } : {}),
    ...(call.email ? { email: call.email } : {}),
    company: call.company,
    companyKey: call.companyKey,
    ...(job ? { job: { id: job._id, set: job.set, title: job.title, course: job.course } } : {}),
    course: call.course,
    ...(call.student ? { student: call.student } : {}),
    source: call.source,
    ...(call.outcome ? { outcome: call.outcome } : {}),
    ...(call.note ? { note: call.note } : {}),
    ...(number ? { number } : {}),
    createdAt: now,
    createdBy: { email: req.person.email, name: req.person.name ?? '' },
  });
  res.status(201).json(callView(doc.toObject(), await portalKeys()));
}));

// A logged call's outcome, set or changed later (an interview fixed after a "call back"). Needs record-outcomes.
router.put('/incoming-calls/:id', requirePermission('all-sections'), express.json({ limit: '2kb' }), wrap(async (req, res) => {
  if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(404).json({ error: 'Call not found. It may have been removed.' });
  const input = parseCallChange(req.body);
  if (input.error) return res.status(400).json({ error: input.error });
  const update = {
    ...(input.value.outcome ? { $set: { outcome: input.value.outcome } } : { $unset: { outcome: 1 } }),
  };
  update.$set = { ...update.$set, updatedAt: new Date(), updatedBy: { email: req.person.email, name: req.person.name ?? '' } };
  const call = await IncomingCall.findByIdAndUpdate(req.params.id, update, { returnDocument: 'after' }).lean();
  if (!call) return res.status(404).json({ error: 'Call not found. It may have been removed.' });
  res.json(callView(call, await portalKeys()));
}));

// Removes a call logged by mistake: by the person who logged it, or an admin. A number it added to an opening stays
// there (it is an HR detail like any other: change it in the job's window). Needs record-outcomes.
router.delete('/incoming-calls/:id', requirePermission('all-sections'), wrap(async (req, res) => {
  const gone = () => res.status(404).json({ error: 'Call not found. It may have been removed.' });
  if (!/^[a-f\d]{24}$/i.test(req.params.id)) return gone();
  const call = await IncomingCall.findById(req.params.id, { createdBy: 1 }).lean();
  if (!call) return gone();
  const own = String(call.createdBy?.email ?? '').toLowerCase() === String(req.person.email ?? '').toLowerCase();
  if (!own && !ADMINS.includes(req.person.role)) return res.status(403).json({ error: 'Only the person who logged this call, or an admin, can remove it.' });
  await IncomingCall.deleteOne({ _id: call._id });
  res.json({ removed: true });
}));

// ---------- Jobs added by the team ----------

// An opening the collector missed, added by hand (src/addedJobs.js): a job like any other, on the site "Added by
// team", in Filtered or Non-filtered by the keep rules (experience not stated doesn't leave it out), with who added it
// (addedBy). The HR contact typed with it is saved as any job's HR details are (saveFollowUp), so the number rules,
// Found by and the Performance report work the same, and its activity record says the job itself was added (newJob).

// While the form is filled in: the course its title fits, the job site its link is, where it will go (Filtered, or
// Non-filtered and why), whether the company is in the HR database, and the same posting (duplicate) or the company's
// same opening (similar) stored already. Needs add-jobs.
router.get('/added-jobs/check', requirePermission('add-jobs'), wrap(async (req, res) => {
  res.json(await checkAddedJob(req.query));
}));

const DUPLICATE_JOB = 'This job is already in the HR database.';
// The refusal for a posting stored already (findDuplicate's answer), saying where it is.
const duplicateAnswer = (match) => {
  const where = match.set === 'filtered' ? 'Filtered' : `Non-filtered${match.leftOutBy ? ` (${LEFT_OUT_REASONS[match.leftOutBy] ?? match.leftOutBy})` : ''}`;
  return { error: DUPLICATE_JOB, detail: `"${match.title}"${match.company ? ` at ${match.company}` : ''}, in ${where}.`, job: { _id: match._id, set: match.set } };
};

// Adds the job (parseAddedJobInput), then its HR contact (saveFollowUp), recorded under the person. Refused with
// nothing stored: a wrong box (400, the message starts with the box's name); the same posting stored already (409,
// with that job); a number another company's job has (409 PHONE_EXISTS). Answers 201 with the job's row, its set and
// `known` (saveFollowUp: the numbers and emails the same company's other jobs already have, not counted as new).
router.post('/added-jobs', requirePermission('add-jobs'), express.json({ limit: '10kb' }), wrap(async (req, res) => {
  const input = parseAddedJobInput(req.body);
  if (input.error) return res.status(400).json({ error: input.error });
  const value = input.value;
  const duplicate = await findDuplicate(value.url);
  if (duplicate) return res.status(409).json(duplicateAnswer(duplicate));
  // The number check for a job not stored yet, of this company (the same company's other jobs may have the number).
  const owner = await findPhoneOwner(value.hr.phoneKeys, { _id: new mongoose.Types.ObjectId(), company: value.company });
  if (owner) {
    const { error, detail } = phoneTaken(owner, value.hr.phone);
    return res.status(409).json({ error, detail });
  }

  const leftOutBy = addedJobReason({ company: value.company, experienceMin: value.experience?.min ?? null });
  const model = leftOutBy ? NonFilteredJob : Job;
  const set = leftOutBy ? 'nonfiltered' : 'filtered';
  // A company new to the HR database: no job of it in either set before this one (read now, not the kept names).
  forgetCompanySpellings();
  const newCompany = !(await companySpellings()).has(value.companyKey);
  // Its id just before it is stored: of two jobs stored at the same moment, the first has the smaller id.
  const _id = new mongoose.Types.ObjectId();
  const doc = addedJobDoc(value, { _id, person: req.person, now: new Date(), leftOutBy });
  try {
    await model.create(doc);
  } catch (err) {
    if (err?.code !== 11000) throw err;
    // The same listing or link was stored a moment ago (by someone else, or by the collector).
    const stored = await findDuplicate(value.url);
    return res.status(409).json(stored ? duplicateAnswer(stored) : { error: DUPLICATE_JOB });
  }
  forgetCompanySpellings();
  // The job goes again, with any activity record of it, if it can't stay (e.g. its number was saved on another job
  // just now). Its id is this request's own, so these records are this request's.
  const undo = () =>
    Promise.all([model.deleteOne({ _id }), Activity.deleteMany({ 'job.id': _id })]).then(forgetCompanySpellings, (err) =>
      console.error(`Could not remove added job ${_id}: ${err.message}`),
    );
  let saved;
  try {
    // Someone saved the same posting to the other set at the same moment, first: theirs stays.
    const earlier = await findEarlierInOtherSet(doc, set);
    if (earlier) {
      await undo();
      return res.status(409).json(duplicateAnswer(earlier));
    }
    saved = await saveFollowUp(String(_id), value.hr, req.person, req.via, { newJob: { url: value.url, newCompany } });
  } catch (err) {
    await undo();
    throw err;
  }
  if (saved.error) {
    await undo();
    return res.status(saved.status).json({ error: saved.error, ...(saved.detail ? { detail: saved.detail } : {}) });
  }
  res.status(201).json({ job: saved.job, set, known: saved.known });
}));

// The jobs added by hand in a period whose days end today (as in the Performance report; ?days= or ?from=&to=), by
// when they were added, the latest first (at most MAX_ADDED_JOBS), each with its set; how many there are in each set,
// how many of those listed came with HR contact (withHr), and who added how many. Signed-in people only.
const MAX_ADDED_JOBS = 500;
router.get('/added-jobs', requirePermission('all-sections'), wrap(async (req, res) => {
  const range = activityRange(req.query);
  const match = { 'addedBy.at': { $exists: true, $gte: range.start, $lt: range.end } };
  const sets = [['filtered', Job], ['nonfiltered', NonFilteredJob]];
  const [found, [filtered, nonfiltered], byPerson] = await Promise.all([
    Promise.all(
      sets.map(([set, J]) =>
        J.find(match, SIGNED_IN_JOB_FIELDS)
          .sort({ 'addedBy.at': -1, _id: 1 })
          .limit(MAX_ADDED_JOBS)
          .lean()
          .then((docs) => docs.map((doc) => ({ doc, set }))),
      ),
    ),
    Promise.all(sets.map(([, J]) => J.countDocuments(match))),
    Promise.all(
      sets.map(([, J]) =>
        J.aggregate([{ $match: match }, { $sort: { 'addedBy.at': 1 } }, { $group: { _id: { $toLower: '$addedBy.email' }, name: { $last: '$addedBy.name' }, count: { $sum: 1 } } }]),
      ),
    ),
  ]);
  const listed = found
    .flat()
    .sort((a, b) => b.doc.addedBy.at - a.doc.addedBy.at || String(a.doc._id).localeCompare(String(b.doc._id)))
    .slice(0, MAX_ADDED_JOBS);
  // Each person once, over both sets (the name they had on their latest one).
  const people = new Map();
  for (const p of byPerson.flat()) {
    const known = people.get(p._id);
    people.set(p._id, { email: p._id, name: known?.name || p.name || '', count: (known?.count ?? 0) + p.count });
  }
  const rows = await withSameCompany(listed.map(({ doc }) => doc));
  res.json({
    from: range.from,
    to: range.to,
    total: filtered + nonfiltered,
    filtered,
    nonfiltered,
    withHr: listed.filter(({ doc }) => hasTypedHr(doc.manual)).length,
    people: [...people.values()].sort((a, b) => b.count - a.count || (a.name || a.email).localeCompare(b.name || b.email)),
    items: rows.map((row, i) => ({ ...row, set: listed[i].set })),
  });
}));

// Removes a job added by mistake, from whichever set holds it: by the person who added it, or an admin, and only
// while it is on no other site (once the collector has found it too, it stays). Its HR contact goes with it; the
// activity record keeps what was added, and records the removal. Needs add-jobs. Answers 204.
router.delete('/added-jobs/:id', requirePermission('all-sections'), wrap(async (req, res) => {
  if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(404).json({ error: JOB_GONE });
  const fields = { title: 1, company: 1, course: 1, platforms: 1, links: 1, addedBy: 1 };
  let model = Job;
  let job = await Job.findById(req.params.id, fields).lean();
  if (!job) {
    model = NonFilteredJob;
    job = await NonFilteredJob.findById(req.params.id, fields).lean();
  }
  if (!job) return res.status(404).json({ error: JOB_GONE });
  if (!job.addedBy) return res.status(400).json({ error: 'Only jobs added by the team can be removed here.' });
  const own = String(job.addedBy.email ?? '').toLowerCase() === String(req.person.email ?? '').toLowerCase();
  if (!own && !ADMINS.includes(req.person.role)) return res.status(403).json({ error: 'Only the person who added this job, or an admin, can remove it.' });
  const foundToo = () => res.status(409).json({ error: 'The scraper has found this job too, so it stays on the dashboard.' });
  if ((job.platforms ?? []).some((p) => p !== TEAM_PLATFORM)) return foundToo();

  // As for HR details: the record first, so nothing goes without one; removed again if the job stays.
  const entry = await Activity.create({
    at: new Date(),
    actor: req.person,
    ...(req.via ? { via: req.via } : {}),
    action: 'removed',
    job: { id: job._id, set: model === Job ? 'filtered' : 'nonfiltered', title: job.title, company: job.company, course: job.course },
    changes: [],
    removedJob: { url: job.links?.[TEAM_PLATFORM] ?? '' },
  });
  const undoRecord = () => Activity.deleteOne({ _id: entry._id }).catch((err) => console.error(`Could not remove activity ${entry._id}: ${err.message}`));
  let removed;
  try {
    // Only while it is still on no other site: a collection may have found it a moment ago.
    removed = await model.deleteOne({ _id: job._id, platforms: [TEAM_PLATFORM] });
  } catch (err) {
    await undoRecord();
    throw err;
  }
  if (!removed.deletedCount) {
    await undoRecord();
    return (await model.exists({ _id: job._id })) ? foundToo() : res.status(404).json({ error: JOB_GONE });
  }
  forgetCompanySpellings();
  res.status(204).end();
}));

// Opening editors need names without access to the Performance or Review reports.
router.get('/student-suggestions', requirePermission('edit-hr-details'), wrap(async (req, res) => {
  res.json(await knownStudents(req));
}));

// Cache only LMS student names for the picker and server-side verification.
// Standalone installations suggest validated names from prior records, A–Z.
const rosters = new WeakMap();
export async function rosterNames(store) {
  const cached = rosters.get(store);
  if (cached && cached.until > Date.now()) return cached.names;
  const db = await store.db();
  const users = await db.collection('users').find(
    { role: 'student', isRealUser: { $ne: true }, clerkId: { $exists: true, $nin: [null, ''] } },
    { projection: { fullName: 1, _id: 0 } },
  ).toArray();
  const names = new Map();
  for (const user of users) {
    const name = user.fullName?.trim().replace(/\s+/g, ' ');
    if (name && validStudentName(name)) names.set(name.toLowerCase(), name);
  }
  rosters.set(store, { names, until: Date.now() + 60000 });
  return names;
}

export async function knownStudents(req) {
  if (req?.app?.locals.lms?.db) {
    try {
      return [...(await rosterNames(req.app.locals.lms)).values()].sort((a, b) => a.localeCompare(b));
    } catch {
      // Keep existing assignments and history readable during an LMS outage.
      return [];
    }
  }
  const lists = await Promise.all([
    Job.distinct('manual.assignedTo'),
    NonFilteredJob.distinct('manual.assignedTo'),
    ContactOutcome.distinct('student'),
    IncomingCall.distinct('student'),
  ]);
  const names = new Map();
  for (const name of lists.flat()) if (name && validStudentName(name) && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  return [...names.values()].sort((a, b) => a.localeCompare(b)).slice(0, 2000);
}

// The jobs a follow-up is saved at, in the order of ids, each { id (lower case), job, model, ref (as the activity
// record names a job) }: a kept or a left-out job, or one removed since (e.g. a non-filtered job whose opening turned
// up among the kept jobs, which took its HR details): its numbers still get students and remarks ("Expired"), under
// the job as the activity record last named it (model null: only its "Assigned to" list went with it). A job the
// record never named isn't there.
async function followUpJobs(ids) {
  const fields = { manual: 1, foundPhones: 1, foundEmails: 1, title: 1, company: 1, course: 1 };
  const found = new Map();
  for (const [model, set] of [[Job, 'filtered'], [NonFilteredJob, 'nonfiltered']]) {
    const missing = ids.filter((id) => !found.has(id.toLowerCase()));
    if (!missing.length) break;
    for (const job of await model.find({ _id: { $in: missing } }, fields).lean()) {
      found.set(String(job._id), { id: String(job._id), job, model, ref: { id: job._id, set, title: job.title, company: job.company, course: job.course } });
    }
  }
  for (const id of ids.filter((id) => !found.has(id.toLowerCase()))) {
    const gone = (await Activity.findOne({ 'job.id': id }, { job: 1 }).sort({ at: -1, _id: -1 }).lean())?.job ?? null;
    if (!gone?.id) continue;
    const job = { _id: gone.id, title: gone.title, company: gone.company, course: gone.course };
    found.set(id.toLowerCase(), { id: id.toLowerCase(), job, model: null, ref: { id: gone.id, set: gone.set, title: gone.title, company: gone.company, course: gone.course } });
  }
  return ids.map((id) => found.get(id.toLowerCase())).filter(Boolean);
}

// Use current contacts, including those in the original posting without an activity record.
function openingValues(job, field) {
  const values = new Map();
  for (const raw of contactView(job)[field].split(/[,;\n]+/)) {
    const key = contactKey(field, raw.trim());
    if (key && !values.has(key)) values.set(key, raw.trim());
  }
  return values;
}

router.get('/assignment-history', requirePermission('jobs-dashboard'), wrap(async (req, res) => {
  const { job, field, key } = req.query;
  if (!/^[a-f\d]{24}$/i.test(String(job)) || !CONTACT_FIELDS.includes(field) || typeof key !== 'string') {
    return res.status(400).json({ error: 'Choose a contact.' });
  }
  const entries = await Activity.find({ 'job.id': String(job), 'endedAssignment.field': field, 'endedAssignment.key': key },
    { at: 1, endedAssignment: 1 }).sort({ at: -1 }).lean();
  res.json(entries.map((e) => ({ ...e.endedAssignment, endedAt: e.at })));
}));

router.get('/opening-contacts', requirePermission('jobs-dashboard'), wrap(async (req, res) => {
  const filter = jobFilter(req.query, await periodRange(req.query, 1));
  const jobs = await jobsFor(req).find({ $and: [filter, HAS_HR_DETAILS] }, {
    title: 1, company: 1, course: 1, leftOutBy: 1, primaryPlatform: 1, starredContact: 1,
    foundPhones: 1, foundEmails: 1, 'manual.phone': 1, 'manual.email': 1, 'manual.foundBy': 1,
  }).sort(JOB_SORT).lean();
  const [docs, students] = await Promise.all([
    ContactOutcome.find({ job: { $in: jobs.map((j) => j._id) } }).sort({ _id: 1 }).lean(),
    knownStudents(req),
  ]);
  const byContact = new Map();
  for (const doc of docs) {
    const id = [doc.job, doc.field, doc.key].join('|');
    if (!byContact.has(id)) byContact.set(id, []);
    byContact.get(id).push(outcomeView(doc));
  }
  const rows = [];
  for (const job of jobs) {
    const contact = contactView(job);
    const ref = { id: job._id, set: job.leftOutBy ? 'nonfiltered' : 'filtered', title: job.title, company: job.company, course: job.course };
    for (const field of CONTACT_FIELDS) {
      const foundBy = contact[field + 'Source'] === 'posting' ? job.primaryPlatform : contact.foundBy;
      for (const [key, value] of openingValues(job, field)) {
        rows.push({ job: ref, field, key, value, foundBy, starredContact: job.starredContact,
          outcomes: byContact.get([job._id, field, key].join('|')) ?? [] });
      }
    }
  }
  res.json({ rows, students });
}));

// One number or email's follow-up with one student, from the performance report, the Assign page or the Review
// board (see parseOutcomeInput): give it to a student, take it back, or record how their call went. A number can
// go to several students, each with a remark of their own. Sent with the same number's other openings at the
// company (jobs: those pages show them as one row), the change is made at each: a remark on a student's call at
// the openings where they have it, and nothing
// is saved if one of them can't take it. A student given any of a job's numbers/emails is on the job's "Assigned
// to" list, and leaves it when none is theirs any more. A student who already has the number at another opening is
// only given it again when that is asked for (again: true); else 409, code 'already-has', saying where. Recorded in
// the activity record under the person's email, like any change, one record per job. Answers with the number's
// follow-ups now and the job's list (with jobs: also each opening's, by id).
router.put('/outcomes', requirePermission('record-outcomes'), express.json({ limit: '8kb' }), wrap(saveContactOutcome));
router.put('/opening-outcomes', requirePermission('jobs-dashboard'), express.json({ limit: '8kb' }),
  wrap((req, res) => saveContactOutcome(req, res, true)));

async function saveContactOutcome(req, res, currentOnly = false) {
  const input = parseOutcomeInput(req.body);
  if (input.error) return res.status(400).json({ error: input.error });
  const { field, value, key, remove } = input.value;
  const remarking = 'status' in input.value;
  const openings = await followUpJobs(input.value.jobs);
  const lead = openings[0];
  if (lead?.id !== input.value.job.toLowerCase()) return res.status(404).json({ error: JOB_GONE });
  if (currentOnly && (req.body.jobs !== undefined || !lead.model || !openingValues(lead.job, field).has(key))) {
    return res.status(400).json({ error: 'Choose a current contact on this opening.' });
  }
  const company = companyGroupOf(lead.ref);
  if (openings.some((o) => companyGroupOf(o.ref) !== company)) return res.status(400).json({ error: "jobs: the openings must be the same company's." });

  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const allDocs = await ContactOutcome.find({ job: { $in: openings.map((o) => o.job._id) }, field, key }).sort({ _id: 1 }).lean();
  const docsOf = (o) => allDocs.filter((d) => String(d.job) === o.id);
  // A remark on a student's call goes on the openings where they have the number.
  let targets = openings;
  if (input.value.add && req.app?.locals.lms?.db) {
    let roster;
    try {
      roster = await rosterNames(req.app.locals.lms);
    } catch {
      return res.status(503).json({ error: 'Cannot verify the student right now. Try again shortly.' });
    }
    const chosen = roster.get(input.value.student.toLowerCase());
    if (!chosen) return res.status(400).json({ error: 'Choose a student from the LMS list. Add feedback separately after assigning.' });
    input.value.student = chosen;
  }
  if (remarking && input.value.student && openings.length > 1) {
    const theirs = openings.filter((o) => docsOf(o).some((d) => d.student && same(d.student, input.value.student)));
    if (theirs.length) targets = theirs;
  }

  // What changes at each opening, all checked before anything is saved.
  const plans = [];
  for (const o of targets) {
    const docs = docsOf(o);
    const named = docs.filter((d) => d.student);
    const student = input.value.student;
    const mine = named.find((d) => same(d.student, student));
    if (remarking && !mine) return res.status(400).json({ error: 'Assign this contact to the student before recording their review.' });

    const before = named.map((d) => d.student);
    const after = remove ? before.filter((s) => !same(s, student)) : student && !mine ? [...before, student] : before;

    const was = { status: mine?.status ?? '', note: mine?.note ?? '' };
    const next = remove ? { status: '', note: '' } : remarking ? { status: input.value.status, note: input.value.note } : was;

    // The job's "Assigned to" list: the student on it; one taken back leaves it unless another of the job's
    // numbers/emails is still theirs. A job removed since has none.
    const students = o.job.manual?.assignedTo ?? [];
    let nextStudents = students;
    if (o.model && student && !remove && !students.some((s) => same(s, student))) nextStudents = [...students, student];
    if (o.model && remove && mine) {
      const stillGiven = await ContactOutcome.exists({ job: o.job._id, _id: { $ne: mine._id }, student: new RegExp(`^${escapeRegex(student)}$`, 'i') });
      if (!stillGiven) nextStudents = nextStudents.filter((s) => !same(s, student));
    }
    if (nextStudents.length > MAX_STUDENTS && nextStudents.length > students.length) {
      const which = openings.length > 1 ? `the opening "${o.job.title || 'without a title'}"` : 'this job';
      return res.status(400).json({ error: `Assigned to: ${which} already has ${MAX_STUDENTS} students.` });
    }

    // Recorded with the student's name as it is stored (as first given), whatever case it was sent in.
    const name = mine?.student ?? student;
    // Closing an active review leaves its snapshot in the archive.
    const changes = [...studentChange(field, value, before, after), ...(remarking || remove ? remarkChange(field, value, name, was, next) : [])];
    const added = nextStudents.filter((s) => !students.includes(s));
    const removed = students.filter((s) => !nextStudents.includes(s));
    if (added.length || removed.length) {
      changes.push({ field: 'assignedTo', change: !students.length ? 'added' : !nextStudents.length ? 'removed' : 'edited', before: students, after: nextStudents, added, removed });
    }
    plans.push({ o, student, name, mine, next, nextStudents, added, removed, changes, gives: Boolean(student && !remove && !mine) });
  }

  // Given to a student who has it already at another opening (not one of these): only when asked for again.
  const giving = plans.find((p) => p.gives && p.changes.length);
  if (giving && !input.value.again) {
    const given = await alreadyGiven({ field, key, student: giving.student, exceptJobs: openings.map((o) => o.job._id) });
    if (given) return res.status(409).json({ error: alreadyGivenText(field, given), code: 'already-has', student: given.student, already: given.jobs });
  }

  const assignedTo = new Map(openings.map((o) => [o.id, o.job.manual?.assignedTo ?? []]));
  const now = new Date();
  for (const plan of plans) {
    if (!plan.changes.length) continue;
    try {
      await saveOutcome(req, plan, { field, value, key, remarking, remove, now });
    } catch (err) {
      if (err.status === 409) return res.status(409).json({ error: err.message });
      throw err;
    }
    assignedTo.set(plan.o.id, plan.nextStudents);
  }
  const answerOf = async (o) => {
    const outcomes = (await ContactOutcome.find({ job: o.job._id, field, key }).sort({ _id: 1 }).lean()).map(outcomeView);
    return { outcomes, outcome: firstOutcome(outcomes), assignedTo: assignedTo.get(o.id) };
  };
  const answer = await answerOf(lead);
  if (req.body.jobs === undefined) return res.json(answer);
  const jobs = {};
  for (const o of openings) {
    const { outcomes, assignedTo: list } = o === lead ? answer : await answerOf(o);
    jobs[o.id] = { outcomes, assignedTo: list };
  }
  res.json({ ...answer, jobs });
}

// One opening's planned follow-up change (PUT /outcomes), saved. As for HR details: the record first, so nothing
// changes without one; removed again if the save fails.
async function saveOutcome(req, plan, { field, value, key, remarking, remove, now }) {
  const { o, student, name, mine, next, added, removed, changes } = plan;
  const { job, model } = o;
  const entry = await Activity.create({
    at: now,
    actor: req.person,
    ...(req.via ? { via: req.via } : {}),
    action: overallAction(changes),
    job: o.ref,
    changes,
    ...(remove && mine ? { endedAssignment: {
      field, key, student: mine.student, assignedAt: mine.assignedAt, assignedBy: mine.assignedBy, history: remarkHistory(mine),
    } } : {}),
  });
  let committed = false;
  try {
    const by = { email: req.person.email, name: req.person.name ?? '' };
    const set = { value, updatedAt: now, updatedBy: by };
    if (remove && mine) {
      // Never remove a review added while the archive was being written.
      const result = await ContactOutcome.deleteOne({ _id: mine._id, updatedAt: mine.updatedAt ?? null,
        history: mine.history ? { $size: mine.history.length } : { $exists: false } });
      if (!result.deletedCount) throw Object.assign(new Error('Assignment changed. Refresh and try again.'), { status: 409 });
    } else if (remarking) {
      if (mine.status && !mine.history?.length) {
        await ContactOutcome.updateOne({ _id: mine._id, history: { $exists: false } }, { $set: { history: remarkHistory(mine) } });
      }
      // No upsert: a late review cannot re-create an assignment.
      const result = await ContactOutcome.updateOne({ _id: mine._id }, {
        $set: { ...set, ...next }, $push: { history: { ...next, at: now, by } },
      });
      if (!result.matchedCount) throw Object.assign(new Error('Assignment changed. Refresh and try again.'), { status: 409 });
    } else if (!mine) {
      const filter = { job: job._id, field, key, student: name };
      await ContactOutcome.updateOne(filter, { $setOnInsert: { ...set, assignedAt: now, assignedBy: by } },
        { upsert: true, collation: STUDENT_COLLATION });
    }
    committed = true;
    // The job's list: one name added or taken off at a time (not the whole list written back), then the job's
    // typed-in details removed if nothing at all is left in them.
    if (added.length) await model.updateOne({ _id: job._id }, { $addToSet: { 'manual.assignedTo': { $each: added } }, $set: { 'manual.updatedAt': now } });
    if (removed.length) {
      await model.updateOne({ _id: job._id }, { $pull: { 'manual.assignedTo': { $in: removed } }, $set: { 'manual.updatedAt': now } });
      const after = await model.findById(job._id, { manual: 1 }).lean();
      if (after?.manual && !manualRecord({ ...contactValue(after.manual), assignedTo: after.manual.assignedTo ?? [] }, now)) {
        await model.updateOne({ _id: job._id, 'manual.updatedAt': now, 'manual.assignedTo.0': { $exists: false } }, { $unset: { manual: 1 } });
      }
    }
  } catch (err) {
    if (!committed) await Activity.deleteOne({ _id: entry._id }).catch((e) => console.error(`Could not remove activity ${entry._id}: ${e.message}`));
    throw err;
  }
}

// A job's stored typed-in details in manualRecord's form (to change only its students).
const contactValue = (manual) => ({
  hrNames: manual?.hrNames ?? [],
  hrProfiles: manual?.hrProfiles ?? [],
  phone: manual?.phone ?? '',
  phoneKeys: manual?.phoneKeys ?? [],
  email: manual?.email ?? '',
  remarks: manual?.remarks ?? '',
});

// A non-filtered job's leftOutBy, in words.
const LEFT_OUT_REASONS = {
  'big-company': 'Large IT services firm',
  experience: underExperienceText(),
  senior: overExperienceText(),
  'no-experience': 'Experience not stated',
  'extra-search': 'From the extra searches',
};

const istDateTime = (date) => (date ? new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ') : '');
const experienceLabel = (job) =>
  job.experienceMin == null ? job.experienceText || '' : job.experienceMax != null ? `${job.experienceMin}-${job.experienceMax} yrs` : `${job.experienceMin}+ yrs`;

router.get('/jobs.csv', requirePermission('jobs-dashboard'), wrap(async (req, res) => {
  const J = jobsFor(req);
  const range = await periodRange(req.query, 1);
  const { days } = range;
  const jobs = await J.find(jobFilter(req.query, range), JOB_FIELDS).sort(JOB_SORT).limit(10_000).lean();
  const courseName = Object.fromEntries(COURSES.map((c) => [c.id, c.name]));
  const platforms = await platformsInUse({ firstSeenAt: { $gte: range.start, $lt: range.end } }, J);
  // Non-filtered and All say why each left-out job is left out (a kept job's cell is empty).
  const view = viewOf(req);
  const withReason = view !== 'filtered';
  // Added by: who added the job by hand (empty for the collected ones).
  const header = [
    'First seen (IST)', 'Posted (IST)', 'Course', 'Title', 'Company', 'Cities', 'Experience', 'Salary', 'Listed on',
    'HR name', 'HR profile', 'Phone', 'Email', 'Assigned to', 'Remarks', 'Added by', ...(withReason ? ['Left out because'] : []), ...platforms.map((p) => `${p} link`),
  ];
  const lines = jobs.map(jobRow).map((job) =>
    [
      istDateTime(job.firstSeenAt),
      istDateTime(job.postedAt),
      courseName[job.course] ?? job.course,
      job.title,
      job.company,
      (job.cities ?? []).join('; '),
      experienceLabel(job),
      job.salaryText,
      (job.platforms ?? []).join('; '),
      job.contact.hrNames.join('; '),
      job.contact.hrProfiles.join(' '),
      job.contact.phone,
      job.contact.email,
      job.contact.assignedTo.join('; '),
      job.contact.remarks,
      job.addedBy ? job.addedBy.name || 'Team member' : '', // omit their email from exports
      ...(withReason ? [LEFT_OUT_REASONS[job.leftOutBy] ?? ''] : []),
      ...platforms.map((p) => job.links?.[p] ?? ''),
    ]
      .map(csvCell)
      .join(','),
  );
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${{ nonfiltered: 'non-filtered-', all: 'all-' }[view] ?? ''}jobs-${range.custom ? (range.from === range.to ? range.from : `${range.from}-to-${range.to}`) : `${range.anchor}-${days}d`}.csv"`);
  res.send(`﻿${[header.join(','), ...lines].join('\r\n')}`);
}));

export default router;
