// A student about to be given an HR number or email they already have at another opening: another city of the same
// role, the company hiring again, or another company the same recruiter posts for. PUT /outcomes refuses it (409,
// code 'already-has') unless sent again with again: true, so the page can ask first; IJF AI says so on its card.

import { Activity, ContactOutcome, Job, NonFilteredJob, STUDENT_COLLATION } from './models.js';
import { shownCities } from './normalize.js';

const LOOKED_AT = 50; // the student's follow-ups on the number read (more say nothing new)
const SHOWN = 3; // places named per company, and companies named

// The openings, other than exceptJobs, where the student (in any case) has the number or email already, the first
// given first: { student: their name as stored, jobs: [{ id, set, title, company, cities }] }; null when none. A job
// removed since is named as the activity record last named it.
export async function alreadyGiven({ field, key, student, exceptJobs = [] }) {
  if (!student) return null;
  const docs = await ContactOutcome.find({ field, key, student, job: { $nin: exceptJobs } }, { job: 1, student: 1 })
    .collation(STUDENT_COLLATION)
    .sort({ _id: 1 })
    .limit(LOOKED_AT)
    .lean();
  if (!docs.length) return null;
  const ids = [...new Map(docs.map((d) => [String(d.job), d.job])).values()];
  const jobs = new Map();
  for (const [model, set] of [[Job, 'filtered'], [NonFilteredJob, 'nonfiltered']]) {
    for (const job of await model.find({ _id: { $in: ids } }, { title: 1, company: 1, cities: 1 }).lean()) {
      jobs.set(String(job._id), { id: String(job._id), set, title: job.title ?? '', company: job.company ?? '', cities: shownCities(job.cities) });
    }
  }
  for (const id of ids.filter((id) => !jobs.has(String(id)))) {
    const gone = (await Activity.findOne({ 'job.id': id }, { job: 1 }).sort({ at: -1, _id: -1 }).lean())?.job;
    jobs.set(String(id), { id: String(id), set: gone?.set ?? null, title: gone?.title ?? '', company: gone?.company ?? '', cities: [] });
  }
  return { student: docs[0].student, jobs: ids.map((id) => jobs.get(String(id))) };
}

// "Kabir already has this number (Brightway Health, Nagpur)." / "… (Brightway Health: Nagpur, Pune, Delhi and 4 more)."
// Each opening by its city (else its job title), grouped by company.
export function alreadyGivenText(field, given) {
  const byCompany = new Map();
  for (const job of given.jobs) {
    const company = job.company.trim() || 'Company not shown';
    if (!byCompany.has(company)) byCompany.set(company, new Set());
    const place = job.cities[0] || job.title.trim();
    if (place) byCompany.get(company).add(place);
  }
  const parts = [...byCompany].slice(0, SHOWN).map(([company, set]) => {
    const places = [...set];
    if (!places.length) return company;
    const more = places.length > SHOWN ? ` and ${places.length - SHOWN} more` : '';
    return `${company}${places.length === 1 ? ', ' : ': '}${places.slice(0, SHOWN).join(', ')}${more}`;
  });
  const moreCompanies = byCompany.size > SHOWN ? `; and ${byCompany.size - SHOWN} more companies` : '';
  return `${given.student} already has this ${field === 'phone' ? 'number' : 'email'} (${parts.join('; ')}${moreCompanies}).`;
}
