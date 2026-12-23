import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { config } from '../src/config.js';
import { COURSES, searchesOf } from '../src/config/courses.js';
import { connectDb, disconnectDb } from '../src/db.js';
import { limitFor } from '../src/collector/collect.js';
import { createScraperFeedFetcher } from '../src/collector/scraperFeed.js';
import { createDetailsFetcher } from '../src/collector/naukriDetails.js';
import { collectNaukriPosts, naukriCandidates, naukriSource } from '../src/collector/naukriHotFeed.js';

const {values} = parseArgs({options:{
  file:{type:'string'}, 'dry-run':{type:'boolean'}, limit:{type:'string'},
}});
const dryRun = !!values['dry-run'];
const limit = values.limit === undefined ? Infinity : Number(values.limit);
if (values.limit !== undefined && (!Number.isSafeInteger(limit) || limit<1)) throw new Error('Use a positive page limit.');

async function searches() {
  if (values.file) {
    const data = JSON.parse(fs.readFileSync(values.file,'utf8'));
    if (data.platform !== 'Naukri' || !Array.isArray(data.searches)) throw new Error('Expected a Naukri collection file.');
    return data.searches;
  }
  const tasks = COURSES.flatMap(course=>searchesOf(course,naukriSource).map(({term,extra})=>({
    extra,input:naukriSource.buildInput(term,limitFor(naukriSource,course)),
  })));
  const fetch = createScraperFeedFetcher(config.scraper);
  const results = await fetch(naukriSource,tasks.map(t=>t.input));
  return results.map((r,i)=>({...r,extra:tasks[i].extra}));
}

const end = new Date();
const results = await searches();
const failed = results.filter(r=>r.status!=='ok').length;
if (failed) {
  console.warn(failed+' of '+results.length+' Naukri searches failed.');
  process.exitCode=1;
}
const candidates = naukriCandidates(results,end).slice(0,limit);
const read = createDetailsFetcher({...config.scraper,delaySeconds:config.naukriDetails.delaySeconds});
try {
  if (!dryRun) await connectDb();
  const stats = await collectNaukriPosts(candidates,read,{dryRun});
  console.log('Naukri Hot Feed', {dryRun,windowEnd:end,searches:results.length,...stats});
  if (stats.failed) process.exitCode=1;
} finally {
  if (!dryRun) await disconnectDb();
}
