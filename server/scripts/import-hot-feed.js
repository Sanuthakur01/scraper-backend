import fs from 'node:fs';
import { connectDb, disconnectDb } from '../src/db.js';
import { prepareFeed, importFeed } from '../src/hotFeed.js';
import { hotFeedFilters } from '../src/hotFeedFilters.js';

// node server/scripts/import-hot-feed.js [--save] [--end ISO] data/.../0.json ...
const args = process.argv.slice(2);
const save = args.includes('--save');
const index = args.indexOf('--end');
const end = index === -1 ? null : Date.parse(args.splice(index, 2)[1]);
if (end !== null && !Number.isFinite(end)) throw new Error('Use an ISO timestamp for --end');
const items = args.filter(a => a !== '--save').flatMap(file => JSON.parse(fs.readFileSync(file, 'utf8')));
const rows = prepareFeed(items, end);
const filtered = rows.filter(post => !hotFeedFilters(post).leftOutBy).length;
console.log({ unique: rows.length, filtered, nonfiltered: rows.length-filtered, hottest: rows.filter(p => p.phones.length).length,
  emailOnly: rows.filter(p => p.emails.length && !p.phones.length).length,
  review: rows.filter(p => p.review).length, untitled: rows.filter(p => !p.position).length });
if (save && rows.length) {
  await connectDb();
  try { console.log(await importFeed(items, end)); } finally { await disconnectDb(); }
}
