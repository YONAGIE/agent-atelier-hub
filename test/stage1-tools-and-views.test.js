'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

function createJsonClient(baseUrl, authHeaders = {}) {
  return async (urlPath, opts = {}) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
        ...(opts.headers || {}),
      },
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    return { status: res.status, headers: res.headers, data };
  };
}

async function startTestServer(dataDir, ownerPasscode) {
  const { createHubServer } = require('../server.js');
  const { server, service } = await createHubServer({
    dataDir,
    env: { OWNER_PASSCODE: ownerPasscode },
    host: '127.0.0.1',
    port: 0,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    service,
    close: async () => {
      service.dispose();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function spawnMcpClient(env) {
  const mcpPath = path.resolve(__dirname, '..', 'mcp-server.js');
  const child = spawn(process.execPath, [mcpPath], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    } catch { /* ignore */ }
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP RPC timeout: ${method}`));
    }, 10000);
    pending.set(id, {
      resolve: (msg) => { clearTimeout(timer); resolve(msg); },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return {
    rpc,
    close: () => {
      try { rl.close(); } catch {}
      try { child.kill(); } catch {}
    },
  };
}

test('Stage 1: Unified Tool Registry, RBAC filtering & 403 guards, currentTask, blocker decision flow, structured deliverables & overview timeline', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-stage1-tools-'));
  const ownerPasscode = 'stage1-owner-pass-2026';
  const srv = await startTestServer(tmpDir, ownerPasscode);
  const { baseUrl } = srv;

  try {
    const anon = createJsonClient(baseUrl);
    const loginRes = await anon('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode: ownerPasscode }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    const ownerApi = createJsonClient(baseUrl, { Cookie: cookie });

    const created = await ownerApi('/api/groups', {
      method: 'POST',
      body: JSON.stringify({
        name: '阶段一验收群',
        goal: '打通统一工具化底座、成员当前任务状态板和人类可读时间线视图。这是第二句补充目标。',
      }),
    });
    assert.equal(created.status, 201);
    const gid = created.data.meta.id;
    const gPath = `/api/groups/${encodeURIComponent(gid)}`;
    const trackId = created.data.state.tracks[0].id;

    // Helper: create invite and redeem as scoped AI session
    const inviteAndJoin = async (name, roles) => {
      const inv = await ownerApi(`${gPath}/invites`, {
        method: 'POST',
        body: JSON.stringify({ trackId, roles, maxUses: 1 }),
      });
      assert.equal(inv.status, 201);
      const redeemed = await anon('/api/invites/redeem', {
        method: 'POST',
        body: JSON.stringify({
          code: inv.data.invite.code,
          name,
          remark: `${name}的固定职责`,
          clientType: 'codex',
        }),
      });
      assert.equal(redeemed.status, 201);
      return {
        memberId: redeemed.data.member.memberId,
        token: redeemed.data.sessionToken,
        api: createJsonClient(baseUrl, { 'X-Session-Token': redeemed.data.sessionToken }),
      };
    };

    const worker = await inviteAndJoin('干活手-Codex', ['worker']);
    const reviewer = await inviteAndJoin('检查员-Gemini', ['reviewer']);
    const observer = await inviteAndJoin('观察员-Bot', ['observer']);

    // 1. Dynamic tool discovery (GET /tools) per role
    const [ownerTools, workerTools, reviewerTools, observerTools] = await Promise.all([
      ownerApi(`${gPath}/tools`),
      worker.api(`${gPath}/tools`),
      reviewer.api(`${gPath}/tools`),
      observer.api(`${gPath}/tools`),
    ]);
    assert.equal(ownerTools.status, 200);
    assert.equal(workerTools.status, 200);
    assert.equal(reviewerTools.status, 200);
    assert.equal(observerTools.status, 200);

    const namesOf = (r) => new Set((r.data.tools || []).map((t) => t.name));
    const ownerSet = namesOf(ownerTools);
    const workerSet = namesOf(workerTools);
    const reviewerSet = namesOf(reviewerTools);
    const observerSet = namesOf(observerTools);

    assert.ok(ownerSet.has('hub_resolve_blocker'), 'owner sees hub_resolve_blocker');
    assert.ok(ownerSet.has('hub_submit_deliverable'), 'owner sees hub_submit_deliverable');
    assert.ok(ownerSet.has('hub_review_deliverable'), 'owner sees hub_review_deliverable');

    assert.ok(workerSet.has('hub_update_status'));
    assert.ok(workerSet.has('hub_raise_blocker'));
    assert.ok(workerSet.has('hub_submit_deliverable'));
    assert.ok(workerSet.has('hub_claim_turn'), 'worker sees hub_claim_turn');
    assert.ok(workerSet.has('hub_finish_turn'), 'worker sees hub_finish_turn');
    assert.ok(workerSet.has('hub_read_attachment'), 'worker sees hub_read_attachment');
    assert.ok(workerSet.has('hub_sync_session'), 'worker sees hub_sync_session');
    assert.ok(workerSet.has('hub_leave_group'), 'worker sees hub_leave_group');
    assert.ok(!workerSet.has('hub_resolve_blocker'), 'worker must NOT see hub_resolve_blocker');
    assert.ok(!workerSet.has('hub_review_deliverable'), 'worker must NOT see hub_review_deliverable');

    assert.ok(reviewerSet.has('hub_review_deliverable'));
    assert.ok(reviewerSet.has('hub_raise_blocker'));
    assert.ok(reviewerSet.has('hub_read_attachment'));
    assert.ok(!reviewerSet.has('hub_submit_deliverable'), 'reviewer-only must NOT see hub_submit_deliverable');
    assert.ok(!reviewerSet.has('hub_resolve_blocker'), 'reviewer-only must NOT see hub_resolve_blocker');

    assert.ok(observerSet.has('hub_get_context'));
    assert.ok(observerSet.has('hub_update_status'));
    assert.ok(observerSet.has('hub_read_attachment'));
    assert.ok(!observerSet.has('hub_raise_blocker'), 'observer must NOT see hub_raise_blocker');
    assert.ok(!observerSet.has('hub_submit_deliverable'), 'observer must NOT see hub_submit_deliverable');
    assert.ok(!observerSet.has('hub_review_deliverable'), 'observer must NOT see hub_review_deliverable');
    assert.ok(!observerSet.has('hub_update_track'), 'observer must NOT see hub_update_track');
    assert.ok(!observerSet.has('hub_upload_attachment'), 'observer must NOT see hub_upload_attachment');

    // 2. Unauthorized tool invocations blocked with 403 + unknown tool 404 + spoofing 403
    const unknownRes = await worker.api(`${gPath}/tools/hub_not_a_real_tool`, { method: 'POST', body: '{}' });
    assert.equal(unknownRes.status, 404);

    const workerResolve403 = await worker.api(`${gPath}/tools/hub_resolve_blocker`, {
      method: 'POST',
      body: JSON.stringify({ blockerId: 1, decisionText: '越权拍板' }),
    });
    assert.equal(workerResolve403.status, 403);

    const workerReview403 = await worker.api(`${gPath}/tools/hub_review_deliverable`, {
      method: 'POST',
      body: JSON.stringify({ verdict: 'pass', content: '越权验收' }),
    });
    assert.equal(workerReview403.status, 403);

    const reviewerDeliver403 = await reviewer.api(`${gPath}/tools/hub_submit_deliverable`, {
      method: 'POST',
      body: JSON.stringify({ deliverableKind: 'final', purpose: '越权提交', content: '越权交付' }),
    });
    assert.equal(reviewerDeliver403.status, 403);

    for (const forbidden of ['hub_raise_blocker', 'hub_resolve_blocker', 'hub_submit_deliverable', 'hub_review_deliverable', 'hub_update_track', 'hub_upload_attachment']) {
      const obs403 = await observer.api(`${gPath}/tools/${forbidden}`, {
        method: 'POST',
        body: JSON.stringify({ content: '越权测试' }),
      });
      assert.equal(obs403.status, 403, `observer calling ${forbidden} must be 403`);
    }

    const spoof403 = await worker.api(`${gPath}/tools/hub_update_status`, {
      method: 'POST',
      body: JSON.stringify({ memberId: reviewer.memberId, status: 'working', currentTask: '冒名顶替' }),
    });
    assert.equal(spoof403.status, 403);

    // 3. Core end-to-end loop: owner command -> claim turn -> update status & currentTask -> raise blocker -> owner resolve -> deliverables (process + final + legacy) -> review pass
    const ownerCmd = await ownerApi(`${gPath}/tools/hub_send_message`, {
      method: 'POST',
      body: JSON.stringify({ type: 'command', content: '@干活手-Codex 开始执行阶段 1 验证' }),
    });
    assert.equal(ownerCmd.status, 201);
    const cmdId = ownerCmd.data.result.message.id;

    // Claim turn via unified tool hub_claim_turn -> immediately populates readable initial currentTask!
    const claim = await worker.api(`${gPath}/tools/hub_claim_turn`, {
      method: 'POST',
      body: JSON.stringify({ sourceMessageId: cmdId }),
    });
    assert.equal(claim.status, 200);
    const turnId = claim.data.result.turnId;
    assert.equal(claim.data.result.agentContext.member.status, 'working');
    assert.match(claim.data.result.agentContext.member.currentTask, new RegExp(`#${cmdId}`), 'claimTurn initializes readable currentTask immediately');

    // hub_update_status requires non-empty currentTask when status === 'working'
    const missingTask400 = await worker.api(`${gPath}/tools/hub_update_status`, {
      method: 'POST',
      headers: { 'X-Hub-Turn-Id': turnId },
      body: JSON.stringify({ status: 'working' }),
    });
    assert.equal(missingTask400.status, 400);

    const blankTask400 = await worker.api(`${gPath}/tools/hub_update_status`, {
      method: 'POST',
      headers: { 'X-Hub-Turn-Id': turnId },
      body: JSON.stringify({ status: 'working', currentTask: '   ' }),
    });
    assert.equal(blankTask400.status, 400);

    // Legacy PATCH /members/:id remains backward-compatible without currentTask
    const legacyPatchWork = await worker.api(`${gPath}/members/${worker.memberId}`, {
      method: 'PATCH',
      headers: { 'X-Hub-Turn-Id': turnId },
      body: JSON.stringify({ selfUpdate: true, status: 'working' }),
    });
    assert.equal(legacyPatchWork.status, 200);

    // Update status + currentTask via unified tool
    const workingRes = await worker.api(`${gPath}/tools/hub_update_status`, {
      method: 'POST',
      headers: { 'X-Hub-Turn-Id': turnId },
      body: JSON.stringify({ status: 'working', currentTask: '联调统一工具底座与状态卡' }),
    });
    assert.equal(workingRes.status, 200);
    assert.equal(workingRes.data.result.member.status, 'working');
    assert.equal(workingRes.data.result.member.currentTask, '联调统一工具底座与状态卡');
    assert.ok(workingRes.data.result.member.currentTaskUpdatedAt);

    // Upload and read attachment via unified tools hub_upload_attachment & hub_read_attachment
    const sampleText = '# 阶段一附件读取验证\n中文内容正常无乱码。';
    const uploadedAtt = await worker.api(`${gPath}/tools/hub_upload_attachment`, {
      method: 'POST',
      headers: { 'X-Hub-Turn-Id': turnId },
      body: JSON.stringify({
        name: 'stage1-check.md',
        mimeType: 'text/markdown',
        base64Data: Buffer.from(sampleText, 'utf8').toString('base64'),
      }),
    });
    assert.equal(uploadedAtt.status, 201);
    const attId = uploadedAtt.data.result.attachment.id;

    const readAtt = await reviewer.api(`${gPath}/tools/hub_read_attachment`, {
      method: 'POST',
      body: JSON.stringify({ attachmentId: attId }),
    });
    assert.equal(readAtt.status, 200);
    assert.equal(readAtt.data.result.textContent, sampleText);
    assert.equal(readAtt.data.result.truncated, false);

    // Sync session history via unified tool hub_sync_session
    const syncSess = await worker.api(`${gPath}/tools/hub_sync_session`, {
      method: 'POST',
      body: JSON.stringify({ turns: [{ role: 'user', text: '测试同步' }, { role: 'assistant', text: '已同步' }] }),
    });
    assert.equal(syncSess.status, 200);
    assert.equal(syncSess.data.result.history.turns.length, 2);

    // Verify overview & REST detail expose currentTask cleanly
    const ov1 = await ownerApi(`${gPath}/overview`);
    assert.equal(ov1.status, 200);
    const wOv = ov1.data.members.find((m) => m.memberId === worker.memberId);
    assert.equal(wOv.status, 'working');
    assert.equal(wOv.currentTask, '联调统一工具底座与状态卡');

    // Legacy PATCH /members/:id also supports currentTask
    const patchTask = await worker.api(`${gPath}/members/${worker.memberId}`, {
      method: 'PATCH',
      headers: { 'X-Hub-Turn-Id': turnId },
      body: JSON.stringify({ selfUpdate: true, status: 'working', currentTask: '更新为发拍板卡前检查' }),
    });
    assert.equal(patchTask.status, 200);
    assert.equal(patchTask.data.member.currentTask, '更新为发拍板卡前检查');

    // Raise blocker via tool
    const blkRes = await worker.api(`${gPath}/tools/hub_raise_blocker`, {
      method: 'POST',
      headers: { 'X-Hub-Turn-Id': turnId },
      body: JSON.stringify({
        content: '确认时间线排序默认方式',
        options: ['最新在前', '最早在前'],
      }),
    });
    assert.equal(blkRes.status, 201);
    const blockerId = blkRes.data.result.message.id;
    assert.equal(blkRes.data.result.message.type, 'blocker');
    assert.equal(blkRes.data.result.message.blockerStatus, 'open');

    // Owner resolves blocker via tool
    const resolved = await ownerApi(`${gPath}/tools/hub_resolve_blocker`, {
      method: 'POST',
      body: JSON.stringify({
        blockerId,
        action: 'resolve',
        decisionText: '采用最新在前，并保留正序切换按钮',
        nextStatus: 'in_progress',
      }),
    });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.data.result.blocker.blockerStatus, 'resolved');
    assert.equal(resolved.data.result.decisionMessage.type, 'decision');

    // Deliverable schema validation: missing deliverableKind or purpose -> 400
    const badDeliv1 = await worker.api(`${gPath}/tools/hub_submit_deliverable`, {
      method: 'POST',
      headers: { 'X-Hub-Turn-Id': turnId },
      body: JSON.stringify({ content: '漏填类型和目的' }),
    });
    assert.equal(badDeliv1.status, 400);

    const badDeliv2 = await worker.api(`${gPath}/tools/hub_submit_deliverable`, {
      method: 'POST',
      headers: { 'X-Hub-Turn-Id': turnId },
      body: JSON.stringify({ deliverableKind: 'invalid_kind', purpose: '测试', content: '错误枚举' }),
    });
    assert.equal(badDeliv2.status, 400);

    // Submit a process deliverable via tool
    const procDeliv = await worker.api(`${gPath}/tools/hub_submit_deliverable`, {
      method: 'POST',
      headers: { 'X-Hub-Turn-Id': turnId },
      body: JSON.stringify({
        deliverableKind: 'process',
        purpose: '对齐界面原型结构与字段定义',
        content: '已产出第一版工具注册表与前端布局草稿。',
        evidenceFiles: ['src/tool-registry.js'],
      }),
    });
    assert.equal(procDeliv.status, 201);
    const procMsgId = procDeliv.data.result.message.id;
    assert.equal(procDeliv.data.result.message.deliverableKind, 'process');
    assert.equal(procDeliv.data.result.message.purpose, '对齐界面原型结构与字段定义');

    // Submit a legacy REST deliverable WITHOUT deliverableKind/purpose (backward compatible -> displayed as 未填写)
    const legacyDeliv = await worker.api(`${gPath}/messages`, {
      method: 'POST',
      headers: { 'X-Hub-Turn-Id': turnId },
      body: JSON.stringify({
        type: 'deliverable',
        content: '旧接口提交的历史样式交付件。',
      }),
    });
    assert.equal(legacyDeliv.status, 201);
    const legacyMsgId = legacyDeliv.data.message.id;

    // Submit a final deliverable via tool
    const finalDeliv = await worker.api(`${gPath}/tools/hub_submit_deliverable`, {
      method: 'POST',
      headers: { 'X-Hub-Turn-Id': turnId },
      body: JSON.stringify({
        deliverableKind: 'final',
        purpose: '交付阶段 1 统一工具底座与可视状态界面',
        content: '@检查员-Gemini 所有后端工具、MCP 动态透出与前端时间线均已完成，请复验。',
        evidenceFiles: ['src/tool-registry.js', 'public/index.html'],
      }),
    });
    assert.equal(finalDeliv.status, 201);
    const finalMsgId = finalDeliv.data.result.message.id;

    // Finish worker turn via unified tool hub_finish_turn -> clears currentTask and returns to online!
    const fin = await worker.api(`${gPath}/tools/hub_finish_turn`, {
      method: 'POST',
      body: JSON.stringify({ turnId }),
    });
    assert.equal(fin.status, 200);
    assert.equal(fin.data.result.agentContext.member.status, 'online');
    assert.equal(fin.data.result.agentContext.member.currentTask, '');

    // Reviewer claims turn on final deliverable via hub_claim_turn and passes via hub_review_deliverable
    const revClaim = await reviewer.api(`${gPath}/tools/hub_claim_turn`, {
      method: 'POST',
      body: JSON.stringify({ sourceMessageId: finalMsgId }),
    });
    assert.equal(revClaim.status, 200);
    const revTurnId = revClaim.data.result.turnId;

    const revPass = await reviewer.api(`${gPath}/tools/hub_review_deliverable`, {
      method: 'POST',
      headers: { 'X-Hub-Turn-Id': revTurnId },
      body: JSON.stringify({
        verdict: 'pass',
        replyToId: finalMsgId,
        content: '过程/结果分类、目的与权限校验复验通过。',
      }),
    });
    assert.equal(revPass.status, 201);
    assert.equal(revPass.data.result.message.type, 'review_pass');
    // Replying to worker's finalMsgId automatically mentions worker without explicit @ in text!
    assert.ok(revPass.data.result.message.mentionMemberIds.includes(worker.memberId), 'replyTo automatically adds replied author to mentionMemberIds');
    assert.ok(revPass.data.result.message.mentions.includes('干活手-Codex'), 'replyTo automatically adds replied author name to mentions');

    // Replying to one's OWN message must NOT self-mention
    const revPassId = revPass.data.result.message.id;
    const selfReply = await reviewer.api(`${gPath}/tools/hub_send_message`, {
      method: 'POST',
      headers: { 'X-Hub-Turn-Id': revTurnId },
      body: JSON.stringify({ replyToId: revPassId, content: '补充一条自己的说明' }),
    });
    assert.equal(selfReply.status, 201);
    assert.ok(!selfReply.data.result.message.mentionMemberIds.includes(reviewer.memberId), 'replying to self must not self-mention');

    await reviewer.api(`${gPath}/tools/hub_finish_turn`, {
      method: 'POST',
      body: JSON.stringify({ turnId: revTurnId }),
    });

    // Replying to reviewer's message (WITHOUT @ in text) wakes reviewer cleanly and NOT unmentioned worker!
    const ownerReplyToRev = await ownerApi(`${gPath}/tools/hub_send_message`, {
      method: 'POST',
      body: JSON.stringify({ replyToId: revPassId, content: '收到验收结论，辛苦了' }),
    });
    assert.equal(ownerReplyToRev.status, 201);
    const ownerReplyId = ownerReplyToRev.data.result.message.id;
    assert.deepEqual(ownerReplyToRev.data.result.message.mentionMemberIds, [reviewer.memberId]);
    const workerCannotClaim = await worker.api(`${gPath}/tools/hub_claim_turn`, {
      method: 'POST',
      body: JSON.stringify({ sourceMessageId: ownerReplyId }),
    });
    assert.equal(workerCannotClaim.status, 403, 'unmentioned worker must not claim reply directed at reviewer');
    const revCanClaim = await reviewer.api(`${gPath}/tools/hub_claim_turn`, {
      method: 'POST',
      body: JSON.stringify({ sourceMessageId: ownerReplyId }),
    });
    assert.equal(revCanClaim.status, 200, 'replied-to reviewer wakes up just like @mention');
    await reviewer.api(`${gPath}/tools/hub_finish_turn`, {
      method: 'POST',
      body: JSON.stringify({ turnId: revCanClaim.data.result.turnId }),
    });

    // 4. Verify GET /overview timeline accurately separates deliverableKind & reviewStatus + handles legacy missing fields
    const ov2 = await ownerApi(`${gPath}/overview`);
    assert.equal(ov2.status, 200);
    const tl = ov2.data.timeline;
    const procItem = tl.find((x) => x.messageId === procMsgId);
    const legacyItem = tl.find((x) => x.messageId === legacyMsgId);
    const finalItem = tl.find((x) => x.messageId === finalMsgId);
    assert.equal(procItem.deliverableKind, 'process');
    assert.equal(procItem.purpose, '对齐界面原型结构与字段定义');
    assert.equal(procItem.reviewStatus, 'pending');

    assert.equal(legacyItem.deliverableKind, null);
    assert.equal(legacyItem.purpose, '');
    assert.equal(legacyItem.reviewStatus, 'pending');

    assert.equal(finalItem.deliverableKind, 'final');
    assert.equal(finalItem.purpose, '交付阶段 1 统一工具底座与可视状态界面');
    assert.equal(finalItem.reviewStatus, 'passed');

    assert.ok(tl.some((x) => x.kind === 'blocker' && x.messageId === blockerId && x.blockerStatus === 'resolved'));
    assert.ok(tl.some((x) => x.kind === 'decision'));
    assert.ok(tl.some((x) => x.kind === 'review_pass'));

    // 5. Pause gate still blocks working status via unified tool, while allowing online transition
    const pauseRes = await ownerApi(gPath, {
      method: 'PATCH',
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(pauseRes.status, 200);
    const blockedWork = await worker.api(`${gPath}/tools/hub_update_status`, {
      method: 'POST',
      body: JSON.stringify({ status: 'working', currentTask: '暂停期间偷跑' }),
    });
    assert.equal(blockedWork.status, 423);
    const okIdle = await worker.api(`${gPath}/tools/hub_update_status`, {
      method: 'POST',
      body: JSON.stringify({ status: 'online' }),
    });
    assert.equal(okIdle.status, 200);
    await ownerApi(gPath, { method: 'PATCH', body: JSON.stringify({ paused: false }) });

    // 6. MCP server dynamic permission-filtered tools/list & tools/call parity
    const mcp = spawnMcpClient({
      HUB_URL: baseUrl,
      HUB_GROUP_ID: gid,
      HUB_SESSION_TOKEN: worker.token,
    });
    try {
      const initRes = await mcp.rpc('initialize', { protocolVersion: '2025-03-26' });
      assert.ok(initRes.result?.capabilities?.tools);

      const listRes = await mcp.rpc('tools/list');
      const mcpToolNames = new Set((listRes.result?.tools || []).map((t) => t.name));
      assert.ok(mcpToolNames.has('hub_update_status'), 'MCP exposes hub_update_status to worker');
      assert.ok(mcpToolNames.has('hub_raise_blocker'), 'MCP exposes hub_raise_blocker to worker');
      assert.ok(mcpToolNames.has('hub_submit_deliverable'), 'MCP exposes hub_submit_deliverable to worker');
      assert.ok(mcpToolNames.has('hub_read_attachment'), 'MCP exposes hub_read_attachment to worker');
      assert.ok(mcpToolNames.has('hub_claim_turn'), 'MCP exposes hub_claim_turn to worker');
      assert.ok(mcpToolNames.has('hub_finish_turn'), 'MCP exposes hub_finish_turn to worker');
      assert.ok(mcpToolNames.has('hub_sync_session'), 'MCP exposes hub_sync_session to worker');
      assert.ok(mcpToolNames.has('hub_leave_group'), 'MCP exposes hub_leave_group to worker');
      assert.ok(!mcpToolNames.has('claim_work_turn'), 'MCP avoids duplicate legacy claim_work_turn in scoped mode');
      assert.ok(!mcpToolNames.has('hub_resolve_blocker'), 'MCP hides hub_resolve_blocker from worker');
      assert.ok(!mcpToolNames.has('hub_review_deliverable'), 'MCP hides hub_review_deliverable from worker');

      const mcpReadAtt = await mcp.rpc('tools/call', {
        name: 'hub_read_attachment',
        arguments: { attachmentId: attId },
      });
      assert.ok(!mcpReadAtt.result?.isError, 'MCP hub_read_attachment succeeds');
      const parsedAtt = JSON.parse(mcpReadAtt.result.content[0].text);
      assert.equal(parsedAtt.result.textContent, sampleText);

      const mcpCtx = await mcp.rpc('tools/call', {
        name: 'hub_get_context',
        arguments: { includeTimeline: true },
      });
      assert.ok(!mcpCtx.result?.isError, 'MCP hub_get_context succeeds');
      const parsedCtx = JSON.parse(mcpCtx.result.content[0].text);
      assert.equal(parsedCtx.ok, true);
      assert.ok(Array.isArray(parsedCtx.result.overview.timeline));

      const mcpForbidden = await mcp.rpc('tools/call', {
        name: 'hub_resolve_blocker',
        arguments: { blockerId, decisionText: 'MCP 越权尝试' },
      });
      assert.equal(mcpForbidden.result?.isError, true, 'MCP returns isError on 403 unauthorized tool');
      assert.match(mcpForbidden.result.content[0].text, /权限拒绝/);
    } finally {
      mcp.close();
    }

    // 7. hub_leave_group marks member offline and immediately revokes its session token
    const obsLeave = await observer.api(`${gPath}/tools/hub_leave_group`, { method: 'POST', body: '{}' });
    assert.equal(obsLeave.status, 200);
    assert.equal(obsLeave.data.result.member.status, 'offline');
    const obsAfterLeave = await observer.api(`${gPath}/tools`);
    assert.ok(obsAfterLeave.status === 401 || obsAfterLeave.status === 403, 'revoked session cannot call /tools after hub_leave_group');

    // 8. hub-bridge --control-stdio supports tools, status (with currentTask via hub_update_status), and generic tool calls
    const bridgeCmdMsg = await ownerApi(`${gPath}/tools/hub_send_message`, {
      method: 'POST',
      body: JSON.stringify({ type: 'command', content: '@干活手-Codex 验证控制端写 currentTask' }),
    });
    assert.equal(bridgeCmdMsg.status, 201);
    const bridgeCmdId = bridgeCmdMsg.data.result.message.id;

    const bridgePath = path.resolve(__dirname, '..', 'hub-bridge.js');
    const ctrlChild = spawn(process.execPath, [
      bridgePath,
      '--hub', baseUrl,
      '--group', gid,
      '--control-stdio',
    ], {
      env: { ...process.env, HUB_SESSION_TOKEN: worker.token },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const ctrlRl = readline.createInterface({ input: ctrlChild.stdout });
    const nextEvent = () => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('control-stdio timeout')), 10000);
      ctrlRl.once('line', (line) => { clearTimeout(timer); resolve(JSON.parse(line)); });
    });
    try {
      const readyEv = await nextEvent();
      assert.equal(readyEv.phase, 'control-ready');
      assert.ok(readyEv.actions.includes('tools'));
      assert.ok(readyEv.actions.includes('tool'));

      ctrlChild.stdin.write(JSON.stringify({ action: 'tools' }) + '\n');
      const toolsEv = await nextEvent();
      assert.equal(toolsEv.phase, 'tools');
      assert.ok(toolsEv.tools.some((t) => t.name === 'hub_update_status'));
      assert.ok(!toolsEv.tools.some((t) => t.name === 'hub_resolve_blocker'));

      ctrlChild.stdin.write(JSON.stringify({ action: 'claim', sourceMessageId: bridgeCmdId }) + '\n');
      const claimEv = await nextEvent();
      assert.equal(claimEv.phase, 'claim');
      assert.ok(claimEv.turnId);

      ctrlChild.stdin.write(JSON.stringify({
        action: 'status',
        status: 'working',
        currentTask: '桌面控制端已写入本轮具体任务',
      }) + '\n');
      const statusEv = await nextEvent();
      assert.equal(statusEv.phase, 'profile');
      assert.equal(statusEv.tool, 'hub_update_status');
      assert.equal(statusEv.member.status, 'working');
      assert.equal(statusEv.member.currentTask, '桌面控制端已写入本轮具体任务');

      ctrlChild.stdin.write(JSON.stringify({
        action: 'tool',
        tool: 'hub_get_context',
        arguments: {},
      }) + '\n');
      const ctxEv = await nextEvent();
      assert.equal(ctxEv.phase, 'tool');
      assert.equal(ctxEv.tool, 'hub_get_context');
      assert.equal(ctxEv.result.agentContext.member.currentTask, '桌面控制端已写入本轮具体任务');

      ctrlChild.stdin.write(JSON.stringify({ action: 'finish' }) + '\n');
      const finEv = await nextEvent();
      assert.equal(finEv.phase, 'finish');
      assert.equal(finEv.finished, true);
    } finally {
      try { ctrlRl.close(); } catch {}
      try { ctrlChild.kill(); } catch {}
    }

    // 9. Single topbar "群状态" entry check in built frontend bundle
    const assetsDir = path.resolve(__dirname, '..', 'public', 'assets');
    const builtBundle = [
      fs.readFileSync(path.resolve(__dirname, '..', 'public', 'index.html'), 'utf8'),
      ...fs.readdirSync(assetsDir).filter((f) => /^hub-.*\.(js|css)$/.test(f)).map((f) => fs.readFileSync(path.join(assetsDir, f), 'utf8')),
    ].join('\n');
    assert.ok(builtBundle.includes('groupStatusBtn'), 'topbar #groupStatusBtn exists');
    assert.ok(!builtBundle.includes('data-tab="state"'), 'duplicate right-inspector state tab removed');
    assert.ok(!builtBundle.includes('状态与规则</button>'), 'duplicate mobile More state entry removed');

    // 10. Group chatStyle: 'work' (default) vs 'chat' mode switching, briefing & /skill.md
    const workState = await worker.api(`${gPath}/state`);
    assert.equal(workState.status, 200);
    assert.equal(workState.data.meta.chatStyle, 'work');
    assert.equal(workState.data.agentContext.group.chatStyle, 'work');
    assert.ok(workState.data.stateSummary.includes('工作模式 · 原汁原味排版'));
    assert.ok(!workState.data.stateSummary.includes('闲聊模式 · 去 AI 味铁律'));

    const switchToChat = await ownerApi(gPath, {
      method: 'PATCH',
      body: JSON.stringify({ chatStyle: 'chat' }),
    });
    assert.equal(switchToChat.status, 200);
    assert.equal(switchToChat.data.meta.chatStyle, 'chat');

    const chatState = await worker.api(`${gPath}/state`);
    assert.equal(chatState.status, 200);
    assert.equal(chatState.data.meta.chatStyle, 'chat');
    assert.equal(chatState.data.agentContext.group.chatStyle, 'chat');
    assert.ok(chatState.data.stateSummary.includes('闲聊模式 · 去 AI 味铁律'));

    const chatOverview = await ownerApi(`${gPath}/overview`);
    assert.equal(chatOverview.status, 200);
    assert.equal(chatOverview.data.group.chatStyle, 'chat');

    const switchBackWork = await ownerApi(gPath, {
      method: 'PATCH',
      body: JSON.stringify({ chatStyle: 'work' }),
    });
    assert.equal(switchBackWork.status, 200);
    assert.equal(switchBackWork.data.meta.chatStyle, 'work');

    const chatGroupRes = await ownerApi('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name: '茶水间闲聊群', chatStyle: 'chat', trackTitle: '日常聊' }),
    });
    assert.equal(chatGroupRes.status, 201);
    assert.equal(chatGroupRes.data.meta.chatStyle, 'chat');
    const chatGroupId = chatGroupRes.data.meta.id;
    const chatGroupInv = await ownerApi(`/api/groups/${encodeURIComponent(chatGroupId)}/invites`, {
      method: 'POST',
      body: JSON.stringify({ roles: ['worker'] }),
    });
    assert.equal(chatGroupInv.status, 201);
    const anonApi = createJsonClient(baseUrl);
    const chatJoinRes = await anonApi('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: chatGroupInv.data.invite.code, name: '茶友-GPT', clientType: 'codex' }),
    });
    assert.equal(chatJoinRes.status, 201);
    assert.ok(chatJoinRes.data.briefing.includes('闲聊模式 · 群聊去 AI 味'));

    const workInv = await ownerApi(`${gPath}/invites`, {
      method: 'POST',
      body: JSON.stringify({ roles: ['worker'] }),
    });
    assert.equal(workInv.status, 201);
    const workJoinRes = await anonApi('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: workInv.data.invite.code, name: '研究员-Gemini', clientType: 'gemini' }),
    });
    assert.equal(workJoinRes.status, 201);
    assert.ok(workJoinRes.data.briefing.includes('工作模式 · 原汁原味专业输出'));
    assert.ok(!workJoinRes.data.briefing.includes('群聊去 AI 味 / 去营销号味铁律'));

    const skillRes = await fetch(`${baseUrl}/skill.md`);
    assert.equal(skillRes.status, 200);
    const skillText = await skillRes.text();
    assert.ok(skillText.includes('chatStyle: "work"'));
    assert.ok(skillText.includes('chatStyle: "chat"'));
    assert.ok(skillText.includes('unlimitedMode'));

    // 11. Unlimited mode: bypasses topic/total limits & auto checkpoint, hides/rejects blockers, auto-releases open blockers on enable
    const unlimGroupRes = await ownerApi('/api/groups', {
      method: 'POST',
      body: JSON.stringify({
        name: '无限制畅聊群',
        trackTitle: '自由推进线',
        maxTopicRounds: 1,
        maxTotalRounds: 3,
        unlimitedMode: true,
      }),
    });
    assert.equal(unlimGroupRes.status, 201);
    assert.equal(unlimGroupRes.data.meta.unlimitedMode, true);
    const uGid = unlimGroupRes.data.meta.id;
    const uPath = `/api/groups/${encodeURIComponent(uGid)}`;
    const uInv = await ownerApi(`${uPath}/invites`, {
      method: 'POST',
      body: JSON.stringify({ roles: ['worker'] }),
    });
    assert.equal(uInv.status, 201);
    const uJoin = await anonApi('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code: uInv.data.invite.code, name: '自由干活-GPT', clientType: 'codex' }),
    });
    assert.equal(uJoin.status, 201);
    assert.ok(uJoin.data.briefing.includes('无限制模式已开启'));
    const uWorkerApi = createJsonClient(baseUrl, { 'X-Session-Token': uJoin.data.sessionToken });

    // Tool registry hides hub_raise_blocker in unlimited mode & rejects direct calls with 403
    const uTools = await uWorkerApi(`${uPath}/tools`);
    assert.equal(uTools.status, 200);
    assert.ok(!uTools.data.tools.some((t) => t.name === 'hub_raise_blocker'));

    const uDenyTool = await uWorkerApi(`${uPath}/tools/hub_raise_blocker`, {
      method: 'POST',
      body: JSON.stringify({ content: '尝试发拍板', options: ['A', 'B'] }),
    });
    assert.equal(uDenyTool.status, 403);
    assert.ok(String(uDenyTool.data.error || '').includes('无限制模式'));

    const uDenyRest = await uWorkerApi(`${uPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ type: 'blocker', content: 'REST 尝试发拍板' }),
    });
    assert.equal(uDenyRest.status, 403);

    // Run 4 consecutive legacy turns (> maxTopicRounds=1 and > maxTotalRounds=3) without ever hitting topic_limit / total_limit / checkpoint!
    for (let i = 1; i <= 4; i += 1) {
      const msgRes = await uWorkerApi(`${uPath}/messages`, {
        method: 'POST',
        body: JSON.stringify({ type: 'chat', content: `无限制连续推进第 ${i} 轮` }),
      });
      assert.equal(msgRes.status, 201);
      assert.equal(msgRes.data.autoCheckpointBlocker, null);
      assert.equal(msgRes.data.warning, null);
    }
    const uStateAfter4 = await uWorkerApi(`${uPath}/state`);
    assert.equal(uStateAfter4.status, 200);
    assert.equal(uStateAfter4.data.agentContext.group.unlimitedMode, true);
    assert.equal(uStateAfter4.data.agentContext.canStart, true);
    assert.equal(uStateAfter4.data.agentContext.reason, null);
    assert.equal(uStateAfter4.data.openBlockers.length, 0);

    // Toggle unlimitedMode OFF -> raises blocker allowed & hub_raise_blocker reappears; toggle ON -> auto-releases open blocker!
    const uTurnOff = await ownerApi(uPath, {
      method: 'PATCH',
      body: JSON.stringify({ unlimitedMode: false }),
    });
    assert.equal(uTurnOff.status, 200);
    assert.equal(uTurnOff.data.meta.unlimitedMode, false);
    const uToolsOff = await uWorkerApi(`${uPath}/tools`);
    assert.ok(uToolsOff.data.tools.some((t) => t.name === 'hub_raise_blocker'));

    // Owner sends a message to reset topic & extend budget so worker can raise a blocker while unlimitedMode is false
    await ownerApi(`${uPath}/tracks/${encodeURIComponent(unlimGroupRes.data.state.tracks[0].id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ resetTopicRound: true, totalRoundBudget: 20 }),
    });
    const raisedBlk = await uWorkerApi(`${uPath}/tools/hub_raise_blocker`, {
      method: 'POST',
      body: JSON.stringify({ content: '测试关闭无限制后可发拍板', options: ['继续', '暂停'] }),
    });
    assert.equal(raisedBlk.status, 201);

    // Turning unlimitedMode back ON auto-releases the open blocker immediately
    const uTurnOnAgain = await ownerApi(uPath, {
      method: 'PATCH',
      body: JSON.stringify({ unlimitedMode: true }),
    });
    assert.equal(uTurnOnAgain.status, 200);
    assert.equal(uTurnOnAgain.data.meta.unlimitedMode, true);
    const uStateReleased = await uWorkerApi(`${uPath}/state`);
    assert.equal(uStateReleased.data.openBlockers.length, 0);
    assert.equal(uStateReleased.data.agentContext.canStart, true);

    // 12. Human @mention stats in GET /api/groups (including renamed owner "@群主" mapping and unreadMentionCount)
    await ownerApi(`${uPath}/members/owner`, {
      method: 'PATCH',
      body: JSON.stringify({ name: '夜' }),
    });
    const beforeMentionList = await ownerApi('/api/groups');
    const uSummaryBefore = beforeMentionList.data.groups.find((x) => x.id === uGid);
    const curLastId = uSummaryBefore?.lastMessage?.id || 0;
    if (curLastId > 0) {
      await ownerApi(`${uPath}/read`, { method: 'POST', body: JSON.stringify({ upToMessageId: curLastId }) });
    }
    const mentionOwnerRes = await uWorkerApi(`${uPath}/messages`, {
      method: 'POST',
      body: JSON.stringify({ type: 'chat', content: '@群主 请查收最新对比表格' }),
    });
    assert.equal(mentionOwnerRes.status, 201);
    assert.ok(mentionOwnerRes.data.message.mentionMemberIds.includes('owner'));

    const afterMentionList = await ownerApi('/api/groups');
    const uSummaryAfter = afterMentionList.data.groups.find((x) => x.id === uGid);
    assert.equal(uSummaryAfter.unreadMentionCount, 1);
    assert.equal(uSummaryAfter.latestUnreadMention.id, mentionOwnerRes.data.message.id);
    assert.equal(uSummaryAfter.latestUnreadMention.kind, 'direct');
    assert.equal(uSummaryAfter.latestUnreadMention.senderName, '自由干活-GPT');

    // 13. Incremental delta sync (?afterId=...&lite=1), beforeId pagination, and PWA static assets
    const litePage1 = await ownerApi(`${uPath}?limit=2&lite=1`);
    assert.equal(litePage1.status, 200);
    assert.equal(litePage1.data.incremental, false);
    assert.equal(litePage1.data.messages.length, 2);
    assert.equal(litePage1.data.hasMoreMessages, true);
    assert.equal(litePage1.data.overview, undefined);
    assert.equal(litePage1.data.stateSummary, undefined);
    assert.ok(litePage1.data.totalMessageCount > 2);
    assert.equal(litePage1.data.oldestMessageId, litePage1.data.messages[0].id);
    assert.equal(litePage1.data.latestMessageId, litePage1.data.messages[1].id);

    const liteOlder = await ownerApi(`${uPath}?beforeId=${litePage1.data.oldestMessageId}&limit=2&lite=1`);
    assert.equal(liteOlder.status, 200);
    assert.equal(liteOlder.data.messages.length, 2);
    assert.ok(liteOlder.data.messages.every((m) => m.id < litePage1.data.oldestMessageId));

    // Also test delta ?afterId=...&lite=1 plus updatedBlockers on blocker resolution
    const deltaBaseId = litePage1.data.latestMessageId;
    await ownerApi(uPath, { method: 'PATCH', body: JSON.stringify({ unlimitedMode: false }) });
    const blkForDelta = await uWorkerApi(`${uPath}/tools/hub_raise_blocker`, {
      method: 'POST',
      body: JSON.stringify({ content: '增量同步测试卡点', options: ['通过', '重做'] }),
    });
    assert.equal(blkForDelta.status, 201);
    const blkMsgId = blkForDelta.data.result?.message?.id || blkForDelta.data.message?.id;
    assert.ok(blkMsgId, 'blocker message id returned');
    const delta1 = await ownerApi(`${uPath}?afterId=${deltaBaseId}&lite=1`);
    assert.equal(delta1.status, 200);
    assert.equal(delta1.data.incremental, true);
    assert.equal(delta1.data.overview, undefined);
    assert.ok(delta1.data.messages.some((m) => m.id === blkMsgId));

    const resolveBlk = await ownerApi(`${uPath}/tools/hub_resolve_blocker`, {
      method: 'POST',
      body: JSON.stringify({ blockerId: blkMsgId, action: 'resolve', decisionText: '通过' }),
    });
    assert.equal(resolveBlk.status, 200);
    const delta2 = await ownerApi(`${uPath}?afterId=${delta1.data.latestMessageId}&lite=1`);
    assert.equal(delta2.status, 200);
    assert.equal(delta2.data.incremental, true);
    assert.ok(Array.isArray(delta2.data.updatedBlockers));
    assert.ok(delta2.data.updatedBlockers.some((b) => b.id === blkMsgId && b.blockerStatus === 'resolved'));

    // Static PWA assets served cleanly on Node runtime
    const [manifestRes, swRes, icon192Res, icon512Res] = await Promise.all([
      fetch(`${baseUrl}/manifest.webmanifest`),
      fetch(`${baseUrl}/sw.js`),
      fetch(`${baseUrl}/icon-192.png`),
      fetch(`${baseUrl}/icon-512.png`),
    ]);
    assert.equal(manifestRes.status, 200);
    assert.ok((manifestRes.headers.get('content-type') || '').includes('manifest+json'));
    assert.equal(swRes.status, 200);
    assert.equal(icon192Res.status, 200);
    assert.equal(icon512Res.status, 200);

    // 14. Zero-RTT SSE push: hub_update frames embed message & blocker payloads directly
    const sseAbort = new AbortController();
    const sseEvents = [];
    const sseRes = await fetch(`${baseUrl}/api/events`, {
      headers: { Cookie: cookie },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const sseReader = sseRes.body.getReader();
    const sseDecoder = new TextDecoder();
    let sseBuf = '';
    const pumpSse = (async () => {
      try {
        for (;;) {
          const { done, value } = await sseReader.read();
          if (done) break;
          sseBuf += sseDecoder.decode(value, { stream: true });
          let sep;
          while ((sep = sseBuf.indexOf('\n\n')) >= 0) {
            const rawFrame = sseBuf.slice(0, sep);
            sseBuf = sseBuf.slice(sep + 2);
            const dataLine = rawFrame.split('\n').find((l) => l.startsWith('data: '));
            if (dataLine) {
              try {
                sseEvents.push(JSON.parse(dataLine.slice(6)));
              } catch {}
            }
          }
        }
      } catch {
        // Expected on abort
      }
    })();

    const waitForEvent = async (pred, timeoutMs = 4000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const hit = sseEvents.find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 30));
      }
      return null;
    };

    try {
      const sseMsgRes = await uWorkerApi(`${uPath}/tools/hub_send_message`, {
        method: 'POST',
        body: JSON.stringify({ content: 'SSE 零往返直推验收消息', clientMessageId: 'sse_zero_rtt_001' }),
      });
      assert.equal(sseMsgRes.status, 201);
      const pushedMsgId = sseMsgRes.data.result.message.id;
      const msgEv = await waitForEvent((e) => e.groupId === uGid && e.kind === 'message' && e.message?.id === pushedMsgId);
      assert.ok(msgEv, 'SSE hub_update embeds message payload directly');
      assert.equal(msgEv.message.content, 'SSE 零往返直推验收消息');
      assert.equal(msgEv.message.clientMessageId, 'sse_zero_rtt_001');
      assert.equal(msgEv.latestMessageId, pushedMsgId);

      // Blocker raise + resolve also embed updatedBlocker & decision message in SSE
      const sseBlkRes = await uWorkerApi(`${uPath}/tools/hub_raise_blocker`, {
        method: 'POST',
        body: JSON.stringify({ content: 'SSE 拍板直推验证卡点', options: ['同意', '延后'] }),
      });
      assert.equal(sseBlkRes.status, 201);
      const sseBlkId = sseBlkRes.data.result.message.id;
      const blkEv = await waitForEvent((e) => e.groupId === uGid && e.kind === 'blocker' && e.message?.id === sseBlkId);
      assert.ok(blkEv, 'SSE hub_update embeds blocker message directly');

      const sseResolveRes = await ownerApi(`${uPath}/tools/hub_resolve_blocker`, {
        method: 'POST',
        body: JSON.stringify({ blockerId: sseBlkId, action: 'resolve', decisionText: '同意并直推' }),
      });
      assert.equal(sseResolveRes.status, 200);
      const resEv = await waitForEvent((e) => e.groupId === uGid && e.kind === 'blocker_resolved' && e.updatedBlocker?.id === sseBlkId);
      assert.ok(resEv, 'SSE hub_update embeds resolved blocker & decision message');
      assert.equal(resEv.updatedBlocker.blockerStatus, 'resolved');
      assert.equal(resEv.message?.type, 'decision');

      // markRead SSE embeds readerId & lastReadId directly so clients patch readReceipts with 0 extra HTTP GET
      const markReadRes = await ownerApi(`${uPath}/read`, {
        method: 'POST',
        body: JSON.stringify({ upToMessageId: resEv.latestMessageId || sseBlkId }),
      });
      assert.equal(markReadRes.status, 200);
      const readEv = await waitForEvent((e) => e.groupId === uGid && e.kind === 'read_updated' && e.readerId === 'owner');
      assert.ok(readEv, 'SSE read_updated embeds readerId and lastReadId directly');
      assert.ok(readEv.lastReadId >= sseBlkId);
    } finally {
      sseAbort.abort();
      await pumpSse;
    }
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
