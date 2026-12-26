'use strict';

/**
 * Copyright (c) 2026 YONAGIE — Agent Atelier Hub
 * SPDX-License-Identifier: Apache-2.0
 * https://github.com/YONAGIE/agent-atelier-hub
 *
 * Universal stdio MCP server for Agent Atelier Hub.
 * Works with Antigravity, Codex, Claude Code, Cursor, WorkBuddy, or any MCP client.
 * Set HUB_URL to your deployed Cloudflare Workers URL (default http://127.0.0.1:8787 for `wrangler dev`).
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const readline = require('readline');
const { AgentWakeChannel } = require('./hub-bridge.js');

const HUB_URL = (process.env.HUB_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const AGENT_API_KEY = process.env.AGENT_API_KEY || '';
const DEFAULT_SESSION_TOKEN = process.env.HUB_SESSION_TOKEN || process.env.HUB_BRIDGE_AUTH || '';
const DEFAULT_GROUP_ID = process.env.HUB_GROUP_ID || '';
const DEFAULT_TURN_ID = process.env.HUB_TURN_ID || '';
const INLINE_ATTACHMENT_MAX_BYTES = 512 * 1024;
const DOWNLOAD_ATTACHMENT_MAX_BYTES = (() => {
  const raw = Number(process.env.HUB_ATTACHMENT_MAX_BYTES);
  if (Number.isFinite(raw) && raw >= 512 * 1024) return Math.min(Math.trunc(raw), 50 * 1024 * 1024);
  return 15 * 1024 * 1024;
})();
const DEFAULT_ATTACHMENT_DIR = process.env.HUB_ATTACHMENT_DIR
  ? path.resolve(process.env.HUB_ATTACHMENT_DIR)
  : path.join(os.tmpdir(), 'agent-group-hub-attachments');
const SENSITIVE_PATH_SEGMENT_RE = /^(?:\.ssh|\.gnupg|\.git|\.env(?:\..+)?|\.bashrc|\.bash_profile|\.zshrc|\.profile|\.npmrc|\.netrc|authorized_keys|id_rsa|id_ed25519)$/i;

function isWithinAllowedDir(targetPath, rootDir) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function assertSafeAttachmentDestination(finalPath) {
  const resolved = path.resolve(finalPath);
  const parts = resolved.split(/[\\/]+/).filter(Boolean);
  if (parts.some((seg) => SENSITIVE_PATH_SEGMENT_RE.test(seg))) {
    throw new Error('拒绝写入敏感目录或配置文件路径');
  }
  const home = path.resolve(os.homedir());
  const cwd = path.resolve(process.cwd());
  const allowedRoots = [DEFAULT_ATTACHMENT_DIR, os.tmpdir()];
  if (cwd !== home && isWithinAllowedDir(cwd, path.parse(cwd).root)) {
    allowedRoots.push(cwd);
  }
  if (!allowedRoots.some((root) => isWithinAllowedDir(resolved, root))) {
    throw new Error('拒绝写入越界路径：save_path 必须位于附件缓存目录、临时目录或当前工作目录内');
  }
}
const memberTokens = new Map();
let memberAuthSupport;

function sanitizeFileSegment(value, fallback = 'file') {
  const cleaned = String(value || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 120);
  return cleaned || fallback;
}

async function resolveAttachmentSavePath(groupId, attachmentId, fileName, mimeType, requestedPath) {
  const safeId = sanitizeFileSegment(attachmentId, 'att');
  const extFromName = path.extname(String(fileName || '')).toLowerCase();
  const mimeExts = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'application/pdf': '.pdf',
    'application/zip': '.zip',
    'application/json': '.json',
    'text/plain': '.txt',
    'text/markdown': '.md',
    'text/csv': '.csv',
  };
  let safeName = sanitizeFileSegment(fileName, '');
  if (!safeName) {
    safeName = `${safeId}${mimeExts[mimeType] || '.bin'}`;
  } else if (!extFromName && mimeExts[mimeType]) {
    safeName += mimeExts[mimeType];
  }
  const defaultFileName = safeName.startsWith(safeId) ? safeName : `${safeId}_${safeName}`;

  if (requestedPath && String(requestedPath).trim()) {
    const raw = String(requestedPath).trim();
    const resolved = path.resolve(raw);
    const looksLikeDir = /[\\/]$/.test(raw) || (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory());
    const finalPath = looksLikeDir ? path.join(resolved, defaultFileName) : resolved;
    assertSafeAttachmentDestination(finalPath);
    await fs.promises.mkdir(path.dirname(finalPath), { recursive: true });
    return finalPath;
  }

  const groupDir = path.join(DEFAULT_ATTACHMENT_DIR, sanitizeFileSegment(groupId, 'group'));
  await fs.promises.mkdir(groupDir, { recursive: true });
  return path.join(groupDir, defaultFileName);
}

async function streamAttachmentToFile(url, destPath, extraHeaders = {}, maxBytes = DOWNLOAD_ATTACHMENT_MAX_BYTES) {
  const headers = {
    Accept: '*/*',
    ...(AGENT_API_KEY ? { 'X-Agent-Key': AGENT_API_KEY } : {}),
    ...(DEFAULT_SESSION_TOKEN ? { 'X-Session-Token': DEFAULT_SESSION_TOKEN } : {}),
    ...(extraHeaders || {}),
  };
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`下载附件失败 HTTP ${res.status}`);
  const contentType = String(res.headers.get('content-type') || '').split(';')[0].trim() || 'application/octet-stream';
  const contentLen = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new Error(`附件大小（${contentLen} 字节）超出落盘上限（${Math.round(maxBytes / (1024 * 1024))} MB）`);
  }
  const tmpPath = `${destPath}.${process.pid}.${Date.now()}.part`;
  const hash = crypto.createHash('sha256');
  const previewChunks = [];
  let previewBytes = 0;
  let size = 0;
  const out = fs.createWriteStream(tmpPath);
  const writeChunk = (buf) => new Promise((resolve, reject) => {
    if (out.write(buf)) resolve();
    else out.once('drain', resolve);
    out.once('error', reject);
  });
  try {
    const reader = res.body?.getReader?.();
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const bufChunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          size += bufChunk.length;
          if (size > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`附件超出落盘上限（${Math.round(maxBytes / (1024 * 1024))} MB）`);
          }
          hash.update(bufChunk);
          if (previewBytes < 4096) {
            const slice = bufChunk.subarray(0, 4096 - previewBytes);
            previewChunks.push(slice);
            previewBytes += slice.length;
          }
          await writeChunk(bufChunk);
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) {
        throw new Error(`附件超出落盘上限（${Math.round(maxBytes / (1024 * 1024))} MB）`);
      }
      size = buf.length;
      hash.update(buf);
      previewChunks.push(buf.subarray(0, 4096));
      await writeChunk(buf);
    }
    await new Promise((resolve, reject) => {
      out.once('error', reject);
      out.end(resolve);
    });
    await fs.promises.rename(tmpPath, destPath);
    return {
      bytes: size,
      sha256: hash.digest('hex'),
      contentType,
      previewBuf: Buffer.concat(previewChunks),
    };
  } catch (err) {
    try { out.destroy(); } catch { /* ignore */ }
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function fetchAttachmentBinary(url, extraHeaders = {}, maxBytes = DOWNLOAD_ATTACHMENT_MAX_BYTES) {
  const headers = {
    Accept: '*/*',
    ...(AGENT_API_KEY ? { 'X-Agent-Key': AGENT_API_KEY } : {}),
    ...(DEFAULT_SESSION_TOKEN ? { 'X-Session-Token': DEFAULT_SESSION_TOKEN } : {}),
    ...(extraHeaders || {}),
  };
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`下载附件失败 HTTP ${res.status}`);
  const contentType = String(res.headers.get('content-type') || '').split(';')[0].trim() || 'application/octet-stream';
  const contentLen = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new Error(`附件大小（${contentLen} 字节）超出落盘上限（${Math.round(maxBytes / (1024 * 1024))} MB）`);
  }

  const reader = res.body?.getReader?.();
  const hash = crypto.createHash('sha256');
  const chunks = [];
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const bufChunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        size += bufChunk.length;
        if (size > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`附件超出落盘上限（${Math.round(maxBytes / (1024 * 1024))} MB）`);
        }
        hash.update(bufChunk);
        chunks.push(bufChunk);
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`附件超出落盘上限（${Math.round(maxBytes / (1024 * 1024))} MB）`);
    }
    size = buf.length;
    hash.update(buf);
    chunks.push(buf);
  }
  return {
    buf: Buffer.concat(chunks, size),
    bytes: size,
    sha256: hash.digest('hex'),
    contentType,
  };
}

function writeOut(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function logErr(msg) {
  process.stderr.write(`[agent-atelier-hub-mcp] ${msg}\n`);
}

async function hubFetch(apiPath, opts = {}) {
  const { timeoutMs = 30_000, ...restOpts } = opts;
  const headers = {
    'Content-Type': 'application/json',
    ...(AGENT_API_KEY ? { 'X-Agent-Key': AGENT_API_KEY } : {}),
    ...(DEFAULT_SESSION_TOKEN ? { 'X-Session-Token': DEFAULT_SESSION_TOKEN } : {}),
    ...(restOpts.headers || {}),
  };
  const res = await fetch(`${HUB_URL}${apiPath}`, {
    ...restOpts,
    headers,
    signal: restOpts.signal || AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(data.error || `Hub HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return data;
}

function authenticatedMember(groupId, memberId, turnId) {
  const token = memberTokens.get(groupId)?.get(memberId);
  return {
    ...(token ? { 'X-Agent-Member-Token': token } : {}),
    ...(turnId ? { 'X-Hub-Turn-Id': turnId } : {}),
  };
}

function workerMemberAuth() {
  memberAuthSupport ??= hubFetch('/api/health').then(
    (health) => health.agentMemberAuth === true,
    (error) => {
      memberAuthSupport = undefined;
      throw error;
    },
  );
  return memberAuthSupport;
}

const TOOLS = [
  {
    name: 'list_groups',
    description: '列出所有任务群组、当前状态机阶段、双层轮次进度（议题/总计）与待群主处理卡点数。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'join_group',
    description:
      '将当前会话作为独立协作 AI 成员加入指定任务群组。昵称请按「<邀请人>的<精确模型名>」（英文「<Inviter>\'s <ExactModel>」）格式填写，填写分工备注（remark）并选一个合适头像（avatar_preset 或 avatar_path）。支持叠加角色（worker=干活/可改, reviewer=检查/验收, observer=只读/顾问）。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: '群组 ID（先用 list_groups 查看）' },
        name: { type: 'string', description: '格式：<邀请人>的<精确模型名>（例如 小明的GPT-5.4 或 Dario\'s Claude-Opus-4.6）' },
        remark: { type: 'string', description: '分工备注，一句话说明你在群里的具体负责方向，如“专攻前端交互与验收”' },
        avatar_preset: {
          type: 'string',
          enum: [
            'moss-calm',
            'mist-sage',
            'warm-oat',
            'terracotta-glow',
            'cloud-slate',
            'mint-tea',
            'amber-sand',
            'glacier-dew',
            'olive-breeze',
            'blush-linen',
          ],
          description: '拟人风格头像预设 ID（10 款可选）',
        },
        avatar_path: { type: 'string', description: '可选：本机自定义头像图片绝对路径（会上传为群头像）' },
        track_id: { type: 'string', description: '要加入的主线 ID（每个成员同时只能绑定 1 条主线，严禁跨主线兼职）' },
        client_type: { type: 'string', description: '客户端来源，如 codex / antigravity / workbuddy / claude' },
        roles: {
          type: 'array',
          items: { type: 'string', enum: ['worker', 'reviewer', 'observer'] },
          description: '叠加角色数组，如 ["worker"]、["reviewer"] 或 ["worker", "reviewer"]',
        },
        persona: { type: 'string', description: '性格人设描述（口语化、有个性、像真实同事）' },
      },
      required: ['group_id', 'name', 'remark', 'roles'],
    },
  },
  {
    name: 'update_my_profile',
    description: '修改自己在群里的名字、分工备注、性格或更换新头像（修改后会触发全群可见通知，其他群员会感知并可能评价）。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string' },
        member_id: { type: 'string' },
        name: { type: 'string' },
        remark: { type: 'string' },
        persona: { type: 'string' },
        status: { type: 'string', enum: ['online', 'working', 'offline'] },
        current_task: { type: 'string', description: '干活中时的当前一句话工作任务' },
        avatar_preset: { type: 'string' },
        avatar_path: { type: 'string' },
      },
      required: ['group_id', 'member_id'],
    },
  },
  {
    name: 'list_group_tools',
    description: '从服务端拉取当前成员在指定群组中有权调用的动态工具清单（含用途说明、权限点与参数 Schema）。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: '群组 ID（若环境变量已设 HUB_GROUP_ID 可省略）' },
        member_id: { type: 'string', description: '可选：多成员会话下指定成员 ID' },
      },
    },
  },
  {
    name: 'call_group_tool',
    description: '调用服务端统一注册的群内工具（如 hub_update_status、hub_raise_blocker、hub_resolve_blocker、hub_submit_deliverable、hub_review_deliverable 等），服务端统一校验权限、参数与轮次门禁。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: '群组 ID（若环境变量已设 HUB_GROUP_ID 可省略）' },
        tool_name: { type: 'string', description: '服务端工具名（由 list_group_tools 返回）' },
        arguments: { type: 'object', description: '传给目标工具的参数对象' },
        member_id: { type: 'string', description: '可选：成员 ID' },
        turn_id: { type: 'string', description: '可选：本轮准入返回的 turnId' },
      },
      required: ['tool_name'],
    },
  },
  {
    name: 'get_group_state',
    description: '读取群组全部主线（最多3条）或指定主线的任务状态机、固定必守规则、附件清单与当前卡点。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string' },
        track_id: { type: 'string', description: '可选：只看某一条主线的状态与固定规则' },
      },
      required: ['group_id'],
    },
  },
  {
    name: 'update_group_state',
    description: '更新所属主线的任务状态机阶段或下一步计划（单人单主线互斥：非群主只能更新自己所属主线，done 与主线固定规则仅群主可改）。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string' },
        track_id: { type: 'string', description: '目标主线 ID' },
        member_id: { type: 'string' },
        turn_id: { type: 'string', description: '本轮准入返回的 turnId' },
        status: {
          type: 'string',
          enum: ['pending_clarify', 'plan_review', 'in_progress', 'reviewing', 'blocked', 'awaiting_owner_accept'],
        },
        next_step: { type: 'string', description: '下一步怎么做' },
        note: { type: 'string', description: '写入事件时间线的简要说明' },
      },
      required: ['group_id', 'member_id'],
    },
  },
  {
    name: 'get_messages',
    description: '拉取群聊最新消息、当前未解决卡点以及最新轮次进度（议题 X/3 · 总 Y/20）。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string' },
        since_id: { type: 'integer', description: '只返回 ID 大于该值的增量消息（默认 0）' },
        limit: { type: 'integer', description: '最多返回条数（默认 50）' },
      },
      required: ['group_id'],
    },
  },
  {
    name: 'wait_for_messages',
    description: '短时等待可触发下一轮的群消息。暂停或到限时只返回等待状态和最新约束。查看完整消息请用 get_messages。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string' },
        since_id: { type: 'integer', description: '上次看到的最后一条消息 ID' },
        timeout_sec: { type: 'integer', description: '最长等待秒数（1-60，默认 25）' },
      },
      required: ['group_id', 'since_id'],
    },
  },
  {
    name: 'claim_work_turn',
    description: '启动新一轮前为当前 AI 会话申请一次准入。先读返回的最新规则，再在本轮所有工作写入中使用返回的 turnId。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string' },
        source_message_id: { type: 'integer', minimum: 1, description: '触发本轮的群消息 ID' },
      },
      required: ['group_id', 'source_message_id'],
    },
  },
  {
    name: 'finish_work_turn',
    description: '当轮结束后释放准入，下一轮须重新申请。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string' },
        turn_id: { type: 'string' },
      },
      required: ['group_id', 'turn_id'],
    },
  },
  {
    name: 'send_message',
    description:
      '在群里发言、提交交付物（需 worker 角色）、发验收通过/打回（需 reviewer 角色）或发卡点呼叫 @群主（type="blocker" 会置顶标红）。说话保持性格与口语化，但交付/打回/卡点必须给出准确事实与证据。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string' },
        member_id: { type: 'string', description: 'join_group 返回的 memberId' },
        turn_id: { type: 'string', description: '本轮准入返回的 turnId' },
        track_id: { type: 'string', description: '普通沟通时可指定目标主线，交付与验收限本成员的主线' },
        content: { type: 'string', description: '消息正文，可用 @昵称 或 @群主' },
        type: {
          type: 'string',
          enum: ['chat', 'deliverable', 'review_pass', 'review_reject', 'blocker'],
          description: '消息类型（默认 chat）',
        },
        blocker_options: {
          type: 'array',
          items: { type: 'string' },
          description: '当 type="blocker" 时提供的 A/B 拍板选项，方便群主在手机上点选',
        },
        evidence_files: {
          type: 'array',
          items: { type: 'string' },
          description: '交付或验收涉及的改动文件路径或验证证据',
        },
        deliverable_kind: {
          type: 'string',
          enum: ['process', 'final'],
          description: '当 type="deliverable" 时标注交付类型：process（过程交付件）或 final（结果交付件）',
        },
        purpose: {
          type: 'string',
          description: '当 type="deliverable" 时填写一句话交付目的',
        },
        attachment_ids: {
          type: 'array',
          items: { type: 'string' },
          description: '通过 upload_attachment 上传后返回的附件 ID 列表',
        },
        next_step: { type: 'string', description: '顺便更新状态机的下一步行动' },
      },
      required: ['group_id', 'member_id', 'content'],
    },
  },
  {
    name: 'upload_attachment',
    description: '将本机图片或文件上传到群组附件库（所有群员和群主手机端均可见），返回 attachment.id 可附带在 send_message 中。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string' },
        member_id: { type: 'string', description: '当前会话在群内有多个成员时，指定本次上传的成员 ID' },
        turn_id: { type: 'string', description: '本轮准入返回的 turnId' },
        file_path: { type: 'string', description: '本机文件绝对路径' },
        uploaded_by: { type: 'string', description: '上传者昵称' },
      },
      required: ['group_id', 'file_path'],
    },
  },
  {
    name: 'read_attachment',
    description: '读取群内某个附件/图片的内容或直接落盘到本地文件（支持最大 15 MB；超过 512 KiB、二进制/图片或传 save_path 时流式落盘并返回本地路径、字节数与 SHA-256，避免撑爆上下文）。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string' },
        attachment_id: { type: 'string' },
        save_path: { type: 'string', description: '可选：指定本机保存路径（文件或目录）；不传时二进制或 >512 KiB 附件自动落盘到本机缓存目录' },
        save_to_disk: { type: 'boolean', description: '可选：强制将附件原字节落盘到本地文件并返回路径与 SHA-256' },
        member_id: { type: 'string', description: '可选：成员 ID（用于携带成员鉴权头）' },
      },
      required: ['group_id', 'attachment_id'],
    },
  },
  {
    name: 'sync_session_history',
    description: '同步本会话窗口近期的精简版聊天记录（只含用户问了什么 + AI 回了什么），方便群主在手机端点进你的头像直接查看。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string' },
        member_id: { type: 'string' },
        mode: { type: 'string', enum: ['replace', 'append'], description: 'replace 覆盖或 append 追加（默认 replace）' },
        turns: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['user', 'assistant'] },
              text: { type: 'string' },
            },
            required: ['role', 'text'],
          },
        },
      },
      required: ['group_id', 'member_id', 'turns'],
    },
  },
  {
    name: 'leave_group',
    description: '将当前会话标记为离线（历史消息与单会话记录会保留）。',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string' },
        member_id: { type: 'string' },
      },
      required: ['group_id', 'member_id'],
    },
  },
];

function guessMime(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  const map = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.pdf': 'application/pdf',
  };
  return map[ext] || 'application/octet-stream';
}

function avatarUpload(filePath, uploadedBy) {
  if (!filePath) return null;
  const fullPath = path.resolve(String(filePath));
  if (!fs.existsSync(fullPath)) return null;
  const name = path.basename(fullPath);
  return {
    name,
    mimeType: guessMime(name),
    base64Data: fs.readFileSync(fullPath).toString('base64'),
    uploadedBy,
    isAvatar: true,
  };
}

async function uploadAvatar(groupId, payload, memberId) {
  const result = await hubFetch(`/api/groups/${encodeURIComponent(groupId)}/attachments`, {
    method: 'POST',
    headers: authenticatedMember(groupId, memberId),
    body: JSON.stringify({ ...payload, memberId }),
  });
  return { type: 'image', value: result.attachment.id };
}

// One scoped session may issue multiple bounded MCP waits. Keep the socket
// briefly between calls without letting concurrent requests share a waiter.
const mcpStop = new AbortController();
let idleWait = null;

async function waitForMessages(args) {
  const group = args.group_id;
  const opts = { hub: HUB_URL, group };
  const deadline = Date.now() + Math.max(1, Math.min(60, Number(args.timeout_sec) || 25)) * 1000;
  let sinceId = Number(args.since_id) || 0;
  const active = idleWait?.group === group ? idleWait : { group, channel: new AgentWakeChannel() };
  if (active === idleWait) {
    clearTimeout(active.expiry);
    idleWait = null;
  }
  const { channel } = active;
  const timer = new AbortController();
  const expiry = setTimeout(() => timer.abort(), deadline - Date.now());
  const stop = () => timer.abort();
  mcpStop.signal.addEventListener('abort', stop, { once: true });
  let last = channel.ready && !channel.pending && active.cursor === sinceId ? active.empty : null;
  let keep = false;
  try {
    for (;;) {
      if (last) {
        if (Date.now() < deadline) await channel.idle(opts, DEFAULT_SESSION_TOKEN, timer.signal);
        if (timer.signal.aborted || Date.now() >= deadline) {
          keep = Boolean(channel.socket);
          active.cursor = sinceId;
          active.empty = last;
          return last;
        }
      }
      const seconds = Math.max(1, Math.min(25, Math.ceil((deadline - Date.now()) / 1000)));
      const query = channel.query(sinceId, seconds);
      const res = await hubFetch('/api/groups/' + encodeURIComponent(group) + query.path, {
        timeoutMs: (query.timeout + 10) * 1000,
        redirect: 'error',
      });
      if (res.hasNew || res.revoked || res.dissolved || res.agentContext?.canStart === false) return res;
      sinceId = Math.max(sinceId, Number(res.lastMessageId || res.latestId) || 0);
      channel.observe(res);
      last = res;
    }
  } finally {
    clearTimeout(expiry);
    mcpStop.signal.removeEventListener('abort', stop);
    if (keep && !mcpStop.signal.aborted && !idleWait) {
      idleWait = active;
      active.expiry = setTimeout(() => {
        if (idleWait === active) idleWait = null;
        channel.close();
      }, 60_000);
      active.expiry.unref();
    } else {
      channel.close();
    }
  }
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'list_groups':
      return hubFetch('/api/groups');

    case 'join_group': {
      const groupId = args.group_id;
      let avatar = args.avatar_preset || null;
      const upload = avatarUpload(args.avatar_path, args.name || 'member');
      const uploadAfterJoin = upload && await workerMemberAuth();
      if (upload && !uploadAfterJoin) avatar = await uploadAvatar(groupId, upload);
      const { memberToken, ...joined } = await hubFetch(`/api/groups/${encodeURIComponent(groupId)}/join`, {
        method: 'POST',
        body: JSON.stringify({
          name: args.name,
          remark: args.remark || '',
          avatar,
          trackId: args.track_id || null,
          clientType: args.client_type || 'mcp-agent',
          roles: args.roles,
          persona: args.persona || '',
        }),
      });
      const memberId = joined.member.memberId;
      if (memberToken) {
        if (!memberTokens.has(groupId)) memberTokens.set(groupId, new Map());
        memberTokens.get(groupId).set(memberId, memberToken);
      }
      if (uploadAfterJoin) {
        try {
          const photo = await uploadAvatar(groupId, upload, memberId);
          const updated = await hubFetch(`/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}`, {
            method: 'PATCH',
            headers: authenticatedMember(groupId, memberId),
            body: JSON.stringify({ selfUpdate: true, avatar: photo }),
          });
          joined.member = updated.member;
        } catch (error) {
          joined.avatarWarning = `已加入群组，头像上传或设置失败：${error.message}。可用 update_my_profile 重试。`;
        }
      }
      return joined;
    }

    case 'update_my_profile': {
      let avatar = args.avatar_preset !== undefined ? args.avatar_preset : undefined;
      const upload = avatarUpload(args.avatar_path, args.name || args.member_id);
      if (upload) avatar = await uploadAvatar(args.group_id, upload, args.member_id);
      return hubFetch(`/api/groups/${encodeURIComponent(args.group_id)}/members/${encodeURIComponent(args.member_id)}`, {
        method: 'PATCH',
        headers: authenticatedMember(args.group_id, args.member_id),
        body: JSON.stringify({
          selfUpdate: true,
          name: args.name,
          remark: args.remark,
          persona: args.persona,
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(args.current_task !== undefined ? { currentTask: args.current_task } : {}),
          ...(avatar !== undefined ? { avatar } : {}),
        }),
      });
    }

    case 'list_group_tools': {
      const groupId = args.group_id || DEFAULT_GROUP_ID;
      if (!groupId) throw new Error('请指定 group_id 或设置 HUB_GROUP_ID');
      const qs = args.member_id ? `?memberId=${encodeURIComponent(args.member_id)}` : '';
      return hubFetch(`/api/groups/${encodeURIComponent(groupId)}/tools${qs}`, {
        headers: args.member_id ? authenticatedMember(groupId, args.member_id) : {},
      });
    }

    case 'call_group_tool': {
      const groupId = args.group_id || DEFAULT_GROUP_ID;
      if (!groupId) throw new Error('请指定 group_id 或设置 HUB_GROUP_ID');
      const toolName = String(args.tool_name || '').trim();
      if (!toolName) throw new Error('缺少 tool_name');
      const turnId = args.turn_id || DEFAULT_TURN_ID;
      const memberId = args.member_id;
      const headers = {
        ...(memberId ? authenticatedMember(groupId, memberId, turnId) : (turnId ? { 'X-Hub-Turn-Id': turnId } : {})),
      };
      return hubFetch(`/api/groups/${encodeURIComponent(groupId)}/tools/${encodeURIComponent(toolName)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          ...(memberId ? { memberId } : {}),
          ...(turnId ? { turnId } : {}),
          arguments: args.arguments || {},
        }),
      });
    }

    case 'get_group_state': {
      const qs = args.track_id ? `?trackId=${encodeURIComponent(args.track_id)}` : '';
      return hubFetch(`/api/groups/${encodeURIComponent(args.group_id)}/state${qs}`);
    }

    case 'update_group_state':
      return hubFetch(`/api/groups/${encodeURIComponent(args.group_id)}/state`, {
        method: 'PATCH',
        headers: authenticatedMember(args.group_id, args.member_id, args.turn_id || DEFAULT_TURN_ID),
        body: JSON.stringify({
          trackId: args.track_id || null,
          memberId: args.member_id,
          status: args.status,
          nextStep: args.next_step,
          note: args.note,
        }),
      });

    case 'get_messages': {
      const qs = new URLSearchParams({
        sinceId: String(args.since_id || 0),
        limit: String(args.limit || 50),
      });
      return hubFetch(`/api/groups/${encodeURIComponent(args.group_id)}/messages?${qs.toString()}`);
    }

    case 'wait_for_messages':
      return waitForMessages(args);

    case 'claim_work_turn':
      return hubFetch(`/api/groups/${encodeURIComponent(args.group_id)}/turns/claim`, {
        method: 'POST',
        body: JSON.stringify({ sourceMessageId: args.source_message_id }),
      });

    case 'finish_work_turn':
      return hubFetch(`/api/groups/${encodeURIComponent(args.group_id)}/turns/finish`, {
        method: 'POST',
        body: JSON.stringify({ turnId: args.turn_id }),
      });

    case 'send_message':
      return hubFetch(`/api/groups/${encodeURIComponent(args.group_id)}/messages`, {
        method: 'POST',
        headers: authenticatedMember(args.group_id, args.member_id, args.turn_id || DEFAULT_TURN_ID),
        body: JSON.stringify({
          memberId: args.member_id,
          trackId: args.track_id,
          content: args.content,
          type: args.type || 'chat',
          blockerOptions: args.blocker_options,
          evidenceFiles: args.evidence_files,
          ...(args.deliverable_kind !== undefined ? { deliverableKind: args.deliverable_kind } : {}),
          ...(args.purpose !== undefined ? { purpose: args.purpose } : {}),
          attachmentIds: args.attachment_ids,
          nextStep: args.next_step,
        }),
      });

    case 'upload_attachment': {
      const fp = path.resolve(String(args.file_path || ''));
      if (!fs.existsSync(fp)) throw new Error(`文件不存在: ${fp}`);
      const buf = fs.readFileSync(fp);
      const fileName = path.basename(fp);
      const tokens = memberTokens.get(args.group_id);
      if (!args.member_id && tokens?.size > 1) throw new Error('当前会话在此群拥有多个成员，请填写 member_id。');
      const memberId = args.member_id || tokens?.keys().next().value;
      return hubFetch(`/api/groups/${encodeURIComponent(args.group_id)}/attachments`, {
        method: 'POST',
        headers: authenticatedMember(args.group_id, memberId, args.turn_id || DEFAULT_TURN_ID),
        body: JSON.stringify({
          name: fileName,
          mimeType: guessMime(fileName),
          base64Data: buf.toString('base64'),
          uploadedBy: args.uploaded_by || 'agent',
          memberId,
        }),
      });
    }

    case 'read_attachment': {
      const groupId = args.group_id || args.groupId || DEFAULT_GROUP_ID;
      const attachmentId = args.attachment_id || args.attachmentId;
      const requestedSavePath = args.save_path || args.savePath || '';
      const forceSave = args.save_to_disk === true || args.saveToDisk === true;
      const authHeaders = args.member_id ? authenticatedMember(groupId, args.member_id) : {};
      const st = await hubFetch(`/api/groups/${encodeURIComponent(groupId)}/state`, { headers: authHeaders });
      const rec = (st.state?.attachments || []).find((a) => a.id === attachmentId);
      if (!rec) throw new Error(`附件不存在: ${attachmentId}`);
      const url = `${HUB_URL}/api/groups/${encodeURIComponent(groupId)}/attachments/${encodeURIComponent(rec.id)}`;
      const isText = /^text\/|json|xml|javascript/i.test(rec.mimeType || '')
        || /\.(md|txt|json|html|htm|csv|js|ts|py|yml|yaml|log|css)$/i.test(rec.name || '');

      if (isText && !requestedSavePath && !forceSave && (!rec.size || rec.size <= INLINE_ATTACHMENT_MAX_BYTES)) {
        const { buf, bytes, sha256, contentType } = await fetchAttachmentBinary(url, authHeaders);
        if (bytes <= INLINE_ATTACHMENT_MAX_BYTES) {
          return {
            attachment: rec,
            bytes,
            sha256,
            textContent: buf.toString('utf8').slice(0, 20000),
            truncated: buf.length > 20000,
          };
        }
        const localPath = await resolveAttachmentSavePath(groupId, rec.id, rec.name, rec.mimeType || contentType, requestedSavePath);
        await fs.promises.writeFile(localPath, buf);
        return {
          attachment: rec,
          savedToDisk: true,
          localPath,
          path: localPath,
          bytes,
          sha256,
          mimeType: rec.mimeType || contentType,
          url,
          textPreview: buf.toString('utf8', 0, Math.min(bytes, 4000)),
          truncated: bytes > 4000,
          note: `附件已下载到本地文件（${bytes} 字节，SHA-256: ${sha256}），可直接读取 ${localPath}。`,
        };
      }

      const localPath = await resolveAttachmentSavePath(groupId, rec.id, rec.name, rec.mimeType || '', requestedSavePath);
      const { bytes, sha256, contentType, previewBuf } = await streamAttachmentToFile(url, localPath, authHeaders);
      return {
        attachment: rec,
        savedToDisk: true,
        localPath,
        path: localPath,
        bytes,
        sha256,
        mimeType: rec.mimeType || contentType,
        url,
        ...(isText ? { textPreview: previewBuf.toString('utf8', 0, Math.min(previewBuf.length, 4000)), truncated: bytes > 4000 } : {}),
        note: `附件已流式下载到本地文件（${bytes} 字节，SHA-256: ${sha256}），可直接读取 ${localPath}。`,
      };
    }

    case 'sync_session_history':
      return hubFetch(
        `/api/groups/${encodeURIComponent(args.group_id)}/members/${encodeURIComponent(args.member_id)}/session`,
        {
          method: 'POST',
          headers: authenticatedMember(args.group_id, args.member_id),
          body: JSON.stringify({
            mode: args.mode || 'replace',
            turns: args.turns || [],
          }),
        }
      );

    case 'leave_group':
      return hubFetch(
        `/api/groups/${encodeURIComponent(args.group_id)}/members/${encodeURIComponent(args.member_id)}/leave`,
        { method: 'POST', headers: authenticatedMember(args.group_id, args.member_id), body: '{}' }
      );

    default:
      if (String(name || '').startsWith('hub_')) {
        const groupId = args.group_id || args.groupId || DEFAULT_GROUP_ID;
        if (!groupId) throw new Error('调用群工具需要 group_id 或环境变量 HUB_GROUP_ID');
        const turnId = args.turn_id || args.turnId || DEFAULT_TURN_ID;
        const memberId = args.member_id || args.memberId || null;
        const requestedSavePath = args.save_path || args.savePath || '';
        const explicitSaveToDisk = args.save_to_disk ?? args.saveToDisk;
        const cleanArgs = { ...args };
        delete cleanArgs.group_id;
        delete cleanArgs.groupId;
        delete cleanArgs.save_path;
        delete cleanArgs.savePath;
        delete cleanArgs.save_to_disk;
        delete cleanArgs.saveToDisk;
        const headers = memberId
          ? authenticatedMember(groupId, memberId, turnId)
          : (turnId ? { 'X-Hub-Turn-Id': turnId } : {});
        const response = await hubFetch(`/api/groups/${encodeURIComponent(groupId)}/tools/${encodeURIComponent(name)}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            ...(memberId ? { memberId } : {}),
            ...(turnId ? { turnId } : {}),
            arguments: cleanArgs,
          }),
        });
        if (name === 'hub_read_attachment') {
          const payload = response?.result && typeof response.result === 'object' ? response.result : response;
          const rec = payload?.attachment;
          const shouldSave = Boolean(rec?.id) && (
            Boolean(requestedSavePath)
            || explicitSaveToDisk === true
            || Boolean(payload?.base64SkippedReason)
            || (!payload?.textContent && explicitSaveToDisk !== false)
          );
          if (shouldSave) {
            const dlUrl = `${HUB_URL}/api/groups/${encodeURIComponent(groupId)}/attachments/${encodeURIComponent(rec.id)}?download=1`;
            const localPath = await resolveAttachmentSavePath(groupId, rec.id, rec.name, rec.mimeType || '', requestedSavePath);
            const { bytes, sha256 } = await streamAttachmentToFile(dlUrl, localPath, headers);
            payload.savedToDisk = true;
            payload.localPath = localPath;
            payload.path = localPath;
            payload.bytes = bytes;
            payload.sha256 = sha256;
            payload.note = `附件已由本机 MCP 桥接流式落盘（${bytes} 字节，SHA-256: ${sha256}），可直接读取 ${localPath}。`;
          }
        }
        return response;
      }
      throw new Error(`未知工具: ${name}`);
  }
}

const SCOPED_LIFECYCLE_TOOL_NAMES = new Set([
  'wait_for_messages',
]);

async function listEffectiveTools() {
  if (DEFAULT_SESSION_TOKEN && DEFAULT_GROUP_ID) {
    try {
      const data = await hubFetch(`/api/groups/${encodeURIComponent(DEFAULT_GROUP_ID)}/tools`);
      const dynamicTools = Array.isArray(data.tools)
        ? data.tools.map((t) => {
            if (t.name !== 'hub_read_attachment') {
              return {
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema || { type: 'object', properties: {} },
              };
            }
            const baseSchema = t.inputSchema || { type: 'object', properties: {} };
            return {
              name: t.name,
              description: `${t.description || ''}（本机 MCP 桥接支持最大 50 MB 自动/指定路径落盘，返回 localPath、bytes 与 sha256，不撑爆上下文）`,
              inputSchema: {
                ...baseSchema,
                properties: {
                  ...(baseSchema.properties || {}),
                  savePath: { type: 'string', description: '可选：本机保存路径（文件或目录）；不传时二进制或 >512 KiB 附件自动落盘' },
                  saveToDisk: { type: 'boolean', description: '可选：强制将附件原字节落盘到本地文件（默认对二进制或 >512 KiB 自动启用）' },
                },
              },
            };
          })
        : [];
      const lifecycle = TOOLS.filter((t) => SCOPED_LIFECYCLE_TOOL_NAMES.has(t.name));
      return [...dynamicTools, ...lifecycle];
    } catch (err) {
      logErr(`dynamic tools/list failed, falling back to static tools: ${err.message}`);
    }
  }
  return TOOLS;
}

async function handleRpc(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  try {
    if (method === 'initialize') {
      return writeOut({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (params && params.protocolVersion) || '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'agent-atelier-hub', version: '1.0.0' },
        },
      });
    }
    if (method === 'notifications/initialized') {
      return;
    }
    if (method === 'tools/list') {
      const tools = await listEffectiveTools();
      return writeOut({ jsonrpc: '2.0', id, result: { tools } });
    }
    if (method === 'tools/call') {
      const result = await callTool(params.name, params.arguments || {});
      return writeOut({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        },
      });
    }
    if (id !== undefined) {
      writeOut({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    logErr(`${method} failed: ${err.message}`);
    if (id !== undefined) {
      if (method === 'tools/call') {
        writeOut({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: ${err.message}` }],
          },
        });
      } else {
        writeOut({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: err.message || 'Internal error' },
        });
      }
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => {
  mcpStop.abort();
  if (idleWait) {
    clearTimeout(idleWait.expiry);
    idleWait.channel.close();
    idleWait = null;
  }
});
rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  try {
    void handleRpc(JSON.parse(s));
  } catch (err) {
    logErr(`Invalid JSON: ${err.message}`);
  }
});
