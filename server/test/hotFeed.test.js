import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server-core';
import { WebSocket } from 'ws';
import { attachHotFeed } from '../src/hotSocket.js';
import { connectDb, disconnectDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { HotPost, fromLinkedIn, importFeed, ensureFeedIndex } from '../src/hotFeed.js';
import { requestPhone, Lookup, checkApolloLookups } from '../src/hotApollo.js';
import { apolloRange } from '../src/hotFeedPage.js';
import { collectNaukriPosts, naukriCandidates } from '../src/collector/naukriHotFeed.js';

let mongo, server, base, app;
const item = (time, text) => ({
  postedAt:new Date(time).toISOString(), postUrn:'urn:li:activity:'+String(BigInt(time)<<22n),
  authorName:'Recruiter', authorLinkedinUrl:'https://www.linkedin.com/in/test', text:text+'\nSalary: 6 LPA',
});
const first = item(1700000000000, 'Hiring: Production Support Engineer\njobs@staff.test');
const second = item(1700000600000, 'Hiring: Application Support Engineer\nCompany: Example Labs\nLocation: Chennai\nExperience: 2 years\nPhone: +91 76543 21890\nteam@staff.test');
before(async()=>{
  mongo=await MongoMemoryServer.create();
  await connectDb(mongo.getUri());
  config.dashboardPassword='';
  config.apolloOrigin='https://test.invalid';
  app=createApp({ai:null,identify:async req=>({role:req.headers.authorization?.replace(/^Bearer /,''),name:'Staff',email:'staff@test.test',userId:'u'})});
  server=app.listen(0);
  attachHotFeed(server,app);
  base='http://localhost:'+server.address().port+'/api/hot-feed';
  await importFeed([first,second,first]);
});
after(async()=>{
  server.close();
  await disconnectDb();
  await mongo.stop();
});
const get = async(role='PLACEMENT_STAFF')=>fetch(base,{headers:{authorization:role}});
const load = async()=> (await (await get()).json()).posts;
const put = (p,body,role='PLACEMENT_STAFF')=>fetch(base+'/'+p.id,{method:'PUT',headers:{authorization:role,'Content-Type':'application/json'},
  body:JSON.stringify({version:p.version,...body})});

function liveAccess(role) {
  return new Promise((resolve,reject)=>{
    const ws=new WebSocket(base.replace('http:', 'ws:')+'/live');
    ws.once('open',()=>ws.send(JSON.stringify({token:role})));
    ws.once('error',reject);
    ws.once('message',raw=>{ resolve(JSON.parse(raw.toString()).type); ws.close(); });
    ws.once('close',code=>resolve(code));
  });
}

test('Hot Feed access covers posts, student choices, edits and live updates',async()=>{
  for(const role of ['RESEARCH_TEAM','UNKNOWN','ADMIN','SUPER_ADMIN','PLACEMENT_STAFF','STUDENT_MANAGEMENT','PRE_PLACEMENT_STAFF']){
    const allowed=!['RESEARCH_TEAM','UNKNOWN'].includes(role);
    const status=allowed?200:403;
    assert.equal((await get(role)).status,status,role);
    assert.equal((await fetch(base+'/student-suggestions',{headers:{authorization:role}})).status,status,role);
    const [post]=await load();
    assert.equal((await put(post,{action:'note',text:'Test note'},role)).status,status,role);
    assert.equal(await liveAccess(role),allowed?'ready':1008,role);
  }
});

test('LinkedIn activity time, distinct posts and direct contacts',async()=>{
  assert.throws(()=>fromLinkedIn({...first,postedAt:second.postedAt}));
  assert.deepEqual(fromLinkedIn(item(1700000000000,'PID %CPU  2345  4312  java\n2026-12-18')).phones,[]);
  const posts=await load();
  assert.equal(posts.length,2);
  assert.equal(posts[0].postedAt,second.postedAt);
  assert.equal(posts[0].hottest,true);
  assert.equal(posts[1].hottest,false);
  assert.equal(posts[0].position,'Application Support Engineer');
  assert.deepEqual(posts[0].courses,['production-support']);
  assert.equal(posts[0].leftOutBy,null);
  assert.equal(posts[0].company,'Example Labs');
  assert.equal(posts[0].hrName,'Recruiter');
  assert.equal(posts[0].experienceBand,'2');
  assert.equal(posts[1].experienceBand,'unknown');
  assert.equal(posts[0].salaryMinLpa,6);
  assert.equal(posts[1].leftOutBy,'india-unconfirmed');
});

test('a confirmed position changes the course on the live update and on reload',async()=>{
  const [post]=await load();
  const updated=await (await put(post,{action:'title',title:'Data Analyst · Data Scientist'})).json();
  assert.deepEqual(updated.courses,['data-analyst','data-science']);
  assert.deepEqual((await load())[0].courses,updated.courses);
  assert.equal((await put(updated,{action:'title',title:post.position})).status,200);
});

test('concurrent assignments cannot overwrite each other, re-import retains reviews and removal archives them',async()=>{
  const [post]=await load();
  const action={action:'outcome',field:'phone',value:'+91 76543 21890',student:'Student One'};
  assert.equal((await put(post,{...action,add:true,value:'88888 22222'})).status,400);
  assert.equal((await put(post,{...action,status:'busy'})).status,400);
  const pair=await Promise.all([put(post,{...action,add:true}),put(post,{...action,add:true})]);
  assert.deepEqual(pair.map(r=>r.status).sort(),[200,409]);
  const saved=await pair.find(r=>r.ok).json();
  const reviewed=await (await put(saved,{...action,status:'busy'})).json();
  await importFeed([second]);
  assert.equal((await load())[0].contacts[0].outcomes[0].history[0].status,'busy');
  const removed=await (await put(reviewed,{...action,remove:true})).json();
  assert.equal(removed.contacts[0].outcomes.length,0);
  assert.equal(removed.archived[0].history[0].status,'busy');
  assert.equal(await HotPost.countDocuments(),2);
});

test('Apollo phone is linked to its source email, never marked Hottest or substituted for a post phone',async()=>{
  let callback, requests=0;
  const fake=async(url,options)=>{
    requests++;
    const body=JSON.parse(options.body);
    callback=new URL(body.webhook_url).pathname;
    return Response.json({person:{phone:'+18005551234'}});
  };
  await requestPhone('jobs@staff.test',fake);
  await requestPhone('jobs@staff.test',fake);
  assert.equal(requests,1);
  assert.equal((await load())[1].contacts.length,1);
  const submit=(url,email)=>fetch(new URL(url,base),{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({people:[{email,phone_numbers:[{sanitized_number:'+12025550142',type_cd:'mobile',status_cd:'valid_number'},
      {sanitized_number:'+12025550143',type_cd:'corporate',status_cd:'valid_number'}]}]})});
  assert.equal((await submit(callback+'bad','jobs@staff.test')).status,404);
  assert.equal((await submit(callback,'others@staff.test')).status,404);
  assert.equal((await submit(callback,'jobs@staff.test')).status,200);
  assert.equal((await submit(callback,'jobs@staff.test')).status,404);
  const post=(await load())[1];
  assert.equal(post.hottest,false);
  assert.equal(post.contacts[0].source,'Apollo');
  assert.equal(post.contacts[0].email,'jobs@staff.test');
  assert.equal(post.contacts[0].value,'+12025550142');
  assert.equal(post.contacts.length,2);
  assert.equal(await Lookup.countDocuments(),1);
});

test('Review counts assignments by IST day, including removed rows and later feedback, for admins only',async()=>{
  const start=Date.parse('2024-02-29T00:00:00+05:30');
  const assignment=offset=>({
    key:'jobs@staff.test', field:'email', student:'Student One', assignedAt:new Date(start+offset),
    assignedBy:{name:'Team Member'}, history:[],
  });
  const report=(role,query='')=>fetch(base+'/report?from=2024-02-29'+query,{headers:{authorization:role}});
  for (const role of ['RESEARCH_TEAM','PRE_PLACEMENT_STAFF','STUDENT_MANAGEMENT','PLACEMENT_STAFF']) {
    assert.equal((await report(role)).status,403);
  }
  await HotPost.updateOne({position:'Production Support Engineer'},{$push:{assignments:{$each:[
    assignment(-1),assignment(86400000),{...assignment(0),endedAt:new Date(start+2000)}
  ]}}});
  await HotPost.updateOne({position:'Application Support Engineer'},{$push:{assignments:{$each:[
    {...assignment(86399999),history:[{status:'dnp',at:new Date(start+86401000)},{status:'cv-shared',at:new Date(start+86402000)}]}
  ]}}});
  const all=await (await report('ADMIN','&view=all')).json();
  assert.equal(all.rows.length,2);
  assert.equal(all.rows[0].history.at(-1).status,'cv-shared');
  assert.equal(all.rows[1].endedAt,new Date(start+2000).toISOString());
  assert.equal((await (await report('SUPER_ADMIN')).json()).rows[0].id,all.rows[0].id);
  assert.deepEqual((await (await report('ADMIN','&view=nonfiltered')).json()).rows.map(r=>r.id),[all.rows[1].id]);
  assert.equal((await report('ADMIN','&to=2024-02-28')).status,400);
});

const lookup=(p,email,role='PLACEMENT_STAFF',retryAt)=>fetch(base+'/'+p.id+'/apollo',{
  method:'POST',headers:{authorization:role,'Content-Type':'application/json'},body:JSON.stringify({email,retryAt}),
});

test('Apollo requires an email on a phone-free post, shares a single lookup, and returns an assignable number',async t=>{
  const key=config.apolloKey;
  t.after(()=>{config.apolloKey=key;delete app.locals.apolloFetch;});
  config.apolloKey='';
  const email='hr@fresh.test';
  await importFeed([item(1700001200000,'Check this post '+email+' second@fresh.test'),
    item(1700001300000,'Hiring Data Analyst '+email)]);
  const [other,post,withPhone]=await load();
  assert.equal(post.review,true);
  assert.equal(post.contacts[0].lookup,'offline');
  assert.equal((await lookup(post,email)).status,503);
  assert.equal(await Lookup.findById(email),null);
  config.apolloKey='test-only-key';
  let calls=0,hook;
  app.locals.apolloFetch=async (url,opts)=>{
    calls++;
    const body=JSON.parse(opts.body);
    hook=new URL(body.webhook_url).pathname;
    assert.equal(opts.headers['x-api-key'],config.apolloKey);
    assert.equal(body.email,email);
    assert.equal(body.reveal_phone_number,true);
    return Response.json({person:{phone:'+18005551234'}});
  };
  assert.equal((await load())[0].contacts[0].lookup,'ready');
  assert.equal((await lookup(post,email,'RESEARCH_TEAM')).status,403);
  assert.equal((await lookup(post,'made-up@fresh.test')).status,400);
  assert.equal((await lookup(withPhone,'team@staff.test')).status,409);
  assert.equal(calls,0);
  await Promise.all([lookup(post,email),lookup(other,email.toUpperCase()),lookup(post,email)]);
  assert.equal(calls,1);
  assert.equal((await load())[0].contacts[0].lookup,'pending');
  const result=await fetch(new URL(hook,base),{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({people:[{status:'success',phone_numbers:[
      {type_cd:'work_direct',sanitized_number:'+12025550177',status_cd:'valid_number'},
      {type_cd:'mobile',sanitized_number:'+12025550178',status_cd:'invalid_number'},
    ]}]})});
  assert.equal(result.status,200);
  const [linked,updated]=await load();
  assert.equal(linked.contacts[0].source,'Apollo');
  assert.equal(updated.contacts[0].email,email);
  assert.equal(updated.contacts[0].value,'+12025550177');
  const saved=await Lookup.findById(email).lean();
  assert.equal(saved.requestedBy.userId,'u');
  assert.ok([other.id,post.id].includes(String(saved.requestedFrom)));
  assert.ok(saved.extractedAt>=saved.requestedAt);
  assert.deepEqual(updated.contacts[0].extractions,[{email,at:saved.extractedAt.toISOString(),estimated:false,
    by:{name:'Staff',email:'staff@test.test'}}]);
  assert.deepEqual(linked.contacts[0].extractions,updated.contacts[0].extractions);
  assert.equal(updated.contacts.length,3);
  assert.equal(updated.contacts.some(c=>c.lookup),false);
  assert.equal(updated.hottest,false);
  assert.equal(updated.review,true);
  assert.equal((await lookup(updated,'second@fresh.test')).status,409);
  assert.equal(calls,1);
  const assigned=await put(updated,{action:'outcome',field:'phone',value:updated.contacts[0].value,student:'Student Two',add:true});
  assert.equal(assigned.status,200);
  assert.equal((await assigned.json()).contacts[0].outcomes[0].student,'Student Two');
});

test('Apollo failures need an explicit retry and no-match results are cached',async t=>{
  const key=config.apolloKey;
  t.after(()=>{config.apolloKey=key;delete app.locals.apolloFetch;});
  config.apolloKey='test-only-key';
  const email='missing@fresh.test';
  await importFeed([item(1700001400000,'Hiring Data Scientist '+email+'\nExperience: 1-3.5 years')]);
  const [post]=await load();
  let calls=0;
  app.locals.apolloFetch=async()=>++calls===1?new Response(null,{status:429}):Response.json({person:null});
  const start=retryAt=>lookup(post,email,'STUDENT_MANAGEMENT',retryAt);
  assert.equal((await (await start()).json()).state,'failed');
  const failed=(await load())[0].contacts[0];
  assert.equal(failed.lookup,'failed');
  assert.equal(failed.lookupReason,'rate-limit');
  assert.equal(failed.lookupHttpStatus,429);
  assert.ok(failed.retryAt);
  assert.equal((await start()).status,409);
  assert.equal(calls,1);
  await Promise.all([start(failed.retryAt),start(failed.retryAt)]);
  assert.equal((await (await start()).json()).state,'missing');
  assert.equal(calls,2);
  assert.equal((await load())[0].contacts[0].lookup,'missing');
});

test('non-filtered rows stay visible and assignable, and title edits can change the view',async()=>{
  const raw={...item(1700001600000,''),text:'Hiring Data Analyst\nLocation: Pune\n4 LPA\nnonfiltered@staff.test'};
  assert.deepEqual(await importFeed([raw]),{unique:1,inserted:1});
  const [post]=await load();
  assert.equal(post.leftOutBy,'salary-below-6');
  const response=await put(post,{action:'outcome',add:true,field:'email',value:'nonfiltered@staff.test',student:'Student One'});
  assert.equal(response.status,200);
  const updated=await response.json();
  assert.equal(updated.contacts[0].outcomes.length,1);
  const filtered=(await load()).find(p=>!p.leftOutBy);
  const changed=await (await put(filtered,{action:'title',title:'Data Analyst Intern'})).json();
  assert.equal(changed.leftOutBy,'internship');
  const restored=await (await put(changed,{action:'title',title:filtered.position})).json();
  assert.equal(restored.leftOutBy,null);
});

const page=async params=>{
  const res=await fetch(base+'?'+new URLSearchParams(params),{headers:{authorization:'ADMIN'}});
  assert.equal(res.status,200);
  return res.json();
};

test('Naukri Hot Feed reads unique 24-hour pages, keeps published contacts only and preserves work',async t=>{
  const end=Date.now();
  const listing=(id,createdDate=end,title='Application Support Engineer')=>({
    jobId:String(id),jdURL:'/job-listings-role-'+id+'?src=result&sid=tracking',createdDate,title,
    companyName:'Fixture Labs',experienceText:'2-4 Yrs',placeholders:[{type:'location',label:'Pune'}],
  });
  const items=[listing(100001,end-86400000),listing(100002,end,'Data Engineer'),listing(100003),
    listing(100004),listing(100005),listing(100006,end+1),listing(100007,end-86400001),
    {...listing(100008),jdURL:'https://other.test/job-listings-role-100008'},listing(100009,null),
    {...listing(100010),jdURL:'/job-listings-role-100011'},listing(100012,end,'Dentist')];
  const rows=naukriCandidates([{status:'ok',items,extra:true},{status:'ok',items:[items[0]]}],new Date(end));
  assert.equal(rows.length,5);
  t.after(()=>HotPost.deleteMany({activity:{$in:rows.map(r=>r.activity)}}));
  const details=new Map([
    ['100001',{status:'ok',description:'<p>Recruiter: Jo Singh</p><p>Apply at HR@fixture.test or hr@fixture.test</p>'}],
    ['100002',{status:'ok',description:'Call +91 88555 41987 or 8855541987'}],
    ['100003',{status:'ok',description:'Job ID: 8745632101. Apply via the website.'}],
    ['100004',{status:'gone'}],['100005',{status:'failed'}],
  ]);
  const run=async()=>collectNaukriPosts(rows,async jobs=>{
    assert.ok(jobs.every(j=>j.url==='https://www.naukri.com/job-listings-role-'+j.id));
    return details;
  },{log:()=>{}});
  assert.deepEqual(await run(),{candidates:5,existing:0,gone:1,failed:1,noContact:1,withPhone:1,emailOnly:1,inserted:2});
  const q={source:'Naukri'};
  const all=await page(q);
  assert.equal(all.scoped,2);
  assert.equal(all.counts.Hottest,1);
  assert.equal(all.counts['No contact'],0);
  assert.equal(all.courseCounts['data-engineering'],1);
  const [phone]=(await page({...q,view:'nonfiltered',course:'data-engineering',export:'1'})).posts;
  assert.equal(phone.hottest,true);
  assert.equal(phone.contacts.length,1);
  assert.equal(phone.contacts[0].source,'Naukri');
  const [email]=(await page({...q,view:'filtered',filter:'Email only'})).posts;
  assert.equal(email.source,'Naukri');
  assert.equal(email.postedAt,new Date(end-86400000).toISOString());
  assert.equal(email.hrName,'Jo Singh');
  assert.equal(email.company,'Fixture Labs');
  assert.equal(email.contacts.length,1);
  assert.equal(email.contacts[0].value,'hr@fixture.test');
  assert.ok(email.contacts[0].lookup);
  assert.equal((await page({search:email.url})).total,1);
  assert.equal((await page({source:'LinkedIn'})).total,(await page({})).total-2);
  const assigned=await (await put(email,{action:'outcome',field:'email',value:email.contacts[0].value,student:'Student N',add:true})).json();
  assert.equal(assigned.url,email.url);
  assert.equal((await run()).existing,2);
  await HotPost.collection.updateOne({activity:'Naukri:100001'},{$unset:{feedIndex:1}});
  const saved=(await page({...q,view:'filtered'})).posts[0];
  assert.equal(saved.contacts[0].outcomes[0].student,'Student N');
  assert.equal(saved.company,email.company);
  const today=new Date(Date.now()+330*60000).toISOString().slice(0,10);
  const report=await (await fetch(base+'/report?from='+today,{headers:{authorization:'ADMIN'}})).json();
  assert.equal(report.rows.find(r=>r.post==='Naukri:100001').url,email.url);
});

test('derived field backfill is idempotent and preserves dates, versions and edits',async()=>{
  const original=await HotPost.findOne().lean();
  await HotPost.collection.updateOne({_id:original._id},{$unset:{feedIndex:1}});
  assert.equal(await ensureFeedIndex(),1);
  assert.equal(await ensureFeedIndex(),0);
  assert.deepEqual(await HotPost.findById(original._id).lean(),original);
});

test('review notes and decisions persist across both views, reimports and index rebuilds',async t=>{
  const examples=['Pune','Chennai',''].map((city,i)=>({
    ...item(1700200900000+i,'Hiring Data Analyst\nReviewFixture'+i+(city?'\nLocation: '+city:'')),
    authorLinkedinUrl:'https://www.linkedin.com/company/example',
  }));
  await importFeed(examples);
  const query={search:'ReviewFixture'};
  const pending=await page({...query,filter:'Needs review'});
  const ids=pending.posts.map(p=>p.id);
  t.after(()=>HotPost.deleteMany({_id:{$in:ids}}));
  assert.equal(pending.total,3);
  const [outside,reject,keep]=pending.posts;
  assert.equal(outside.leftOutBy,'india-unconfirmed');
  assert.equal(reject.leftOutBy,null);
  const approve={action:'review',decision:'filtered'};
  assert.equal((await put(keep,approve,'RESEARCH_TEAM')).status,403);
  assert.equal((await put(keep,{...approve,decision:'all'})).status,400);
  assert.equal((await put(keep,{...approve,text:'x'.repeat(1001)})).status,400);
  const noted=await (await put(keep,{action:'note',text:'Confirmed with HR'})).json();
  assert.equal(noted.review,true);
  assert.equal((await put(keep,approve)).status,409);
  const approved=await (await put(noted,approve)).json();
  assert.equal(approved.leftOutBy,null);
  assert.equal(approved.review,false);
  assert.equal(approved.notes[0].text,'Confirmed with HR');
  assert.equal((await put(approved,approve)).status,400);
  const moved=await (await put(reject,{action:'review',decision:'nonfiltered',text:'  Role filled  '})).json();
  assert.equal(moved.leftOutBy,'manual-review');
  assert.equal(moved.notes.at(-1).by.email,'staff@test.test');
  assert.match(moved.notes.at(-1).text,/Role filled$/);
  assert.equal(moved.closed,false);
  assert.equal((await put(outside,approve)).status,200);
  await importFeed(examples);
  await HotPost.collection.updateMany({text:/ReviewFixture/},{$unset:{feedIndex:1}});
  assert.equal((await page({...query,filter:'Needs review'})).total,0);
  assert.deepEqual((await page({...query,view:'filtered'})).posts.map(p=>p.id),[outside.id,keep.id]);
  const nonfiltered=await page({...query,view:'nonfiltered',export:'1'});
  assert.equal(nonfiltered.total,1);
  assert.equal(nonfiltered.posts[0].id,reject.id);
  assert.deepEqual(nonfiltered.posts[0].notes,moved.notes);
});

test('contact status counts and literal searches include Apollo and active assignments',async()=>{
  const all=await page({view:'all'});
  assert.equal(all.counts['Apollo phones'],all.posts.filter(p=>p.contacts.some(c=>c.source==='Apollo')).length);
  assert.equal(all.counts['Awaiting feedback'],all.posts.filter(p=>!p.closed&&p.contacts.some(c=>c.outcomes.some(a=>!a.status))).length);
  assert.equal(all.counts['To assign'],all.posts.filter(p=>!p.closed&&p.contacts.some(c=>!c.outcomes.length)).length);
  assert.equal((await page({search:'nonfiltered@staff.test Student One'})).total,1);
  assert.equal((await page({search:'+12025550142 Apollo'})).total,1);
  assert.equal((await page({search:'[.*'})).total,0);
});

test('50-row cursor pages handle ties and inserts, filter globally and retain an outside editor',async()=>{
  const time=Date.now()-10000;
  const data=Array.from({length:106},(_,i)=>({...item(time,'Hiring Data Analyst\nLocation: Pune\npagetest\nExperience: 2 years'),
    postUrn:'urn:li:activity:'+String((BigInt(time)<<22n)+BigInt(i))}));
  await importFeed(data);
  const query={view:'filtered',course:'data-analyst',city:'Pune',exp:'2',hours:'1',search:'pagetest',filter:'No contact'};
  const first=await page(query);
  assert.equal(first.posts.length,50);
  assert.equal(first.total,106);
  assert.equal(first.counts['All posts'],106);
  assert.ok(first.courseCounts['data-analyst']>=106);
  assert.ok(first.cities.includes('Pune'));
  await importFeed([item(time+1,'Hiring Data Analyst\nLocation: Pune\npagetest\nExperience: 2 years')]);
  const next=await page({...query,after:first.cursor});
  const last=await page({...query,after:next.cursor});
  assert.equal(last.posts.length,6);
  assert.equal(last.cursor,null);
  const rows=[...first.posts,...next.posts,...last.posts];
  assert.equal(new Set(rows.map(p=>p.id)).size,106);
  const refresh=async(known)=> {
    const res=await fetch(base+'/refresh?'+new URLSearchParams(query),{
      method:'POST',headers:{authorization:'ADMIN','Content-Type':'application/json'},
      body:JSON.stringify({known:known.map(p=>p.stamp)}),
    });
    assert.equal(res.status,200);
    return res.json();
  };
  const updated=await refresh(rows);
  assert.equal(updated.order.length,107);
  assert.equal(updated.posts.length,1);
  assert.deepEqual(updated.order.slice(1),rows.map(p=>p.id));
  const known=[...updated.posts,...rows];
  assert.deepEqual((await refresh(known)).posts,[]);
  assert.equal((await put(rows[0],{action:'note',text:'Check follow-up'})).status,200);
  const changed=await refresh(known);
  assert.equal(changed.posts.length,1);
  assert.equal(changed.posts[0].notes.at(-1).text,'Check follow-up');
  const csv=await page({...query,export:'1'});
  assert.equal(csv.posts.length,107);
  assert.equal(csv.posts[0].text,undefined);
  assert.deepEqual(csv.posts.map(p=>p.id),updated.order);
  const pinned=await page({...query,filter:'Hottest',pin:rows[0].id});
  assert.equal(pinned.total,0);
  assert.equal(pinned.pinned.id,rows[0].id);
  assert.equal((await page({...query,view:'nonfiltered'})).total,0);
  for(const q of ['after=bad','view=invalid','filter=unknown','course=bad']){
    assert.equal((await fetch(base+'?'+q,{headers:{authorization:'ADMIN'}})).status,400);
  }
});

test('repeated contacts show earlier handoffs across views, even after removal, without duplicating outcomes',async()=>{
  const t=1700200000000;
  await importFeed([
    item(t,'Hiring Data Analyst\nOldSource\nPhone: +91 98765 41032\nReach@STAFF.test'),
    item(t+1000,'Hiring Data Analyst\nLocation: Pune\nRepeatTarget\nPhone: 9876541032\nreach@staff.test\nfresh@staff.test'),
    item(t+2000,'Hiring Data Analyst\nLocation: Pune\nRepeatTarget\nother@staff.test'),
  ]);
  const [source]=(await page({view:'nonfiltered',search:'OldSource'})).posts;
  const params={view:'filtered',search:'RepeatTarget'};
  const before=await page(params);
  assert.equal(before.posts.length,2);
  assert.ok(before.posts.every(p=>p.contacts.every(c=>!c.previousAssignments)));
  const phone={action:'outcome',field:'phone',value:'+91 98765 41032',student:'Student A'};
  const first=await (await put(source,{...phone,add:true})).json();
  const assignedAt=first.contacts[0].outcomes[0].assignedAt;
  const removed=await (await put(first,{...phone,remove:true})).json();
  const again=await (await put(removed,{...phone,add:true,student:'Student B'})).json();
  const saved=await (await put(again,{action:'outcome',field:'email',value:'REACH@staff.test',student:'Student C',add:true})).json();
  assert.ok(saved.contacts.every(c=>!c.previousAssignments));
  assert.equal((await put(saved,{action:'close'})).status,200);

  const refresh=await fetch(base+'/refresh?'+new URLSearchParams(params),{
    method:'POST',headers:{authorization:'ADMIN','Content-Type':'application/json'},
    body:JSON.stringify({known:before.posts.map(p=>p.stamp)}),
  });
  const delta=await refresh.json();
  assert.deepEqual(delta.counts,before.counts);
  assert.equal(delta.posts.length,1);
  const [repeat]=delta.posts;
  assert.equal(repeat.id,before.posts[1].id);
  assert.ok(repeat.contacts.every(c=>!c.outcomes.length));
  const history=repeat.contacts[0].previousAssignments;
  assert.deepEqual(history,[
    {student:'Student B',assignedAt:again.contacts[0].outcomes[0].assignedAt},
    {student:'Student A',assignedAt},
  ]);
  assert.deepEqual(repeat.contacts.find(c=>c.key==='reach@staff.test').previousAssignments,
    [{student:'Student C',assignedAt:saved.contacts[1].outcomes[0].assignedAt}]);
  assert.equal(repeat.contacts.find(c=>c.key==='fresh@staff.test').previousAssignments,undefined);
  const edited=await (await put(repeat,{action:'note',text:'Review contact'})).json();
  assert.deepEqual(edited.contacts,repeat.contacts);
  const outside=await page({view:'nonfiltered',search:'OldSource',pin:repeat.id});
  assert.deepEqual(outside.pinned.contacts,repeat.contacts);
  assert.ok(outside.posts[0].contacts.every(c=>!c.previousAssignments));

  await Lookup.create({_id:'other@staff.test',state:'found',phones:['+919876541032']});
  const [apollo]=(await page(params)).posts;
  assert.equal(apollo.contacts[0].source,'Apollo');
  assert.deepEqual(apollo.contacts[0].previousAssignments,history);
  assert.equal(apollo.contacts[1].previousAssignments,undefined);
});

test('Apollo periods follow IST midnight, Monday and inclusive custom dates',()=>{
  const now=Date.parse('2026-12-20T18:30:00Z'); // Monday in India
  const today=apolloRange({apolloPeriod:'today'},now);
  assert.equal(+today.start,now);
  assert.equal(+apolloRange({apolloPeriod:'yesterday'},now).end,now);
  assert.deepEqual(apolloRange({apolloPeriod:'week'},now),today);
  assert.equal(+apolloRange({apolloPeriod:'week'},now-1).start,now-7*86400000);
  assert.deepEqual(apolloRange({apolloPeriod:'custom',from:'2026-12-21',to:'2026-12-21'}),today);
  for (const from of ['2026-02-30','2026-12-22','bad']) {
    assert.throws(()=>apolloRange({apolloPeriod:'custom',from,to:'2026-12-21'}),{status:400});
  }
});

test('Apollo immediately resolves skipped and failed enrichments without scheduling new requests',async t=>{
  const key=config.apolloKey;
  t.after(()=>{config.apolloKey=key;delete app.locals.apolloFetch;});
  config.apolloKey='test-only-key';
  for (const status of ['skipped','not_attempted','failed']) {
    const email=status+'@nojob.test';
    await importFeed([item(1700250000000+status.length,'Hiring Data Analyst\n'+email)]);
    const [post]=(await page({search:email})).posts;
    let calls=0;
    app.locals.apolloFetch=async()=>{
      calls++;
      return Response.json({person:{},request_id_str:'734',phone_enrichment:{status}});
    };
    const failed=status==='failed';
    const result=await lookup(post,email);
    assert.equal((await result.json()).state,failed?'failed':'missing');
    const contact=(await page({search:email})).posts[0].contacts[0];
    assert.equal(contact.lookupReason,failed?'enrichment':'skipped');
    assert.equal((await Lookup.findById(email)).nextPollAt,undefined);
    await lookup(post,email);
    assert.equal(calls,1);
  }
});

test('Apollo records actionable failures without retaining provider messages or callback secrets',async()=>{
  for (const [http,code,reason] of [
    [401,'INVALID_API_KEY','auth'],[403,'FORBIDDEN','permission'],[403,'INSUFFICIENT_CREDITS','credits'],
    [400,'BAD_PARAMETER','invalid-request'],[429,'RATE_LIMIT','rate-limit'],[503,'','unavailable'],
    [200,'','invalid-response'],[200,'PHONE.CREDITS_EXHAUSTED','credits'],
  ]) {
    const email=reason+'-'+http+'@errors.test';
    const fetchError=async()=>code
      ? Response.json({error_details:{code,message:'private URL and key'}},{status:http})
      : new Response('private URL and key',{status:http});
    await requestPhone(email,fetchError);
    const result=await Lookup.findById(email).lean();
    assert.equal(result.state,'failed');
    assert.equal(result.reason,reason);
    assert.equal(result.httpStatus,http);
    assert.ok(!JSON.stringify(result).includes('private URL'));
  }
});

test('A lost Apollo acknowledgement still allows a verified callback, until a manual retry replaces it',async()=>{
  const hooks=[];
  const lost=async(url,opts)=>{
    hooks.push(new URL(JSON.parse(opts.body).webhook_url).pathname);
    throw new DOMException('timeout','TimeoutError');
  };
  const deliver=(hook,email)=>fetch(new URL(hook,base),{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({people:[{email,phone_numbers:[{type_cd:'mobile',status_cd:'valid_number',sanitized_number:'+12025550129'}]}]})});
  const email='delayed@errors.test';
  await requestPhone(email,lost);
  assert.equal((await Lookup.findById(email)).reason,'request-timeout');
  assert.equal((await deliver(hooks[0],email)).status,200);
  const result=await Lookup.findById(email);
  assert.equal(result.state,'found');
  assert.equal(result.reason,null);
  assert.equal(result.digest,undefined);
  assert.equal((await deliver(hooks[0],email)).status,404);
  const retry='replaced@errors.test';
  await requestPhone(retry,lost);
  await requestPhone(retry,lost,(await Lookup.findById(retry)).updatedAt);
  assert.equal((await deliver(hooks[1],retry)).status,404);
  assert.equal((await deliver(hooks[2],retry)).status,200);
});

test('Apollo webhook validation failures switch to polling only on an explicit retry',async t=>{
  const key=config.apolloKey;
  t.after(()=>{config.apolloKey=key;});
  config.apolloKey='test-only-key';
  const email='invalidcallback@errors.test';
  const requests=[];
  const start=async(url,opts)=>{
    requests.push(JSON.parse(opts.body));
    if (requests.length===1) return Response.json({error_details:{code:'SEARCH.VALIDATION.WEBHOOK_URL_REQUIRED'}},{status:400});
    return Response.json({person:{},phone_enrichment:{status:'pending'},request_id_str:'789'});
  };
  await requestPhone(email,start);
  const rejected=await Lookup.findById(email);
  assert.equal(rejected.reason,'webhook');
  assert.equal(requests.length,1);
  await Promise.all([requestPhone(email,start,rejected.updatedAt),requestPhone(email,start,rejected.updatedAt)]);
  assert.equal(requests.length,2);
  assert.equal(requests[1].poll_only,true);
  assert.equal(requests[1].webhook_url,undefined);
  await Lookup.updateOne({_id:email},{nextPollAt:new Date(0)});
  await checkApolloLookups(async(url,opts)=>{
    assert.equal(opts.method,'GET');
    assert.ok(url.endsWith('/789'));
    return Response.json({webhook_result:{people:[{email,phone_numbers:[
      {type_cd:'mobile',status_cd:'valid_number',sanitized_number:'+12025550121'},
    ]}]}});
  });
  const result=await Lookup.findById(email);
  assert.equal(result.state,'found');
  assert.deepEqual(result.phones.toObject(),['+12025550121']);
  assert.equal(result.httpStatus,null);
});

test('Apollo polls a shared pending request once, respects retry hints and accepts only verified phone results',async t=>{
  const key=config.apolloKey;
  t.after(()=>{config.apolloKey=key;});
  config.apolloKey='test-only-key';
  const email='waiting@result.test';
  await importFeed([item(1700250100000,'Hiring Data Analyst\n'+email)]);
  const id='-8123456789101234567';
  let hook,paid=0;
  const start=async(url,opts)=>{
    paid++;
    hook=new URL(JSON.parse(opts.body).webhook_url).pathname;
    return Response.json({person:{},request_id_str:id,phone_enrichment:{status:'pending',request_id:'123'}});
  };
  await Promise.all([requestPhone(email,start),requestPhone(email,start)]);
  const original=await Lookup.findById(email).lean();
  assert.equal(original.requestId,id);
  assert.ok(original.nextPollAt-original.requestedAt>=10000);
  const contact=(await page({search:email})).posts[0].contacts[0];
  assert.equal(contact.lookupStartedAt,original.requestedAt.toISOString());
  assert.equal(contact.lookup,'pending');
  assert.ok(!JSON.stringify(contact).includes(id));
  const due=()=>Lookup.updateOne({_id:email},{nextPollAt:new Date(0)},{timestamps:false});
  await due();
  const reads=[];
  const pending=async(url,opts)=>{
    reads.push([url,opts.method]);
    return Response.json({error_details:{code:'WEBHOOK_RESULT.NOT_FOUND.RESULT_PENDING',
      suggestions:[{retry_after_seconds:45}]}},{status:404});
  };
  const before=Date.now();
  await Promise.all([checkApolloLookups(pending),checkApolloLookups(pending)]);
  const waiting=await Lookup.findById(email).lean();
  assert.ok(+waiting.nextPollAt>=before+45000);
  assert.deepEqual(waiting.updatedAt,original.updatedAt);
  await checkApolloLookups(pending);
  assert.deepEqual(reads,[['https://api.apollo.io/api/v1/webhook_result/'+id,'GET']]);
  await due();
  await checkApolloLookups(async()=>Response.json({webhook_result:{people:[{email,phone_numbers:[
    {type_cd:'mobile',sanitized_number:'+12025550173',status_cd:'valid_number'},
    {type_cd:'corporate',sanitized_number:'+12025550174',status_cd:'valid_number'},
  ]}]}}));
  const done=await Lookup.findById(email).lean();
  assert.equal(done.state,'found');
  assert.deepEqual(done.phones,['+12025550173']);
  assert.ok(done.extractedAt);
  assert.equal(done.nextPollAt,undefined);
  assert.equal(done.requestId,undefined);
  const late=await fetch(new URL(hook,base),{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({status:'failed'})});
  assert.equal(late.status,404);
  assert.equal((await Lookup.findById(email)).state,'found');
  assert.equal(paid,1);
});

test('Apollo webhook wins during polling, and unavailable status reads never initiate a paid retry',async t=>{
  const key=config.apolloKey;
  t.after(()=>{config.apolloKey=key;});
  config.apolloKey='test-only-key';
  let hook,paid=0;
  const start=async(url,opts)=>{
    hook=new URL(JSON.parse(opts.body).webhook_url).pathname;
    return Response.json({person:{},request_id_str:String(++paid),phone_enrichment:{status:'pending'}});
  };
  const due=async email=>{
    await requestPhone(email,start);
    await Lookup.updateOne({_id:email},{nextPollAt:new Date(0)});
  };
  const email='race@result.test';
  await due(email);
  let callback;
  await checkApolloLookups(async()=>{
    callback=await fetch(new URL(hook,base),{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({people:[{email,phone_numbers:[
        {type_cd:'work_direct',sanitized_number:'+12025550175',status_cd:'valid_number'},
      ]}]})});
    return Response.json({webhook_result:{status:'failed'}});
  });
  assert.equal(callback.status,200);
  assert.equal((await Lookup.findById(email)).state,'found');
  const denied='denied@result.test';
  await due(denied);
  await checkApolloLookups(async()=>new Response(null,{status:403}));
  const pending=await Lookup.findById(denied);
  assert.equal(pending.state,'pending');
  assert.ok(pending.digest);
  assert.equal(pending.nextPollAt,undefined);
  await Lookup.updateOne({_id:denied},{expires:new Date(0)});
  await checkApolloLookups(start);
  const timedOut=await Lookup.findById(denied);
  assert.equal(timedOut.state,'failed');
  assert.equal(timedOut.reason,'timeout');
  assert.equal(paid,2);
});

test('only the winning retry receives credit and callbacks cannot replace that user',async()=>{
  const email='retry@request.test';
  const first={name:'First',email:'first@staff.test',userId:'first'};
  const retry={name:'Retry',email:'Retry@staff.test',userId:'retry'};
  let hook;
  const accept=async(url,options)=>{
    hook=new URL(JSON.parse(options.body).webhook_url).pathname;
    return Response.json({person:{}});
  };
  await requestPhone(email,async()=>new Response(null,{status:429}),null,first);
  const failed=await Lookup.findById(email).lean();
  assert.equal(failed.state,'failed');
  await requestPhone(email,accept,failed.updatedAt,retry);
  await requestPhone(email,accept,failed.updatedAt,first);
  const response=await fetch(new URL(hook,base),{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({requestedBy:first,people:[{email,phone_numbers:[
      {type_cd:'mobile',status_cd:'valid_number',sanitized_number:'+919855553012'},
    ]}]})});
  assert.equal(response.status,200);
  const result=await Lookup.findById(email).lean();
  assert.equal(result.state,'found');
  assert.equal(result.requestedBy.userId,retry.userId);
  assert.equal(result.requestedBy.email,'retry@staff.test');
});

test('Apollo report counts distinct phones by requester over all pages and filters by extraction date',async()=>{
  const t=1700300000000;
  const post=(i,emails)=>item(t+i,'Hiring Data Analyst\nLocation: Pune\nApolloAudit\n'+emails);
  await importFeed([...Array.from({length:51},(_,i)=>post(i,'shared@audit.test')),
    post(51,'shared@audit.test late@audit.test other@audit.test'),post(52,'old@audit.test'),
    post(53,'empty@audit.test'),post(54,'shared@audit.test\nPhone: 8765432109')]);
  const a={name:'Staff A',email:'a@staff.test'};
  const b={name:'Staff B',email:'b@staff.test'};
  const first='+919876541200', second='+919876541201',third='+919876541202';
  const start=new Date('2026-12-20T18:30:00Z'), next=new Date('2026-12-21T18:30:00Z');
  await Lookup.create([
    {_id:'shared@audit.test',state:'found',requestedBy:a,phones:[first,second],extractedAt:start},
    {_id:'other@audit.test',state:'found',requestedBy:b,phones:[first],extractedAt:new Date(+next-1)},
    {_id:'late@audit.test',state:'found',requestedBy:a,phones:[third],extractedAt:next},
    {_id:'empty@audit.test',state:'missing',requestedBy:a,phones:[]},
  ]);
  await Lookup.collection.insertOne({_id:'old@audit.test',state:'found',phones:[third],updatedAt:start});
  const q={filter:'Apollo phones',view:'filtered',search:'ApolloAudit',apolloPeriod:'custom',from:'2026-12-21',to:'2026-12-21'};
  const result=await page(q);
  assert.equal(result.posts.length,50);
  assert.equal(result.total,53);
  assert.equal(result.counts['Apollo phones'],53);
  assert.equal(result.apolloSummary.unique,3);
  assert.deepEqual(result.apolloSummary.users.map(u=>[u.email,u.count]),[[a.email,2],['',1],[b.email,1]]);
  const legacy=result.posts[0].contacts[0].extractions[0];
  assert.equal(legacy.estimated,true);
  assert.equal(legacy.by,null);
  const mixed=result.posts[1].contacts.filter(c=>c.source==='Apollo');
  assert.equal(mixed.length,2);
  assert.deepEqual(mixed.find(c=>c.value===first).extractions.map(e=>e.by.email).sort(),[a.email,b.email]);
  assert.equal((await page({...q,after:result.cursor})).posts.length,3);
  const later=await page({...q,from:'2026-12-22',to:'2026-12-22'});
  assert.equal(later.total,1);
  assert.deepEqual(later.apolloSummary.users,[{...a,count:1}]);
  assert.deepEqual(later.posts[0].contacts.filter(c=>c.source==='Apollo').map(c=>c.value),[third]);
  assert.equal((await page({...q,export:'1'})).posts.length,53);
  assert.equal((await page({...q,view:'nonfiltered'})).apolloSummary.unique,0);
  assert.equal((await page({...q,to:'2026-12-22'})).apolloSummary.users[0].count,3);
});
