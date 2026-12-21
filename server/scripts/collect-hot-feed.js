import fs from 'node:fs';
import path from 'node:path';
import { ApifyClient } from 'apify-client';
import { config } from '../src/config.js';
import { collectEligible, hotFeedSearches } from '../src/hotFeedSearch.js';

// Preview by default. An explicit run name lets interrupted searches resume
// without charging again for completed queries or repeating a paid run.
const jobs = hotFeedSearches();
const [action, name, ...indices] = process.argv.slice(2);
if (!action || action === '--plan') {
  console.log(JSON.stringify(jobs, null, 2));
  process.exit(0);
}
if (action !== '--run' || !/^li-[a-z0-9-]+$/i.test(name ?? '')) throw new Error('Use --run li-YYYYMMDD-HHMM [query numbers]');
if (!config.apifyToken) throw new Error('Set APIFY_TOKEN before running LinkedIn searches');
const todo = indices.length ? [...new Set(indices.map(Number))] : jobs.map((_,i)=>i);
if (todo.some(i => !Number.isInteger(i) || !jobs[i])) throw new Error('Invalid query number');
const dir = path.join(config.rootDir, 'data', 'tmp', name);
fs.mkdirSync(dir, {recursive:true});
const file = f => path.join(dir, f);
const manifest = file('window.json');
if (!fs.existsSync(manifest)) fs.writeFileSync(manifest, JSON.stringify({end:new Date(), jobs}, null, 2), {flag:'wx'});
const saved = JSON.parse(fs.readFileSync(manifest, 'utf8'));
const end = Date.parse(saved.end);
if (!Number.isFinite(end) || JSON.stringify(saved.jobs) !== JSON.stringify(jobs)) throw new Error('Choose a new run name for these searches');
const client = new ApifyClient({token:config.apifyToken, maxRetries:1});

async function collect(i) {
  const out = file(i+'.json');
  if (fs.existsSync(out)) return;
  const {q,sort} = jobs[i];
  const runFile = file(i+'.run');
  if (!fs.existsSync(runFile)) {
    const run = await client.actor('cornersight/linkedin-post-search').start(
      {keywords:[q],datePosted:'PAST_24_HOURS',sort,maxPosts:100}, {maxTotalChargeUsd:0.09});
    fs.writeFileSync(runFile,run.id,{flag:'wx'});
  }
  const run = await client.run(fs.readFileSync(runFile,'utf8')).waitForFinish({waitSecs:160});
  if (run.status !== 'SUCCEEDED') throw new Error('Query '+i+' ended with '+run.status);
  const {items} = await client.dataset(run.defaultDatasetId).listItems({limit:100});
  const {accepted, rejected} = collectEligible(items, end);
  const meta = {i, status:run.status, n:items.length, kept:accepted.length, rejected, usd:run.usageTotalUsd};
  fs.writeFileSync(file(i+'.meta'),JSON.stringify(meta));
  fs.writeFileSync(out,JSON.stringify(accepted),{flag:'wx'});
  console.log(meta);
}

async function worker() {
  while (todo.length) await collect(todo.shift());
}
await Promise.all([worker(), worker()]);
