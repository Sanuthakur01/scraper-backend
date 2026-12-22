import mongoose from 'mongoose';
import { HotPost, ensureFeedIndex } from './hotFeed.js';
import { Lookup } from './hotApollo.js';

const order = {postedAt:-1, _id:-1};
const courses = ['data-analyst','data-science','production-support'];
const sumIf = condition => ({$sum:{$cond:[condition,1,0]}});
const any = array => ({$gt:[{$size:array},0]});
const none = array => ({$eq:[{$size:array},0]});
const open = {$ne:['$closed',true]};
const statuses = {
  'All posts': true,
  Hottest: any('$phones'),
  'Email only': {$and:[any('$emails'),none('$phones'),none('$apollo')]},
  'Apollo phones': any('$apollo'),
  'To assign': {$and:[open, {$gt:[
    {$size:{$setUnion:['$feedIndex.phoneKeys','$emails','$apollo']}},
    {$size:{$setUnion:['$active.key',[]]}},
  ]}]},
  'Awaiting feedback': {$and:[open,{$anyElementTrue:[{$map:{
    input:'$active',as:'a',in:{$eq:[{$ifNull:[{$arrayElemAt:['$$a.history.status',-1]},'']},'']},
  }}]}]},
  'Needs review': {$and:[open,'$review']},
  'No contact': {$and:[none('$emails'),none('$phones')]},
  'Salary unconfirmed': {$and:[{$eq:['$feedIndex.salaryMinLpa',null]},{$ne:['$feedIndex.leftOutBy','internship']}]},
  Done: '$closed',
};

function searchStages(search) {
  if (!search) return [];
  const fields = ['position','author','headline','text','feedIndex.company','feedIndex.hrName',
    'feedIndex.cities','feedIndex.phoneKeys','phones','emails','notes.text','active.student','apollo','url','sources'];
  const words = search.split(/\s+/).filter(Boolean).map(word=>new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'i'));
  return [
    {$set:{
      url:{$concat:['https://www.linkedin.com/feed/update/urn:li:activity:','$activity','/']},
      sources:{$cond:[any('$apollo'),'LinkedIn Apollo',{$cond:[{$or:[any('$phones'),any('$emails')]},'LinkedIn','']}]},
    }},
    {$match:{$and:words.map(word=>({$or:fields.map(field=>({[field]:word}))}))}},
  ];
}

// View-wide counts and dropdowns stay independent of the user's narrower search.
async function facets(match) {
  const [result] = await HotPost.aggregate([
    {$match:match},
    {$facet:{
      cities:[{$unwind:'$feedIndex.cities'},{$group:{_id:'$feedIndex.cities'}},{$sort:{_id:1}}],
      totals:[{$group:{_id:null,total:{$sum:1},sre:sumIf('$feedIndex.isSre'),
        unclassified:sumIf(none('$feedIndex.courses')),
        ...Object.fromEntries(courses.map(c=>[c,sumIf({$in:[c,'$feedIndex.courses']})])),
      }}],
    }},
  ]);
  const {_id,total=0,...courseCounts}=result.totals[0] ?? {};
  return {scoped:total, courseCounts, cities:result.cities.map(c=>c._id)};
}

function invalid() {
  throw Object.assign(new Error('Invalid Hot Feed filters.'),{status:400});
}

export async function hotFeedPage(query, known=null) {
  const exporting=query.export==='1';
  const {view='all',course,city,exp,hours,search='',filter='All posts',after,pin} = query;
  if (known!==null && (after || exporting || !Array.isArray(known) || known.length>20000 ||
    known.some(key=>typeof key!=='string' || key.length>90))) invalid();
  const size=exporting ? 500 : Math.max(1,Math.ceil((known?.length || 0)/50))*50;
  if (Object.values(query).some(v=>typeof v!=='string' || v.length>500)
    || !['all','filtered','nonfiltered'].includes(view) || !Object.hasOwn(statuses,filter)
    || (hours && !['0','1','24','168'].includes(hours))
    || (pin && !/^[a-f0-9]{24}$/i.test(pin))) invalid();
  const scope = view==='all' ? {} : {'feedIndex.filtered':view==='filtered'};
  const match = {...scope};
  if (course==='sre') match['feedIndex.isSre']=true;
  else if (course==='unclassified') match['feedIndex.courses']={$size:0};
  else if (course && courses.includes(course)) match['feedIndex.courses']=course;
  else if (course) invalid();
  if (city) match['feedIndex.cities']=city;
  if (exp) match['feedIndex.experienceBand']=exp;
  if (+hours) match.postedAt={$gte:new Date(Date.now()-Number(hours)*3600000)};
  // Use the publication time and ID together. A new post at the top never
  // changes the boundary for a page already on screen.
  const page=[];
  if (after) {
    const cursor=/^(\d{13})_([a-f0-9]{24})$/i.exec(after);
    if (!cursor) invalid();
    const postedAt=new Date(Number(cursor[1]));
    page.push({$match:{$or:[{postedAt:{$lt:postedAt}},{postedAt,_id:{$lt:new mongoose.Types.ObjectId(cursor[2])}}]}});
  }
  if (filter!=='All posts') page.push({$match:{$expr:statuses[filter]}});
  page.push({$limit:size+1},{$project:{_id:1,postedAt:1,__v:1,updatedAt:1,lookupAt:{$max:'$lookups.updatedAt'}}});
  const counts = Object.fromEntries(Object.entries(statuses).map(([key,condition])=>[key,sumIf(condition)]));
  await ensureFeedIndex();
  const [scopeData,[result]]=await Promise.all([
    after || exporting ? null : facets(scope),
    HotPost.aggregate([
      {$match:match},{$sort:order},
      {$lookup:{from:Lookup.collection.name,localField:'emails',foreignField:'_id',as:'lookups'}},
      {$set:{
        active:{$filter:{input:'$assignments',as:'a',cond:{$not:['$$a.endedAt']}}},
        apollo:{$cond:[any('$phones'),[],{$reduce:{input:'$lookups',initialValue:[],in:{
          $cond:[{$eq:['$$this.state','found']},{$setUnion:['$$value','$$this.phones']},'$$value'],
        }}}]},
      }},
      ...searchStages(search.trim()),
      {$facet:{page,counts:[{$group:{_id:null,...counts}}]}},
    ]),
  ]);
  const keys=result.page.slice(0,size);
  const last=keys.at(-1);
  const cursor=result.page.length>size ? Number(last.postedAt)+'_'+last._id : null;
  // A refresh can update counts and order without transferring unchanged rows.
  // Apollo can change without incrementing the edit version of a post.
  const previous=new Set(known);
  const stamps=new Map(keys.map(r=>[String(r._id),[r._id,r.__v,+r.updatedAt||0,+r.lookupAt||0].join(':')]));
  const ids=keys.filter(row=>!previous.has(stamps.get(String(row._id)))).map(row=>row._id);
  const extra=pin && !stamps.has(pin);
  if (extra) ids.push(pin);
  const docs=ids.length ? await HotPost.find({_id:{$in:ids}},exporting ? '-text -headline' : undefined).sort(order).lean() : [];
  const pinned=extra ? docs.find(row=>String(row._id)===pin) : null;
  const {_id,...totals}=result.counts[0] ?? {};
  return {posts:pinned ? docs.filter(p=>p!==pinned) : docs, pinned, stamps,
    meta:{...scopeData,counts:totals,total:totals[filter] ?? 0,cursor,order:known ? [...stamps.keys()] : undefined}};
}
