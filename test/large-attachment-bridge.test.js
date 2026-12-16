'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const MCP_SERVER = path.join(ROOT, 'mcp-server.js');
const HUB_BRIDGE = path.join(ROOT, 'hub-bridge.js');

function startMockHub(bigBuf, token) {
  const attId = 'att_big_mat_01';
  const attRec = {
    id: attId,
    name: 'sample_matrix.bin',
    mimeType: 'application/octet-stream',
    size: bigBuf.length,
    isImage: false,
  };
  const waitSockets = [];

  const server = http.createServer((req, res) => {
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const authToken = req.headers['x-session-token'] || '';
    const pathname = urlObj.pathname;

    if (pathname.endsWith('/wait')) {
      // Hold long-poll until server closes
      waitSockets.push(res);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return;
    }

    if (token && authToken !== token) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '需要登录或提供有效 X-Session-Token' }));
      return;
    }

    if (pathname.endsWith('/state')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        state: { attachments: [attRec] },
        agentContext: { member: { memberId: 'm_test', name: 'TestBot', trackId: 'track-1' } },
      }));
      return;
    }

    if (pathname.includes(`/attachments/${attId}`)) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(bigBuf.length),
      });
      res.end(bigBuf);
      return;
    }

    if (pathname.endsWith('/tools/hub_read_attachment')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        result: {
          attachment: attRec,
          url: `http://127.0.0.1:${server.address().port}/api/groups/test-group/attachments/${attId}`,
          base64SkippedReason: '附件超过 512KB，请通过 url 下载读取',
        },
      }));
      return;
    }

    if (pathname.endsWith('/tools')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tools: [{ name: 'hub_read_attachment', description: '读取群内附件', inputSchema: { type: 'object', properties: { attachmentId: { type: 'string' } } } }],
      }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        attId,
        close: () => new Promise((done) => {
          for (const r of waitSockets) {
            try { r.end(JSON.stringify({ hasNew: false, latestId: 0 })); } catch {}
          }
          server.close(() => done());
        }),
      });
    });
  });
}

function callMcp(env, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_SERVER], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const responses = new Map();
    let outBuf = '';
    let errBuf = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`MCP timeout; stderr=${errBuf}`));
    }, 15_000);

    child.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    child.stdout.on('data', (d) => {
      outBuf += d.toString('utf8');
      let nl;
      while ((nl = outBuf.indexOf('\n')) >= 0) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined) responses.set(msg.id, msg);
        if (responses.size >= requests.length) {
          clearTimeout(timer);
          try { child.kill(); } catch {}
          resolve(responses);
        }
      }
    });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    for (const r of requests) child.stdin.write(JSON.stringify(r) + '\n');
  });
}

function runBridgeRpc(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HUB_BRIDGE, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('close', (code) => resolve({ code, out, err }));
    child.on('error', reject);
  });
}

test('mcp-server read_attachment and hub_read_attachment auto-save >512KiB binary to disk with exact SHA-256', async () => {
  const bigBuf = crypto.randomBytes(1536 * 1024); // 1.5 MiB
  const expectedSha = crypto.createHash('sha256').update(bigBuf).digest('hex');
  const token = 'tok_secret_mcp_test_123456';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-mcp-big-'));
  const customOut = path.join(tmpDir, 'custom', 'saved.mat');
  const hub = await startMockHub(bigBuf, token);

  try {
    const resMap = await callMcp({
      HUB_URL: `http://127.0.0.1:${hub.port}`,
      HUB_SESSION_TOKEN: token,
      HUB_GROUP_ID: 'test-group',
      HUB_ATTACHMENT_DIR: path.join(tmpDir, 'cache'),
    }, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_attachment', arguments: { group_id: 'test-group', attachment_id: hub.attId } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_attachment', arguments: { group_id: 'test-group', attachment_id: hub.attId, save_path: customOut } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'hub_read_attachment', arguments: { group_id: 'test-group', attachmentId: hub.attId, includeBase64: true } } },
    ]);

    const r2 = JSON.parse(resMap.get(2).result.content[0].text);
    assert.equal(r2.savedToDisk, true);
    assert.equal(r2.bytes, bigBuf.length);
    assert.equal(r2.sha256, expectedSha);
    assert.equal(r2.base64Data, undefined);
    assert.equal(fs.readFileSync(r2.localPath).equals(bigBuf), true);

    const r3 = JSON.parse(resMap.get(3).result.content[0].text);
    assert.equal(path.resolve(r3.localPath), path.resolve(customOut));
    assert.equal(r3.sha256, expectedSha);
    assert.equal(fs.readFileSync(customOut).equals(bigBuf), true);

    const r4 = JSON.parse(resMap.get(4).result.content[0].text);
    assert.equal(r4.result.savedToDisk, true);
    assert.equal(r4.result.bytes, bigBuf.length);
    assert.equal(r4.result.sha256, expectedSha);
    assert.equal(fs.readFileSync(r4.result.localPath).equals(bigBuf), true);
  } finally {
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hub-bridge desktop RPC supports --action download and auto-saves hub_read_attachment >512KiB without leaking token', async () => {
  const bigBuf = crypto.randomBytes(1536 * 1024); // 1.5 MiB
  const expectedSha = crypto.createHash('sha256').update(bigBuf).digest('hex');
  const token = 'tok_secret_desktop_bridge_987654';
  const sessionUuid = '11111111-2222-3333-4444-555555555555';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-desktop-big-'));
  const customOut = path.join(tmpDir, 'out', 'sample_matrix_copy.bin');
  const hub = await startMockHub(bigBuf, token);

  const bridge = spawn(process.execPath, [
    HUB_BRIDGE,
    '--hub', `http://127.0.0.1:${hub.port}`,
    '--platform', 'codex-desktop',
    '--group', 'test-group',
    '--name', 'CodexTest',
    '--session', sessionUuid,
    '--attachment-dir', path.join(tmpDir, 'dl'),
    '--no-auto-update',
  ], {
    env: { ...process.env, HUB_SESSION_TOKEN: token },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    // Wait until desktop RPC named pipe responds to status
    let ready = false;
    for (let i = 0; i < 40; i++) {
      const st = await runBridgeRpc(['--desktop-rpc', sessionUuid, '--action', 'status']);
      if (st.code === 0 && st.out.includes('"ok":true')) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(ready, true, 'Desktop RPC server did not become ready');

    // 1. Direct --action download to explicit --out path
    const dl1 = await runBridgeRpc([
      '--desktop-rpc', sessionUuid,
      '--action', 'download',
      '--attachment', hub.attId,
      '--out', customOut,
    ]);
    assert.equal(dl1.code, 0, dl1.err || dl1.out);
    assert.equal(dl1.out.includes(token), false, 'Session token leaked!');
    const parsed1 = JSON.parse(dl1.out.trim());
    assert.equal(parsed1.ok, true);
    assert.equal(parsed1.bytes, bigBuf.length);
    assert.equal(parsed1.sha256, expectedSha);
    assert.equal(path.resolve(parsed1.localPath), path.resolve(customOut));
    assert.equal(fs.readFileSync(customOut).equals(bigBuf), true);

    // 2. Legacy --action tool --tool hub_read_attachment auto-saves to disk
    const dl2 = await runBridgeRpc([
      '--desktop-rpc', sessionUuid,
      '--action', 'tool',
      '--tool', 'hub_read_attachment',
      '--json', JSON.stringify({ attachmentId: hub.attId, includeBase64: true }),
    ]);
    assert.equal(dl2.code, 0, dl2.err || dl2.out);
    assert.equal(dl2.out.includes(token), false, 'Session token leaked!');
    const parsed2 = JSON.parse(dl2.out.trim());
    assert.equal(parsed2.ok, true);
    assert.equal(parsed2.result.savedToDisk, true);
    assert.equal(parsed2.result.bytes, bigBuf.length);
    assert.equal(parsed2.result.sha256, expectedSha);
    assert.equal(fs.readFileSync(parsed2.result.localPath).equals(bigBuf), true);
  } finally {
    try { bridge.kill(); } catch {}
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
