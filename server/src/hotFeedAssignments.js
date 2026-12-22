import { HotPost } from './hotFeed.js';
import { contactKey } from './outcomes.js';

// Read the page's contacts in one batch, independent of filters and pagination.
// Ended assignments still count as a previous handoff.
export async function priorAssignments(posts) {
  const keys = new Set();
  const rows = posts.map(post => {
    const phones = post.phones.length ? post.phones : post.apollo ?? [];
    const contacts = [
      ...phones.map(value => ['phone', contactKey('phone', value)]),
      ...post.emails.map(value => ['email', contactKey('email', value)]),
    ];
    for (const [,key] of contacts) keys.add(key);
    return { id:String(post._id), postedAt:+post.postedAt, contacts };
  });
  const result = new Map();
  if (!keys.size) return result;
  const match = { 'assignments.key': { $in:[...keys] } };
  const assignments = await HotPost.aggregate([
    { $match:{ ...match, postedAt:{ $lte:new Date(Math.max(...rows.map(row=>row.postedAt))) } } },
    { $unwind:'$assignments' },
    { $match:match },
    { $project:{ postedAt:1, field:'$assignments.field', key:'$assignments.key',
      student:'$assignments.student', assignedAt:'$assignments.assignedAt' } },
    { $sort:{ assignedAt:-1, _id:-1 } },
  ]);
  const byContact = new Map();
  for (const a of assignments) {
    const key = a.field+':'+a.key;
    if (!byContact.has(key)) byContact.set(key, []);
    byContact.get(key).push(a);
  }
  for (const row of rows) {
    const history = new Map();
    for (const [field,key] of row.contacts) {
      const id = field+':'+key;
      // Same ordering as the feed cursor, including publication time ties.
      const earlier = byContact.get(id)?.filter(a => +a.postedAt < row.postedAt ||
        (+a.postedAt === row.postedAt && String(a._id) < row.id));
      if (earlier?.length) history.set(id, earlier.map(({student, assignedAt}) => ({student, assignedAt})));
    }
    if (history.size) result.set(row.id, history);
  }
  return result;
}
