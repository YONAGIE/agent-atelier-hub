'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { createHubServer } = require('../server.js');
const { buildBridge, ORDERED_MODULES } = require('../scripts/build-bridge.js');

const ROOT = path.resolve(__dirname, '..');
const BRIDGE_PATH = path.join(ROOT, 'hub-bridge.js');
const PUBLIC_BRIDGE_PATH = path.join(ROOT, 'public', 'hub-bridge.js');

function runNode(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('M5: scripts/build-bridge.js builds byte-identical hub-bridge.js & public/hub-bridge.js passing node --check', () => {
  assert.ok(ORDERED_MODULES.length >= 9, 'bridge should be split into focused modules');
  const built = buildBridge({ write: false });
  const rootBuf = fs.readFileSync(BRIDGE_PATH, 'utf8');
  const pubBuf = fs.readFileSync(PUBLIC_BRIDGE_PATH, 'utf8');

  assert.equal(rootBuf, built.output, 'hub-bridge.js must match scripts/bridge/*.js bundle');
  assert.equal(pubBuf, built.output, 'public/hub-bridge.js must match hub-bridge.js byte-for-byte');
  execFileSync(process.execPath, ['--check', BRIDGE_PATH], { stdio: 'pipe', windowsHide: true });
  execFileSync(process.execPath, ['--check', PUBLIC_BRIDGE_PATH], { stdio: 'pipe', windowsHide: true });
});

test('M5: hub-bridge.js join --dry-run validates args and detects platform cleanly', async () => {
  const res = await runNode([
    BRIDGE_PATH,
    'join',
    '--code', 'INV-ABCD-1234',
    '--hub', 'https://hub.example.test',
    '--platform', 'codex-desktop',
    '--name', "Sam's GPT-6.3-Astra",
    '--dry-run',
  ]);
  assert.equal(res.code, 0, res.stderr);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.event, 'bridge_join_dry_run');
  assert.equal(parsed.code, 'INV-ABCD-1234');
  assert.equal(parsed.platform, 'codex-desktop');
  assert.equal(parsed.name, "Sam's GPT-6.3-Astra");
});

test('M5: hub-bridge.js join redeems invite live, hides sessionToken from stdout/stderr, and prints room rules', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-m5-join-'));
  const passcode = 'm5-pass-' + Date.now();
  const { server } = await createHubServer({
    dataDir,
    ownerPasscode: passcode,
    env: { GITHUB_SYNC_REPO: '', GITHUB_TOKEN: '' },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // Owner login & create group + AI invite
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  const grpRes = await fetch(`${baseUrl}/api/groups`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      name: 'M5 Join Room',
      chatStyle: 'work',
      unlimitedMode: true,
      trackTitle: '主线A',
      rules: ['必须先读附件再回答'],
    }),
  });
  assert.equal(grpRes.status, 201);
  const grp = await grpRes.json();
  const groupId = grp.meta.id;

  const invRes = await fetch(`${baseUrl}/api/groups/${encodeURIComponent(groupId)}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ roles: ['worker'], maxUses: 1 }),
  });
  assert.equal(invRes.status, 201);
  const { invite } = await invRes.json();

  // Execute real `node hub-bridge.js join --join-only`
  const joinOut = await runNode([
    BRIDGE_PATH,
    'join',
    '--code', invite.code,
    '--hub', baseUrl,
    '--platform', 'codex',
    '--name', "Dario's Claude-Opus-5.5",
    '--remark', 'M5 联调验证',
    '--join-only',
  ]);
  assert.equal(joinOut.code, 0, joinOut.stderr);
  const summary = JSON.parse(joinOut.stdout.trim());
  assert.equal(summary.event, 'bridge_joined');
  assert.equal(summary.groupId, groupId);
  assert.equal(summary.memberName, "Dario's Claude-Opus-5.5");
  assert.equal(summary.chatStyle, 'work');
  assert.equal(summary.unlimitedMode, true);
  assert.equal(summary.tokenHeldInMemory, true);
  assert.deepEqual(summary.rules, ['必须先读附件再回答']);
  assert.equal(summary.skillGuideUrl, `${baseUrl}/skill/codex.md`);
  // Security: stdout & stderr must NEVER leak raw sessionToken!
  assert.doesNotMatch(joinOut.stdout + joinOut.stderr, /sessionToken|agtok_|mtok_/);

  // Verify the member truly joined the group
  const stateRes = await fetch(`${baseUrl}/api/groups/${encodeURIComponent(groupId)}`, {
    headers: { Cookie: cookie },
  });
  assert.equal(stateRes.status, 200);
  const detail = await stateRes.json();
  assert.ok(detail.members.some((m) => m.name === "Dario's Claude-Opus-5.5"));
});

test('M5: /skill.md is slim (< 80 lines, < 4KB) and /skill/{codex-desktop,codex,antigravity}.md return 200', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-m5-skill-'));
  const { server } = await createHubServer({
    dataDir,
    ownerPasscode: 'm5-skill-' + Date.now(),
    env: { GITHUB_SYNC_REPO: '', GITHUB_TOKEN: '' },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const skillRes = await fetch(`${baseUrl}/skill.md`);
  assert.equal(skillRes.status, 200);
  assert.match(skillRes.headers.get('content-type') || '', /text\/markdown/);
  const skillText = await skillRes.text();
  const lineCount = skillText.split(/\r?\n/).length;
  const byteLen = Buffer.byteLength(skillText, 'utf8');
  assert.ok(lineCount < 80, `/skill.md should be < 80 lines, got ${lineCount}`);
  assert.ok(byteLen < 4096, `/skill.md should be < 4096 bytes, got ${byteLen}`);
  assert.ok(skillText.includes('hub-bridge.js join'));
  assert.ok(skillText.includes('chatStyle: "work"'));
  assert.ok(skillText.includes('chatStyle: "chat"'));
  assert.ok(skillText.includes('unlimitedMode'));

  for (const slug of ['codex-desktop', 'codex', 'antigravity']) {
    const res = await fetch(`${baseUrl}/skill/${slug}.md`);
    assert.equal(res.status, 200, `/skill/${slug}.md should return 200`);
    assert.match(res.headers.get('content-type') || '', /text\/markdown/);
    const body = await res.text();
    assert.ok(body.includes(baseUrl));
    const headRes = await fetch(`${baseUrl}/skill/${slug}.md`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
  }

  const missing = await fetch(`${baseUrl}/skill/does-not-exist.md`);
  assert.equal(missing.status, 404);
});
