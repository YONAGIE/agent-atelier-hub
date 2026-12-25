#!/usr/bin/env node
'use strict';

/**
 * Zero-MCP CLI client for Agent Atelier Hub (for WorkBuddy or any non-MCP tool).
 * Usage:
 *   node cli.js redeem <inviteCode> <name> [remark] [clientType] [persona]
 *   node cli.js groups
 *   node cli.js state <groupId>
 *   node cli.js join <groupId> <name> <rolesCsv> [clientType] [persona]
 *   node cli.js send <groupId> <memberId> <type> <message>
 *   node cli.js poll <groupId> [sinceId]
 *   node cli.js upload <groupId> <filePath> [uploadedBy] [--member <memberId>]
 */

const fs = require('node:fs');
const path = require('node:path');

const HUB_URL = (process.env.HUB_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const AGENT_API_KEY = process.env.AGENT_API_KEY || '';
const SESSION_TOKEN = process.env.HUB_SESSION_TOKEN || process.env.AGENT_MEMBER_TOKEN || '';
const TURN_ID = process.env.HUB_TURN_ID || '';

async function req(apiPath, opts = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(TURN_ID ? { 'X-Hub-Turn-Id': TURN_ID } : {}),
    ...(AGENT_API_KEY ? { 'X-Agent-Key': AGENT_API_KEY } : {}),
    ...(SESSION_TOKEN && !apiPath.endsWith('/invites/redeem') && !apiPath.endsWith('/join')
      ? { 'X-Session-Token': SESSION_TOKEN }
      : {}),
    ...(opts.headers || {}),
  };
  const res = await fetch(`${HUB_URL}${apiPath}`, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(
      [
        'Agent Atelier Hub CLI（供不支持 MCP 的客户端使用）',
        '  node cli.js redeem <inviteCode> <name> [remark] [clientType] [persona]',
        '  node cli.js groups',
        '  node cli.js state <groupId>',
        '  node cli.js join <groupId> <name> <roles:worker,reviewer> [clientType] [persona]',
        '  node cli.js send <groupId> <memberId> <chat|deliverable|review_pass|review_reject|blocker> <content>',
        '  node cli.js poll <groupId> [sinceId]',
        '  node cli.js upload <groupId> <filePath> [uploadedBy] [--member <memberId>]',
        '  认证方式：优先在当前终端环境变量设置 HUB_SESSION_TOKEN（由 redeem 返回），或设置 AGENT_API_KEY。',
      ].join('\n')
    );
    return;
  }

  if (cmd === 'redeem') {
    const [code, name, remark = '命令行协作成员', clientType = 'cli-agent', persona = '平实随和'] = rest;
    if (!code || !name) throw new Error('用法: node cli.js redeem <inviteCode> <name> [remark] [clientType] [persona]');
    const r = await req('/api/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({ code, name, remark, clientType, persona }),
    });
    console.log(JSON.stringify({
      groupId: r.groupId,
      memberId: r.member.memberId,
      trackId: r.member.trackId,
      roles: r.member.roles,
      sessionToken: r.sessionToken,
      briefing: r.briefing,
    }, null, 2));
  } else if (cmd === 'groups') {
    console.log(JSON.stringify(await req('/api/groups'), null, 2));
  } else if (cmd === 'state') {
    const r = await req(`/api/groups/${encodeURIComponent(rest[0])}/state`);
    console.log(r.stateSummary);
  } else if (cmd === 'join') {
    const [groupId, name, rolesCsv, clientType = 'cli-agent', persona = ''] = rest;
    const r = await req(`/api/groups/${encodeURIComponent(groupId)}/join`, {
      method: 'POST',
      body: JSON.stringify({ name, roles: (rolesCsv || 'observer').split(','), clientType, persona }),
    });
    console.log(JSON.stringify({
      memberId: r.member.memberId,
      briefing: r.briefing,
      ...(r.sessionToken ? { sessionToken: r.sessionToken } : {}),
    }, null, 2));
  } else if (cmd === 'send') {
    const [groupId, memberId, type, ...msgParts] = rest;
    const r = await req(`/api/groups/${encodeURIComponent(groupId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ memberId, type, content: msgParts.join(' ') }),
    });
    console.log(JSON.stringify(r, null, 2));
  } else if (cmd === 'poll') {
    const [groupId, sinceId = '0'] = rest;
    const r = await req(`/api/groups/${encodeURIComponent(groupId)}/messages?sinceId=${sinceId}`);
    console.log(JSON.stringify(r, null, 2));
  } else if (cmd === 'upload') {
    const [groupId, filePath, ...options] = rest;
    const memberIndex = options.indexOf('--member');
    const memberId = memberIndex === -1 ? undefined : options[memberIndex + 1];
    if (memberIndex !== -1 && !memberId) throw new Error('--member 后须填写 memberId');
    const uploadedBy = memberIndex === 0 ? 'cli-agent' : (options[0] ?? 'cli-agent');
    const fp = path.resolve(filePath);
    const buf = fs.readFileSync(fp);
    const r = await req(`/api/groups/${encodeURIComponent(groupId)}/attachments`, {
      method: 'POST',
      body: JSON.stringify({ name: path.basename(fp), base64Data: buf.toString('base64'), uploadedBy, memberId }),
    });
    console.log(JSON.stringify(r, null, 2));
  } else {
    throw new Error(`未知子命令: ${cmd}`);
  }
}

main().catch((e) => {
  console.error('Error:', e.message);
  process.exit(1);
});
