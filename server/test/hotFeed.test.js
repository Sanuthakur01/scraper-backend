import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server-core';
import { WebSocket } from 'ws';
import { attachHotFeed } from '../src/hotSocket.js';
import { connectDb, disconnectDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { HotPost, fromLinkedIn, importFeed, ensureFeedIndex } from '../src/hotFeed.js';
import { requestPhone, Lookup } from '../src/hotApollo.js';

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

test('derived field backfill is idempotent and preserves dates, versions and edits',async()=>{
  const original=await HotPost.findOne().lean();
  await HotPost.collection.updateOne({_id:original._id},{$unset:{feedIndex:1}});
  assert.equal(await ensureFeedIndex(),1);
  assert.equal(await ensureFeedIndex(),0);
  assert.deepEqual(await HotPost.findById(original._id).lean(),original);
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
