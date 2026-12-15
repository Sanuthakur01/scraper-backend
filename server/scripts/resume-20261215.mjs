import { ApifyClient } from 'apify-client';
import { config } from '../src/config.js';
import { SOURCES } from '../src/config/sources.js';
import { connectDb, disconnectDb } from '../src/db.js';
import { collect, perSearch } from '../src/collector/collect.js';
import { createApifyFetcher } from '../src/collector/apify.js';
import { createScraperFeedFetcher } from '../src/collector/scraperFeed.js';
import { createDetailsFetcher, enrichNaukriDetails } from '../src/collector/naukriDetails.js';
const client = new ApifyClient({token:config.apifyToken});
const cache = new Map();
for (const source of SOURCES.filter(s=>s.via==='apify')) {
 const {items}=await client.actor(source.actorId).runs().list({limit:100,desc:true});
 for(const r of items.filter(r=>new Date(r.startedAt)>=new Date('2026-12-15T05:27:00Z'))) {
  const input=await client.keyValueStore(r.defaultKeyValueStoreId).getRecord('INPUT');
  const term=input?.value?.keywords ?? input?.value?.title;
  if(term && !cache.has(source.platform+':'+term)) cache.set(source.platform+':'+term,r);
 }
}
console.log('Recoverable paid searches: '+cache.size);
const fresh=createApifyFetcher(config.apifyToken);
const paid=perSearch(async(source,input)=>{
 const key=source.platform+':'+(input.keywords??input.title);
 let r=cache.get(key);
 if(!r) return fresh(source.actorId,input);
 if(['READY','RUNNING'].includes(r.status)) r=await client.run(r.id).waitForFinish({waitSecs:1800});
 if(r.status!=='SUCCEEDED') throw new Error('Existing run '+r.id+': '+r.status);
 const {items}=await client.dataset(r.defaultDatasetId).listItems({clean:true});
 return {runId:r.id,items};
},config.apifyConcurrency,{retries:0});
const scraper=createScraperFeedFetcher(config.scraper);
try {
 await connectDb();
 const run=await collect({lookbackDays:1,fetchSearches:(s,i)=>s.via==='apify'?paid(s,i):scraper(s,i)});
 console.log('COLLECTION_RESULT '+JSON.stringify({id:run._id,status:run.status,totals:run.totals}));
 if(config.naukriDetails.enabled) await enrichNaukriDetails({fetchDetails:createDetailsFetcher({...config.scraper,delaySeconds:config.naukriDetails.delaySeconds}),limit:config.naukriDetails.limit,days:config.naukriDetails.days,runId:run._id});
} finally {await disconnectDb();}
