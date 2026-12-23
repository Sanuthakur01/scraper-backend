import { SOURCES } from '../config/sources.js';
import { classifyTitle } from '../classify.js';
import { contactsInText, stripHtml } from '../normalize.js';
import { HotPost, insertFeedPosts } from '../hotFeed.js';

export const naukriSource = SOURCES.find(s => s.platform === 'Naukri');

// Use Naukri's own listing and publication data. An opening in the dashboard
// can merge several sites, contact sources and even multiple Naukri links.
export function naukriCandidates(searches, end) {
  const cutoff = +end;
  if (!Number.isFinite(cutoff)) throw new Error('Invalid Naukri collection time.');
  const candidates = new Map();
  for (const search of searches) {
    if (search.status !== 'ok') continue;
    for (const item of search.items) {
      if (!item?.jobId || !item.jdURL || !item.title || !URL.canParse(item.jdURL,'https://www.naukri.com')) continue;
      const id = String(item.jobId);
      const existing = candidates.get(id);
      if (existing) {
        if (!search.extra) existing.extra = false;
        continue;
      }
      const row = naukriSource.map(item);
      if (!row.postedAt || row.postedAt > cutoff || row.postedAt < cutoff-86400000 || !classifyTitle(row.title)) continue;
      const url = new URL(row.url);
      if (!['www.naukri.com','naukri.com'].includes(url.hostname) ||
          !/^https?:$/.test(url.protocol) || !/^\d{6,}$/.test(id) ||
          !url.pathname.startsWith('/job-listings-') || !url.pathname.replace(/\/$/,'').endsWith('-'+id)) continue;
      candidates.set(id,{id,activity:'Naukri:'+id,url:'https://www.naukri.com'+url.pathname.replace(/\/$/,''),
        row,extra:!!search.extra});
    }
  }
  return [...candidates.values()].sort((a,b)=>b.row.postedAt-a.row.postedAt);
}

export function naukriPost({activity,url,row,extra}, detail) {
  if (detail?.status !== 'ok') return null;
  const full = String(detail.description || '').split(/<\/(?:p|li|div)>|<br\s*\/?>|\n/gi)
    .map(stripHtml).filter(Boolean).join('\n');
  const short = stripHtml(detail.shortDescription);
  const description = full || short || row.description;
  const contact = stripHtml(row.contactText);
  // Never use a company directory, a previous assignment or an Apollo match
  // to qualify an otherwise contactless post.
  const {phones,emails} = contactsInText([full,short,row.description,contact,row.title]
    .map(value=>String(value || '').normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g,'')));
  if (!phones.length && !emails.length) return null;
  const experience = row.experienceText || detail.experienceText ||
    (row.experienceMin != null ? [row.experienceMin,row.experienceMax].filter(n=>n!=null).join('-')+' yrs' : '');
  const text = [
    row.locationText && 'Location: '+row.locationText,
    experience && 'Experience: '+experience,
    row.salaryText && 'Salary: '+row.salaryText,
    contact && 'Hiring for: '+contact,
    description,
  ].filter(Boolean).join('\n');
  return {activity,source:'Naukri',sourceUrl:url,postedAt:row.postedAt,text,author:row.company || '',
    position:row.title,profile:'',headline:'',phones,emails,fromExtraSearch:extra,review:!row.company};
}

// Each batch is committed separately. A rerun skips existing IDs before
// visiting the pages, leaving reviews and student work intact.
export async function collectNaukriPosts(candidates, fetchDetails, {dryRun=false,log=console.log}={}) {
  const known = dryRun ? [] : await HotPost.distinct('activity',{activity:{$in:candidates.map(c=>c.activity)}});
  const seen = new Set(known);
  const pending = candidates.filter(c=>!seen.has(c.activity));
  const stats = {candidates:candidates.length,existing:known.length,gone:0,failed:0,noContact:0,withPhone:0,emailOnly:0,inserted:0};
  for (let i=0;i<pending.length;i+=50) {
    const batch = pending.slice(i,i+50);
    const results = await fetchDetails(batch.map(({id,url})=>({id,url})));
    const posts = [];
    for (const candidate of batch) {
      const detail = results.get(candidate.id);
      if (detail?.status==='gone') { stats.gone++; continue; }
      if (detail?.status!=='ok') { stats.failed++; continue; }
      const post = naukriPost(candidate,detail);
      if (!post) { stats.noContact++; continue; }
      if (post.phones.length) stats.withPhone++;
      else stats.emailOnly++;
      posts.push(post);
    }
    if (!dryRun) stats.inserted += (await insertFeedPosts(posts)).inserted;
    log('Naukri Hot Feed: '+(i+batch.length)+'/'+pending.length+' pages checked, '+posts.length+' with contacts in this batch.');
    // Respect the page reader's stop signal when Naukri refuses requests.
    if ([...results.values()].some(r=>r.error?.startsWith('not opened:'))) {
      stats.failed += pending.length-i-batch.length;
      break;
    }
  }
  return stats;
}
