import { WebSocketServer, WebSocket } from 'ws';
import { can } from './config/access.js';
import { HotPost } from './hotFeed.js';
import { Lookup } from './hotApollo.js';

// Only send session tokens in the first message, never in URLs or logs.
export function attachHotFeed(server, app) {
  const wss = new WebSocketServer({server,path:'/api/hot-feed/live',maxPayload:8192});
  function send(ws, message) {
    if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount>1024*1024) return ws.terminate();
    ws.send(JSON.stringify(message));
  }
  function broadcast(message) {
    for (const ws of wss.clients) if (ws.person) send(ws,message);
  }
  function presence() {
    const active = [...wss.clients].filter(ws=>ws.person && ws.post);
    for (const ws of wss.clients) if (ws.person) {
      send(ws,{type:'presence',rows:active.filter(other=>other.person.userId!==ws.person.userId)
        .map(other=>({id:other.post,name:other.person.name || other.person.email.split('@')[0]}))});
    }
  }
  app.locals.feedChanged = post => broadcast({type:'post',post});
  wss.on('connection', ws=>{
    ws.alive=true;
    const deadline=setTimeout(()=>ws.terminate(),10000);
    ws.on('error',()=>ws.terminate());
    ws.on('pong',()=>{ws.alive=true;});
    ws.on('close',()=>{clearTimeout(deadline); if(ws.post) presence();});
    ws.on('message',async raw=>{
      try {
        const data=JSON.parse(raw.toString());
        if (!ws.person) {
          if (ws.authenticating || typeof data.token!=='string' || !data.token) return ws.close(1008);
          ws.authenticating=true;
          const person=await app.locals.identify({headers:{authorization:'Bearer '+data.token}});
          if (!can(person.role,'hot-feed')) return ws.close(1008);
          if (ws.readyState!==WebSocket.OPEN) return;
          clearTimeout(deadline);
          ws.person=person;
          ws.since=Date.now();
          send(ws,{type:'ready'});
          presence();
          return;
        }
        if (data.post!==null && !/^[a-f0-9]{24}$/.test(data.post)) return;
        ws.lastActive=Date.now();
        if (ws.post!==data.post) { ws.post=data.post; presence(); }
      } catch { ws.close(1008); }
    });
  });
  // Outside imports and Apollo webhooks can come from a different process.
  let stamp='', checking=false;
  const check=setInterval(async()=>{
    if (!wss.clients.size || checking) return;
    checking=true;
    try {
      const latest=await Promise.all([HotPost,Lookup].map(m=>m.findOne({},'updatedAt').sort({updatedAt:-1}).lean()));
      const next=latest.map(r=>r?.updatedAt?.getTime()).join('/');
      // A newly connected tab is already loading its first page. The initial
      // timestamp is a baseline unless something changed during that load.
      if (stamp!==next) {
        const changed=Math.max(...latest.map(r=>r?.updatedAt?.getTime()??0));
        for (const ws of wss.clients) if (ws.person && (stamp || changed>=ws.since)) {
          send(ws,{type:'refresh'});
        }
      }
      stamp=next;
    } catch { /* HTTP refresh also runs when the socket is unavailable. */ }
    finally {checking=false;}
  },4000);
  const timer=setInterval(()=>{
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      if (Date.now()-ws.since>240000) { ws.close(1000); continue; }
      if (ws.post && Date.now()-ws.lastActive>55000) { ws.post=null; presence(); }
      ws.alive=false;
      ws.ping();
    }
  },20000);
  server.on('close',()=>{clearInterval(timer);clearInterval(check);});
  return wss;
}
