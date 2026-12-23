import { HotPost, postUrl } from './hotFeed.js';
import { hotFeedFilters } from './hotFeedFilters.js';
import { contactKey } from './outcomes.js';

const person = p => p?.name?.trim().replace(/\s+/g, ' ') || p?.email || 'Unknown';

// Select by assignment time in IST, even when the LinkedIn post is older.
// Retain later updates so the report reflects the current result of each assignment.
export async function hotFeedReport({ start, end, from, to }, view) {
  const posts = await HotPost.find({
    assignments: { $elemMatch: { assignedAt: { $gte: start, $lt: end } } },
  }).select('-notes').lean();
  const rows = [];
  for (const post of posts) {
    const { courses, company, hrName, leftOutBy } = hotFeedFilters(post);
    const group = leftOutBy ? 'nonfiltered' : 'filtered';
    if (view !== 'all' && group !== (view === 'nonfiltered' ? 'nonfiltered' : 'filtered')) continue;
    for (const a of post.assignments) {
      if (!(a.assignedAt >= start && a.assignedAt < end)) continue;
      const values = a.field === 'phone' ? post.phones : post.emails;
      const value = values?.find(v => contactKey(a.field,v) === a.key) || a.key;
      rows.push({
        id: String(a._id), post: post.activity, url: postUrl(post), position: post.position || '', closed: !!post.closed,
        courses, company, hrName, view: group, field: a.field, key: a.key, value,
        student: a.student, assignedAt: a.assignedAt, staff: person(a.assignedBy),
        endedAt: a.endedAt || null, endedBy: a.endedAt ? person(a.endedBy) : '',
        history: a.history.map(h => ({ status: h.status, note: h.note || '', at: h.at, by: person(h.by) })),
      });
    }
  }
  rows.sort((a,b) => b.assignedAt - a.assignedAt);
  return { from, to, updatedAt: new Date(), rows };
}
