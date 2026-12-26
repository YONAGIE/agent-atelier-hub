// Isolated SQLite and fetch bindings only. Nothing leaves the process.
const assert = require('node:assert/strict');
const { Miniflare, convertV4MiniflareOptions = x => x } = require('miniflare');
const { build } = require('esbuild');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { createHash } = require('node:crypto');

function memoryProvider() {
  return {
    enabled: true, driver: 'test',
    async inspect() { return (await fetch('https://fixture.invalid/index')).json(); },
    async readFile(_sha, path) {
      const r = await fetch('https://fixture.invalid/' + path);
      if (!r.ok) throw Error('missing part');
      return new Uint8Array(await r.arrayBuffer());
    },
    async pushFiles(batch) {
      let total = 0;
      for (const { path, bytes } of batch) {
        total += bytes?.length || 0;
        if (total > 24 * 1024 * 1024 || batch.length > 12) throw Error('invalid batch');
        const r = await fetch('https://fixture.invalid/' + path, { method: bytes ? 'PUT' : 'DELETE', body: bytes });
        if (!r.ok) throw Error('simulated network interruption');
      }
      return { changed: batch.length };
    }
  };
}

async function operation(action) {
  this.local = false;
  this.syncProvider = memoryProvider();
  const gid = 'large';
  if (action === 'seed') {
    await this.run(h => h.createGroup({id:gid, name:'Synthetic large room'}));
    return this.push();
  }
  if (action.startsWith('add-')) {
    const start = Number(action.slice(4));
    const upsertedMessages = Array.from({ length: 100 }, (_,i) => ({
      id: start+i, content:'message '+(start+i)+' 中文 '+ '汉'.repeat(6000), memberId:'owner', type:'chat'
    }));
    const state = this.hub().getGroupCoreReadOnly(gid).state;
    state.messageStats = {messageCount:start+99, latestMessageId:start+99, lastMessage:upsertedMessages.at(-1)};
    return this.mirrorGroupDelta(gid, { upsertedMessages, stateJson: JSON.stringify(state) });
  }
  if (action === 'push') return this.push();
  if (action === 'pull') return this.pull();
  throw Error('unknown action');
}

async function main() {
  const root = resolve(__dirname,'..');
  const code = readFileSync(resolve(root,'src/worker.js'),'utf8').replace('export default {','const worker = {')
    + '\n' + memoryProvider.toString() + '\nexport class TestHub extends HubRoomDO {async act(action){return ('
    + operation.toString() + ').call(this,action)}}\n'
    + 'export class TestRoom extends GroupRoomDO {async latest(){return this.run(h=>h.getGroupMessageById("large",2000).content.length)}}\n'
    + 'export default {async fetch(r,e){const p=new URL(r.url).pathname.slice(1);return Response.json(p==="latest"?await e.GROUP_DO.getByName("large").latest():await e.HUB_DO.getByName("global").act(p))}}';
  const result = await build({
    stdin:{contents:code, resolveDir:resolve(root,'src'), loader:'js'}, bundle:true, write:false,
    format:'esm', platform:'node', conditions:['workerd','worker'], external:['cloudflare:*'],
    banner:{js:"import {createRequire as __createRequire} from 'node:module'; const require = __createRequire('file:///worker.js');"},
  });
  const files = new Map();
  const mf = new Miniflare(convertV4MiniflareOptions({ durableObjectsPersist:false, workers:[{
    modules:true, script:result.outputFiles[0].text, compatibilityDate:'2026-01-01',
    compatibilityFlags:['nodejs_compat'], bindings:{ HUB_LOCAL_TEST:'1' },
    durableObjects:{HUB_DO:{className:'TestHub',useSQLite:true},GROUP_DO:{className:'TestRoom',useSQLite:true}},
    outboundService:async request => {
      const url = new URL(request.url);
      assert.equal(url.host,'fixture.invalid');
      const key = url.pathname.slice(1);
      if (key === 'index') return Response.json({hasData:true,files:[...files].map(([path,b]) => ({
        path, size:b.length, sha:createHash('sha256').update(b).digest('hex')
      }))});
      if (request.method === 'PUT') files.set(key,Buffer.from(await request.arrayBuffer()));
      else if (request.method === 'DELETE') files.delete(key);
      else return files.has(key) ? new Response(files.get(key)) : new Response('',{status:404});
      return new Response('ok');
    }
  }]}));
  const call = async action => {
    const r = await mf.dispatchFetch('http://localhost/'+action);
    if (!r.ok) throw Error(action + ' HTTP ' + r.status + ' ' + (await r.text()).slice(0,300));
    const data = await r.json();
    if (data?.error) throw Error(data.error);
    return data;
  };
  try {
    await call('seed');
    for (let n = 1; n <= 2000; n += 100) await call('add-'+n);
    const path = 'data/groups/large/messages.json';
    const initial = files.get(path);
    for (let i=0;i<12;i++) {
      if (!(await call('push')).partial) break;
      assert.deepEqual(files.get(path),initial);
    }
    const manifest = JSON.parse(files.get(path));
    assert.ok(manifest.size > 32 * 1024 * 1024);
    assert.equal(manifest.parts.length, Math.ceil(manifest.size / (4*1024*1024)));
    let restored;
    for(let i=0;i<8;i++) {
      restored = await call('pull');
      if (!restored.remaining) break;
    }
    assert.equal(restored.restored,true);
    assert.equal(await call('latest'), 'message 2000 中文 '.length + 6000);
    console.log('workerd round-trip OK', {bytes:manifest.size, parts:manifest.parts.length, last:2000});
  } finally { await mf.dispose(); }
}
main().catch(e => {console.error(e.message);process.exitCode=1;});
