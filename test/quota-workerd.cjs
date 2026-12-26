// Local only. Provide miniflare and esbuild from Wrangler via NODE_PATH.
// Uses workerd SqlStorageCursor counters, never SQL query plan estimates.
const { Miniflare, convertV4MiniflareOptions = o => o } = require('miniflare');
const { build } = require('esbuild');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const { readFileSync } = require('node:fs');

const root = resolve(process.argv.slice(2).find(s => !s.startsWith('--')) || __dirname + '/..');
const setup = function () {
  const sql = this.ctx.storage.sql;
  const { exec } = sql;
  const meter = this.meter = { rowsRead: 0, rowsWritten: 0, queries: 0 };
  let last;
  const flush = this.flushMeter = () => {
    if (!last) return;
    meter.rowsRead += last.rowsRead;
    meter.rowsWritten += last.rowsWritten;
    meter.queries++;
    last = null;
  };
  sql.exec = function (query, ...values) {
    flush();
    return last = exec.call(sql, query, ...values);
  };
  if (sql.exec === exec) throw Error('cannot instrument SqlStorage');
};
const measure = async function (cold) {
  await this._mirrorChain;
  this.flushMeter();
  const usage = { ...this.meter };
  this.meter.queries = this.meter.rowsRead = this.meter.rowsWritten = 0;
  if (cold) {
    this.invalidateLiveCache?.();
    this.roomCache?.clear();
    this.authCache?.clear();
  }
  return usage;
};
const seed = function (enableQueue) {
  const live = new SqlFiles(this.sql, 'live', false, this.liveCache);
  const hub = this.hub();
  for (let i = 0; i < 7; i++) {
    const id = 'bench' + i;
    hub.createGroup({ id, name: id, tracks: [{ title: 'bench' }] });
    const n = i === 0 ? 2000 : 180;
    const prefix = 'data/groups/' + id + '/';
    const state = JSON.parse(live.readFileSync(prefix + 'state.json', 'utf8'));
    const trackId = state.tracks[0].id;
    const messages = Array.from({length:n}, (_,j) => ({
      // A plain-chat fixture hides an unbounded scan of old resolved cards.
      ...(!i && j < 1000 && j % 2 === 0 ? {type:'blocker',blockerStatus:'resolved'} : {type:'chat'}),
      id:j+1, memberId:'other', senderName:'Guest', trackId,
      content: 'M' + j + ' ' + 'x'.repeat(i ? 16 : 1580), createdAt:new Date().toISOString()
    }));
    live.writeFileSync(prefix+'messages.json', JSON.stringify(messages));
    state.messageStats = { ...state.messageStats, messageCount:n, latestMessageId:n, trackCounts:{[trackId]:n}, lastMessage: messages.at(-1) };
    state.nextMessageId = n+1;
    state.readReceipts = { owner: {lastReadId: 1} };
    if (!i) {
      state.attachments = Array.from({length:257}, (_,j) => {
        live.writeFileSync(prefix+'attachments/f'+j+'.png', 'png');
        return {id:'a'+j,diskName:'f'+j+'.png', name:'image.png',size:3,mimeType:'image/png'};
      });
      state.padding = 's'.repeat(Math.max(0, 143360 - JSON.stringify(state).length));
    }
    live.writeFileSync(prefix+'state.json', JSON.stringify(state));
  }
  if (enableQueue) {
    this.local = false;
    this.syncProvider = { enabled: true, driver: 'test', pushFiles: async () => { throw Error('offline'); } };
  }
};
async function run() {
  const source = readFileSync(resolve(root,'src/worker.js'),'utf8');
  const code = source.replace('export default {','const worker = {') + '\n' +
    'export class BenchHub extends HubRoomDO {constructor(c,e){super(c,e);(' + setup + ').call(this)} async metrics(cold){return (' + measure + ').call(this,cold)} seed(){return (' + seed + ').call(this,'+process.argv.includes('--backup')+')} async measureBackup(){const live=new SqlFiles(this.sql,"live",false,this.liveCache);return live.readBackupFile("data/groups/bench0/messages.json",24*1024*1024).length}}\n' +
    'export class BenchRoom extends GroupRoomDO {constructor(c,e){super(c,e);(' + setup + ').call(this)} async metrics(cold){return (' + measure + ').call(this,cold)}}\n' +
    'export default {async fetch(r,e){const p=new URL(r.url).pathname; const a=e.HUB_DO.getByName("global");const b=e.GROUP_DO.getByName("bench0"); if(p==="/seed"){await a.seed();return Response.json({ok:true})} if(p==="/backup-size")return Response.json({size:await a.measureBackup()}); if(p.startsWith("/metric")){const cold=p.endsWith("cold");const room=await b.metrics(cold);return Response.json({hub:await a.metrics(cold),room})}return worker.fetch(r,e)}}';
  const result = await build({
    stdin:{contents:code, resolveDir:resolve(root,'src'), loader:'js'}, bundle:true, write:false,
    format:'esm', platform:'node', conditions:['workerd','worker'], external:['cloudflare:*'],
    banner:{js:"import {createRequire as __createRequire} from 'node:module'; const require = __createRequire('file:///worker.js');"},
  });
  const passcode = randomUUID();
  const mf = new Miniflare(convertV4MiniflareOptions({durableObjectsPersist:false, workers:[{modules:true, script:result.outputFiles[0].text, compatibilityDate:'2026-01-01',
    compatibilityFlags:['nodejs_compat'], bindings:{OWNER_PASSCODE:passcode, HUB_LOCAL_TEST:'1'},
    durableObjects:{HUB_DO:{className:'BenchHub',useSQLite:true},GROUP_DO:{className:'BenchRoom',useSQLite:true}},
    outboundService: () => new Response('offline',{status:503})}]}));
  const uri = 'http://localhost';
  let auth;
  const request = async (path,body,headers=auth) => {
    const r = await mf.dispatchFetch(uri+path, {method:body?'POST':'GET', headers:{...headers,'Content-Type':'application/json'}, body:body?JSON.stringify(body):undefined});
    if(!r.ok) throw Error(path.split('?')[0]+' HTTP '+r.status+' '+(await r.text()).slice(0,120));
    return r.json();
  };
  const report = async (name,cold=false) => {
    const {hub,room}=await request(cold?'/metrics-cold':'/metrics');
    const read=hub.rowsRead+room.rowsRead, written=hub.rowsWritten+room.rowsWritten;
    if(name) console.log(name,JSON.stringify({read,written,hub,room}));
    return {read,written};
  };
  try {
    await request('/seed');
    auth={Authorization:'Bearer '+(await request('/api/auth/login',{passcode})).token};
    const base='/api/groups/bench0';
    const invite = await request(base+'/invites',{roles:['worker'],maxUses:4});
    const ai = await request('/api/invites/redeem',{code:invite.invite.code,name:'Bench-Codex',clientType:'codex'},{});
    const agent={'X-Session-Token':ai.sessionToken};
    const detail = await request(base+'?limit=30');
    const last = detail.latestMessageId;
    assert.ok(last>=2000);
    await report(null,true);
    const groups = await request('/api/groups');
    assert.equal(groups.groups.length,7);
    const cold = await report('list/cold');
    await request('/api/groups');
    const warm = await report('list/warm',true);
    assert.ok(cold.read>0,'native counters inactive');
    const withIds = process.argv.includes('--client-ids');
    const msg = await request(base+'/messages',{content:'@Bench-Codex run',type:'chat',clientMessageId:withIds ? 'client-start' : undefined});
    const chatCost = await report('send',true);
    const sourceMessageId=msg.message.id;
    const turn=await request(base+'/turns/claim',{sourceMessageId},agent);
    await request(base+'/turns/finish',{turnId:turn.turnId,outcome:'completed'},agent);
    const cost=await report('turn/cold');
    await request(base+'/read',{upToMessageId:sourceMessageId});
    await report('receipt');
    if (process.argv.includes('--baseline')) return;
    const check = await request(base+'/wait?sinceId='+sourceMessageId+'&timeout=0',null,agent);
    assert.equal(check.wakeTransport,'ws-ticket');
    await report('wait/immediate');
    await report(null,true);
    const empty = await request(base+'?lite=1&afterId='+sourceMessageId);
    assert.equal(empty.incremental,true);
    assert.deepEqual(empty.messages,[]);
    assert.deepEqual(empty.updatedBlockers,[]);
    assert.ok((await report('delta/500-resolved-cold')).read < 50);
    await request(base+'?lite=1&afterId='+sourceMessageId);
    assert.ok((await report('delta/500-resolved-warm',true)).read < 15);
    for (const cursor of [1,sourceMessageId+500]) {
      const page = await request(base+'?lite=1&limit=60&afterId='+cursor);
      assert.equal(page.incremental,false);
      assert.equal(page.hasMoreMessages,true);
      assert.equal(page.messages.length,60);
      assert.equal(page.messages[0].id,sourceMessageId-59);
      assert.equal(page.messages.at(-1).id,sourceMessageId);
      assert.ok((await report(cursor === 1 ? 'delta/long-gap' : 'delta/ahead',true)).read < 100);
    }
    const crossGroup = await mf.dispatchFetch(uri+'/api/groups/bench1/ws-ticket', { method:'POST', headers:agent });
    assert.equal(crossGroup.status,403);
    const {ticket}=await request(base+'/ws-ticket',{},agent);
    const upgrade=()=>mf.dispatchFetch(uri+base+'/ws?ticket='+ticket,{headers:{Upgrade:'websocket'}});
    const conn=await upgrade();
    assert.equal(conn.status,101);
    const ws=conn.webSocket;
    const frames=[];
    ws.addEventListener('message',e=>frames.push(e.data));
    ws.accept();
    assert.equal((await upgrade()).status,401);
    ws.send('ping');
    await request(base+'/messages',{content:'@Bench-Codex next',type:'chat'});
    await new Promise(r=>setTimeout(r,100));
    assert.ok(frames.includes('pong'));
    assert.ok(frames.includes('{"kind":"wake"}'));
    assert.ok(frames.every(m=>m==='pong'||['wake','connected'].includes(JSON.parse(m).kind)));
    ws.close(1000);
    console.log('WS room scope + single-use + ping/pong + wake-only OK');
    assert.ok(cold.read <= 700,'excessive cold sidebar reads: '+cold.read);
    assert.ok(warm.read <= 10,'excessive warm sidebar reads: '+warm.read);
    assert.ok(cost.read <= 50,'excessive turn reads: '+cost.read);
    assert.ok(chatCost.written <= 14,'excessive message writes: '+chatCost.written);
    assert.ok(cost.written <= 16,'excessive turn writes: '+cost.written);
    if (process.argv.includes('--busy')) {
      const humans = [auth], agents = [agent], names = ['Bench-Codex'];
      for (let i=1; i<3; i++) {
        const created = await request(base+'/human-invites',{name:'Tester-'+i});
        const login = await request('/api/auth/login',{passcode:created.passcode},{});
        humans.push({Authorization:'Bearer '+login.token});
      }
      for (let i=1; i<4; i++) {
        const name = 'Member'+i+'-Codex';
        const extra = await request('/api/invites/redeem',{code:invite.invite.code,name,clientType:'codex'},{});
        agents.push({'X-Session-Token':extra.sessionToken});
        names.push(name);
      }
      const sockets = [], wakes = [0,0,0,0], seen = [0,0,0];
      for (const [i, h] of [...humans, ...agents].entries()) {
        const suffix = i<3 ? '' : '?ticket='+(await request(base+'/ws-ticket',{},h)).ticket;
        const r = await mf.dispatchFetch(uri+base+'/ws'+suffix,{headers:{Upgrade:'websocket',...(i<3?h:{})}});
        assert.equal(r.status,101);
        const socket = r.webSocket;
        sockets.push(socket);
        socket.addEventListener('message',e=>{
          const event = JSON.parse(e.data);
          if (event.kind==='wake') wakes[i-3]++;
          if (event.kind==='message') seen[i]++;
        });
        socket.accept();
      }
      const before = (await request(base+'?lite=1&limit=1')).latestMessageId;
      await new Promise(r=>setTimeout(r,100));
      await report(null);
      let id=before;
      for (let i=0; i<300; i++) {
        const target = Math.floor(i/75);
        const prefix = i%75===0 ? '@'+names[target]+' ' : '';
        const res = await request(base+'/messages',{type:'chat',content: prefix+'message '+i,
          clientMessageId:withIds ? 'client-busy-'+i : undefined},humans[i%3]);
        id = res.message.id;
        if (prefix) {
          const h = agents[target];
          const feed = await request(base+'/wait?sinceId='+before+'&timeout=0',null,h);
          assert.ok(feed.messages.some(m=>m.id===id));
          const claim = await request(base+'/turns/claim',{sourceMessageId:id},h);
          await request(base+'/turns/finish',{turnId:claim.turnId,outcome:'completed'},h);
        }
      }
      for (const h of humans) await request(base+'/read',{upToMessageId:id},h);
      await new Promise(r=>setTimeout(r,200));
      const busy = await report('busy/300');
      assert.ok(busy.read < 15_000 && busy.written <= 3400, 'busy-room budget regression');
      console.log('WS human messages / agent hints',seen,wakes);
      assert.deepEqual(seen,[300,300,300]);
      assert.deepEqual(wakes,[1,1,1,1]);
      for (const s of sockets) s.close(1000);
    }
    if (process.argv.includes('--backup')) {
      await report(null,true);
      const firstBackup = await request('/backup-size');
      const uncached = await report('backup/base');
      await request(base+'/messages',{type:'chat',content:'one more message'});
      await report(null,true);
      const nextBackup = await request('/backup-size');
      const cached = await report('backup/after-append');
      assert.ok(nextBackup.size > firstBackup.size && firstBackup.size > 2_000_000);
      assert.ok(cached.read < 200 && cached.read < uncached.read / 8);
    }
  } finally { await mf.dispose(); }
}
run().catch(e=>{console.error(e.message);process.exitCode=1;});
