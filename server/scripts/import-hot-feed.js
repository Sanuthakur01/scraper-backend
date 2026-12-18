import fs from 'node:fs';
import { connectDb, disconnectDb } from '../src/db.js';
import { fromLinkedIn, importFeed } from '../src/hotFeed.js';

// node server/scripts/import-hot-feed.js [--save] [--end ISO] data/.../0.json ...
const args = process.argv.slice(2);
const save = args.includes('--save');
const index = args.indexOf('--end');
const end = index === -1 ? null : Date.parse(args.splice(index, 2)[1]);
if (end !== null && !Number.isFinite(end)) throw new Error('Use an ISO timestamp for --end');
const items = args.filter(a => a !== '--save').flatMap(file => JSON.parse(fs.readFileSync(file, 'utf8')));
const posts = new Map();
for (const item of items) {
  const post = fromLinkedIn(item);
  if (end !== null && (+post.postedAt > end || +post.postedAt < end - 86400000)) continue;
  posts.set(post.activity, item);
}
if (!posts.size) throw new Error('No posts to import');
const rows = [...posts.values()].map(fromLinkedIn);
console.log({ unique: rows.length, hottest: rows.filter(p => p.phones.length).length,
  emailOnly: rows.filter(p => p.emails.length && !p.phones.length).length,
  review: rows.filter(p => p.review).length, untitled: rows.filter(p => !p.position).length });
if (save) {
  await connectDb();
  try { console.log(await importFeed([...posts.values()])); } finally { await disconnectDb(); }
}
