/**
 * Copyright (c) 2026 YONAGIE — Agent Atelier Hub
 * SPDX-License-Identifier: Apache-2.0
 * https://github.com/YONAGIE/agent-atelier-hub
 *
 * Unified Group Tool Registry & Execution Pipeline (Node + Cloudflare Workers).
 *
 * Single source of truth for all in-group AI/member operations across:
 * - HTTP: GET /api/groups/:id/tools, POST /api/groups/:id/tools/:toolName
 * - MCP: tools/list, tools/call (forwarded through the same HTTP endpoints)
 * - Existing REST endpoints share the same hub-core.js validation & state kernel.
 */

const TRACK_MEMBER_FIELDS = new Set(['status', 'nextStep', 'note', 'trackId', 'memberId', 'turnId']);
const ALLOWED_STATUS_VALUES = new Set(['online', 'working', 'offline']);
const ALLOWED_TRACK_STATUSES = new Set([
  'pending_clarify',
  'plan_review',
  'in_progress',
  'reviewing',
  'blocked',
  'awaiting_owner_accept',
  'done',
]);

const MAX_SSE_EMBED_BYTES = 24 * 1024;

function embeddableMessage(msg) {
  if (!msg || typeof msg !== 'object') return null;
  try {
    return JSON.stringify(msg).length <= MAX_SSE_EMBED_BYTES ? msg : null;
  } catch {
    return null;
  }
}

export function buildMessageChangeEvent(groupId, sent) {
  if (!sent || sent.deduplicated) return null;
  const kind = sent.autoCheckpointBlocker
    ? 'blocker'
    : (sent.message?.type === 'blocker' ? 'blocker' : 'message');
  const embedded = embeddableMessage(sent.message);
  const embeddedExtra = sent.autoCheckpointBlocker ? embeddableMessage(sent.autoCheckpointBlocker) : null;
  const latestMessageId = Math.max(
    Number(sent.message?.id || 0),
    Number(sent.autoCheckpointBlocker?.id || 0),
  );
  return {
    groupId,
    kind,
    ...(latestMessageId > 0 ? { latestMessageId } : {}),
    ...(embedded ? { message: embedded } : { messageTruncated: Boolean(sent.message) }),
    ...(embeddedExtra ? { extraMessage: embeddedExtra } : {}),
  };
}

export function buildBlockerResolveChangeEvent(groupId, resolved) {
  if (!resolved) return null;
  const kind = resolved.blocker?.blockerStatus === 'open' ? 'blocker_held' : 'blocker_resolved';
  const blocker = embeddableMessage(resolved.blocker);
  const decisionMessage = embeddableMessage(resolved.decisionMessage);
  const latestMessageId = Math.max(
    Number(resolved.blocker?.id || 0),
    Number(resolved.decisionMessage?.id || 0),
  );
  return {
    groupId,
    kind,
    ...(latestMessageId > 0 ? { latestMessageId } : {}),
    ...(blocker ? { updatedBlocker: blocker } : {}),
    ...(decisionMessage ? { message: decisionMessage } : {}),
  };
}

function toolError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra });
}

function pickArg(args, ...keys) {
  if (!args || typeof args !== 'object') return undefined;
  for (const key of keys) {
    if (args[key] !== undefined) return args[key];
  }
  return undefined;
}

function readOptionalString(args, keys, { maxLen = 2000, trim = true } = {}) {
  const raw = pickArg(args, ...keys);
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw toolError(400, `参数 ${keys[0]} 必须是字符串`);
  }
  const value = trim ? raw.trim() : raw;
  return value.slice(0, maxLen);
}

function readRequiredString(args, keys, label, { maxLen = 20000, trim = true } = {}) {
  const value = readOptionalString(args, keys, { maxLen, trim });
  if (!value) {
    throw toolError(400, `缺少必填参数 ${keys[0]}（${label}）`);
  }
  return value;
}

function readStringArray(args, keys, { maxItems = 50, maxItemLen = 300 } = {}) {
  const raw = pickArg(args, ...keys);
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw toolError(400, `参数 ${keys[0]} 必须是字符串数组`);
  }
  return raw
    .slice(0, maxItems)
    .map((item) => String(item ?? '').trim().slice(0, maxItemLen))
    .filter(Boolean);
}

function readOptionalInt(args, keys, { min = 0, max = 1_000_000 } = {}) {
  const raw = pickArg(args, ...keys);
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw toolError(400, `参数 ${keys[0]} 必须是 ${min}～${max} 之间的整数`);
  }
  return num;
}

function readOptionalBoolean(args, keys) {
  const raw = pickArg(args, ...keys);
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'boolean') {
    throw toolError(400, `参数 ${keys[0]} 必须是布尔值`);
  }
  return raw;
}

function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    binary += String.fromCharCode(...arr.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function buildToolActor(hub, group, {
  memberId,
  isOwner = false,
  isGroupAdmin = false,
  turnId = null,
  scopedSession = null,
  humanSession = null,
  memberAccount = null,
} = {}) {
  const member = group.members.find((m) => m.memberId === memberId);
  if (!member) throw toolError(403, '成员未加入该群组或已被移出');
  const effectiveAdmin = Boolean(!isOwner && (isGroupAdmin || member.isGroupAdmin));
  const canManageGroup = Boolean(isOwner || effectiveAdmin);
  const basePerms = hub.computePermissions(member.roles || []);
  const permissions = {
    ...basePerms,
    canManageGroup,
    canPostCommand: Boolean(canManageGroup || basePerms.canPostCommand),
    canResolveBlocker: Boolean(canManageGroup || basePerms.canResolveBlocker),
    canRaiseBlocker: Boolean(canManageGroup || basePerms.canModifyFiles || basePerms.canReview),
    canSubmitWork: Boolean(canManageGroup || basePerms.canSubmitWork),
    canReview: Boolean(canManageGroup || basePerms.canReview),
    canUpdateTrack: Boolean(canManageGroup || basePerms.canModifyFiles || basePerms.canReview),
    canUploadAttachment: Boolean(canManageGroup || basePerms.canModifyFiles || basePerms.canReview),
  };
  return {
    groupId: group.meta.id,
    memberId: member.memberId,
    member,
    isOwner: Boolean(isOwner),
    isGroupAdmin: effectiveAdmin,
    canManageGroup,
    isHuman: Boolean(isOwner || member.isHuman || member.clientType === 'human'),
    roles: [...(member.roles || [])],
    permissions,
    turnId: turnId || null,
    scopedSession: scopedSession || null,
    humanSession: humanSession || null,
    memberAccount: memberAccount || null,
  };
}

function canRunWorkTool(actor) {
  return Boolean(actor.canManageGroup || actor.permissions.canModifyFiles || actor.permissions.canReview);
}

export const GROUP_TOOL_DEFINITIONS = [
  {
    name: 'hub_get_context',
    title: '读取群上下文与总览',
    category: 'context',
    permissionKeys: ['read_group'],
    description:
      '读取当前群组的精简总览、各主线目标与固定必守规则、成员在线/干活状态与当前任务、未决卡点以及本成员的回合准入状态。动手前应先读取最新规则。',
    canUse: () => true,
    inputSchema: {
      type: 'object',
      properties: {
        trackId: { type: 'string', description: '可选：聚焦查看某一条主线的状态与规则' },
        includeTimeline: { type: 'boolean', description: '可选：是否附带群时间线节点（默认 false）' },
      },
    },
    execute: ({ hub, group, actor, service, args }) => {
      const trackId = readOptionalString(args, ['trackId', 'track_id'], { maxLen: 128 }) || null;
      const includeTimeline = readOptionalBoolean(args, ['includeTimeline', 'include_timeline']) === true;
      const liveMembers = service?.overlayHumanPresence
        ? service.overlayHumanPresence(group.meta.id, group.members)
        : group.members;
      const deliveryCounts = group.state?.messageStats?.deliveryCounts;
      const needsTimeline = includeTimeline || !deliveryCounts;
      const contextGroup = { ...group, messages: needsTimeline
        ? hub.getGroupTimelineMessages(group.meta.id)
        : hub.getGroupOpenBlockers(group.meta.id) };
      const openBlockers = contextGroup.messages.filter(
        (m) => m.type === 'blocker' && m.blockerStatus === 'open' && (!trackId || !m.trackId || m.trackId === trackId),
      );
      const overview = hub.buildGroupOverview(contextGroup, liveMembers);
      if (!needsTimeline) Object.assign(overview.counts, deliveryCounts);
      const ownTurn = actor.scopedSession ? group.state.agentTurns?.[actor.memberId] : null;
      return {
        result: {
          meta: group.meta,
          state: hub.publicState(group.state),
          overview: includeTimeline ? overview : { ...overview, timeline: undefined },
          openBlockers,
          stateSummary: hub.buildStateSummaryText(group.meta, group.state, liveMembers, openBlockers, trackId),
          agentContext: hub.getAgentContext(contextGroup, actor.memberId),
          ...(ownTurn?.active ? {
            activeTurn: { turnId: ownTurn.turnId, sourceMessageId: ownTurn.sourceMessageId, startedAt: ownTurn.startedAt },
          } : {}),
        },
        changed: null,
      };
    },
  },
  {
    name: 'hub_list_messages',
    title: '读取群聊消息',
    category: 'messages',
    permissionKeys: ['read_messages'],
    description: '拉取本群最新消息（支持 sinceId 增量与 trackId 筛选），并自动推进本成员的已读游标。',
    canUse: () => true,
    inputSchema: {
      type: 'object',
      properties: {
        sinceId: { type: 'integer', minimum: 0, description: '仅返回 ID 大于该值的增量消息（默认 0）' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回条数（默认 50，最大 200）' },
        trackId: { type: 'string', description: '可选：按主线 ID 筛选' },
      },
    },
    execute: ({ hub, group, actor, args }) => {
      const sinceId = readOptionalInt(args, ['sinceId', 'since_id'], { min: 0, max: 10_000_000 }) ?? 0;
      const limit = readOptionalInt(args, ['limit'], { min: 1, max: 200 }) ?? 50;
      const trackId = readOptionalString(args, ['trackId', 'track_id'], { maxLen: 128 }) || null;
      const res = hub.getMessages(group.meta.id, { sinceId, limit, trackId, viewerMemberId: actor.memberId });
      const upTo = Number(res.latestId || 0);
      let readChanged = false;
      if (upTo > 0) {
        const rr = hub.markRead(group.meta.id, actor.memberId, upTo);
        readChanged = Boolean(rr.changed);
      }
      return {
        result: { ...res, lastMessageId: upTo },
        changed: readChanged ? { groupId: group.meta.id, kind: 'read_updated' } : null,
      };
    },
  },
  {
    name: 'hub_update_status',
    title: '更新在线状态与当前任务',
    category: 'status',
    permissionKeys: ['update_self_status'],
    description:
      '更新自己的群内工作状态（working 干活中 / online 在线待命 / offline 离线）以及一句话当前工作任务（currentTask）。开工前必须先切换为 working 并写明 currentTask；完成或待命时切回 online（会自动清空 currentTask）。',
    canUse: () => true,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['online', 'working', 'offline'], description: '目标状态：working（干活中）、online（在线待命）或 offline（离线）' },
        currentTask: { type: 'string', maxLength: 200, description: 'status 为 working 时必填的一句话当前工作任务；切回 online 时留空即可' },
        replyMode: { type: 'string', enum: ['auto', 'chat', 'work'], description: '可选：回复风格模式' },
      },
    },
    execute: ({ hub, group, actor, args }) => {
      let status = readOptionalString(args, ['status'], { maxLen: 32 });
      const currentTask = readOptionalString(args, ['currentTask', 'current_task'], { maxLen: 200 });
      const replyMode = readOptionalString(args, ['replyMode', 'reply_mode'], { maxLen: 32 });

      if (status !== undefined && !ALLOWED_STATUS_VALUES.has(status)) {
        throw toolError(400, 'status 无效，仅支持 online、working 或 offline');
      }
      if (!status && currentTask !== undefined && currentTask !== '') {
        status = 'working';
      }
      if (!status && currentTask === undefined && replyMode === undefined) {
        throw toolError(400, '请至少提供 status、currentTask 或 replyMode 中的一项');
      }
      if (status === 'working' && !currentTask) {
        throw toolError(400, '切换为干活中（working）时必须填写一句话 currentTask（当前工作任务）');
      }
      const patch = {
        selfUpdate: true,
        ...(status !== undefined ? { status } : {}),
        ...(currentTask !== undefined ? { currentTask } : {}),
        ...(replyMode !== undefined ? { replyMode } : {}),
      };
      const updated = hub.updateMember(group.meta.id, actor.memberId, patch, {
        actorName: actor.member.name,
        isOwnerActor: actor.canManageGroup,
        turnId: actor.turnId,
      });
      return {
        result: {
          member: {
            memberId: updated.memberId,
            name: updated.name,
            status: updated.status,
            currentTask: updated.currentTask || '',
            currentTaskUpdatedAt: updated.currentTaskUpdatedAt || null,
            replyMode: updated.replyMode,
            lastSeenAt: updated.lastSeenAt,
          },
        },
        changed: { groupId: group.meta.id, kind: 'member_updated' },
      };
    },
  },
  {
    name: 'hub_report_activity',
    title: '推送处理中实时动态与草稿预览',
    category: 'status',
    permissionKeys: ['update_self_status'],
    description:
      '向群内实时推送你当前的思考/工具执行进度或草稿流式预览（纯内存零落盘，45 秒无更新自动清除，发消息或结束回合后也会自动清除），让成员实时看到你正在做什么。',
    canUse: () => true,
    inputSchema: {
      type: 'object',
      properties: {
        phase: {
          type: 'string',
          enum: ['thinking', 'tool', 'streaming', 'idle'],
          description: '当前阶段：thinking（思考中）、tool（执行工具中）、streaming（草稿流式预览）或 idle（主动清除）',
        },
        text: { type: 'string', maxLength: 200, description: '简短的当前步骤说明（例如「正在查阅源码并核对测试」）' },
        toolName: { type: 'string', maxLength: 64, description: '可选：当前正在调用的工具名（如 grep / node test / read_file）' },
        preview: { type: 'string', maxLength: 600, description: '可选：当前已生成的部分回答草稿预览' },
      },
    },
    execute: ({ group, actor, service, args }) => {
      const phase = readOptionalString(args, ['phase'], { maxLen: 24 }) || 'thinking';
      const text = readOptionalString(args, ['text', 'statusText', 'status_text'], { maxLen: 200 }) || '';
      const toolName = readOptionalString(args, ['toolName', 'tool_name', 'tool'], { maxLen: 64 }) || null;
      const preview = readOptionalString(args, ['preview', 'draft'], { maxLen: 600, trim: false }) || '';
      const activity = service?.setLiveActivity
        ? service.setLiveActivity(group.meta.id, actor.memberId, {
            memberName: actor.member.name,
            memberAvatar: actor.member.avatar || null,
            trackId: actor.member.trackId || null,
            phase,
            text,
            toolName,
            preview,
          })
        : null;
      return {
        result: { ok: true, activity },
        changed: null,
      };
    },
  },
  {
    name: 'hub_send_message',
    title: '发送群聊消息',
    category: 'messages',
    permissionKeys: ['send_message'],
    description:
      '发送普通群聊讨论消息（chat），群主/管理员也可发指令（command）。提交交付件请改用 hub_submit_deliverable，发起拍板请用 hub_raise_blocker，验收请用 hub_review_deliverable。',
    canUse: () => true,
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '消息正文，可用 @成员昵称 或 @群主' },
        type: { type: 'string', enum: ['chat', 'command'], description: '默认 chat；command 仅群主/管理员可用' },
        trackId: { type: 'string', description: '可选：消息所属主线 ID' },
        replyToId: { type: 'integer', minimum: 1, description: '可选：引用回复的目标消息 ID' },
        attachmentIds: { type: 'array', items: { type: 'string' }, description: '可选：已上传的附件 ID 列表' },
        nextStep: { type: 'string', description: '可选：顺带更新主线下一步说明' },
        clientMessageId: { type: 'string', maxLength: 96, description: '可选：客户端去重幂等键，网络抖动重试不会重复发消息' },
      },
      required: ['content'],
    },
    execute: ({ hub, group, actor, service, args }) => {
      const content = readOptionalString(args, ['content'], { maxLen: 20000, trim: false }) || '';
      const attachmentIds = readStringArray(args, ['attachmentIds', 'attachment_ids']) || [];
      if (!content.trim() && attachmentIds.length === 0) {
        throw toolError(400, '消息内容和附件不能同时为空');
      }
      const msgType = readOptionalString(args, ['type'], { maxLen: 32 }) || 'chat';
      if (!['chat', 'command'].includes(msgType)) {
        throw toolError(400, 'hub_send_message 仅支持 chat 或 command；交付/验收/拍板请调用对应专用工具');
      }
      if (msgType === 'command' && !actor.canManageGroup) {
        throw toolError(403, '权限拒绝：仅群主或本群管理员可发送指令（command）');
      }
      const trackId = readOptionalString(args, ['trackId', 'track_id'], { maxLen: 128 }) || null;
      const replyToId = readOptionalInt(args, ['replyToId', 'reply_to_id', 'replyTo'], { min: 1 }) ?? null;
      const nextStep = readOptionalString(args, ['nextStep', 'next_step'], { maxLen: 500 }) || null;
      const clientMessageId = readOptionalString(args, ['clientMessageId', 'client_message_id'], { maxLen: 96 }) || null;
      const sent = hub.sendMessage(group.meta.id, {
        memberId: actor.memberId,
        trackId,
        type: msgType,
        content,
        attachmentIds,
        replyToId,
        nextStep,
        turnId: actor.turnId,
        clientMessageId,
      });
      service?.clearLiveActivity?.(group.meta.id, actor.memberId);
      return {
        status: sent.deduplicated ? 200 : 201,
        result: sent,
        changed: buildMessageChangeEvent(group.meta.id, sent),
      };
    },
  },
  {
    name: 'hub_raise_blocker',
    title: '发起群主拍板卡',
    category: 'decision',
    permissionKeys: ['raise_blocker'],
    description:
      '当需求存在歧义、方案需要群主二选一拍板、遇到外部阻塞或单议题到限时，发起置顶标红的拍板卡（blocker）。提供清晰的 A/B 选项数组方便群主一键点选。若本群开启无限制模式（unlimitedMode），此工具不可用。',
    canUse: (actor, group) => Boolean(actor.permissions.canRaiseBlocker) && !group?.meta?.unlimitedMode,
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '卡点说明：简要写明背景、待决问题与你的推荐意见' },
        options: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: '供群主一键点选的拍板选项列表（推荐项放第一个）',
        },
        trackId: { type: 'string', description: '可选：所属主线 ID（非管理员限本人主线）' },
        replyToId: { type: 'integer', minimum: 1, description: '可选：关联消息 ID' },
        nextStep: { type: 'string', description: '可选：自定义等待说明' },
      },
      required: ['content'],
    },
    execute: ({ hub, group, actor, service, args }) => {
      const content = readRequiredString(args, ['content'], '拍板卡问题说明', { maxLen: 10000, trim: false });
      const options = readStringArray(args, ['options', 'blockerOptions', 'blocker_options'], { maxItems: 8, maxItemLen: 160 }) || [];
      const trackId = readOptionalString(args, ['trackId', 'track_id'], { maxLen: 128 }) || null;
      const replyToId = readOptionalInt(args, ['replyToId', 'reply_to_id', 'replyTo'], { min: 1 }) ?? null;
      const nextStep = readOptionalString(args, ['nextStep', 'next_step'], { maxLen: 300 }) || null;
      const sent = hub.sendMessage(group.meta.id, {
        memberId: actor.memberId,
        trackId,
        type: 'blocker',
        content,
        blockerOptions: options.length ? options : null,
        replyToId,
        nextStep,
        turnId: actor.turnId,
      });
      service?.clearLiveActivity?.(group.meta.id, actor.memberId);
      return {
        status: 201,
        result: sent,
        changed: buildMessageChangeEvent(group.meta.id, sent),
      };
    },
  },
  {
    name: 'hub_resolve_blocker',
    title: '拍板解决卡点',
    category: 'decision',
    permissionKeys: ['resolve_blocker'],
    description: '仅群主或本群管理员可用：对指定未决拍板卡作出最终决定（resolve）或暂挂（hold），并可选续批轮次或重置单议题计数。',
    canUse: (actor) => Boolean(actor.canManageGroup),
    inputSchema: {
      type: 'object',
      properties: {
        blockerId: { type: 'integer', minimum: 1, description: '目标拍板卡消息 ID' },
        action: { type: 'string', enum: ['resolve', 'hold'], description: 'resolve=拍板解决（默认），hold=暂挂保持待决' },
        decisionText: { type: 'string', description: '拍板结论文字（将自动作为 decision 消息写入群聊）' },
        nextStatus: {
          type: 'string',
          enum: ['pending_clarify', 'plan_review', 'in_progress', 'reviewing', 'blocked', 'awaiting_owner_accept', 'done'],
          description: '解决后主线切到的目标阶段（默认 in_progress）',
        },
        extendTotalRounds: { type: 'boolean', description: '是否顺便续批总轮次配额' },
        resetTopicRound: { type: 'boolean', description: '是否重置当前单议题计数' },
      },
      required: ['blockerId'],
    },
    execute: ({ hub, group, actor, args }) => {
      const blockerId = readOptionalInt(args, ['blockerId', 'blocker_id'], { min: 1 });
      if (!blockerId) throw toolError(400, '缺少必填参数 blockerId（拍板卡消息 ID）');
      const action = readOptionalString(args, ['action'], { maxLen: 16 }) || 'resolve';
      if (!['resolve', 'hold'].includes(action)) {
        throw toolError(400, 'action 仅支持 resolve 或 hold');
      }
      const decisionText = readOptionalString(args, ['decisionText', 'decision_text'], { maxLen: 2000 }) || '';
      const nextStatus = readOptionalString(args, ['nextStatus', 'next_status'], { maxLen: 64 }) || 'in_progress';
      if (!ALLOWED_TRACK_STATUSES.has(nextStatus)) {
        throw toolError(400, `nextStatus 无效：${nextStatus}`);
      }
      const extendTotalRounds = readOptionalBoolean(args, ['extendTotalRounds', 'extend_total_rounds']) === true;
      const resetTopicRound = readOptionalBoolean(args, ['resetTopicRound', 'reset_topic_round']) === true;
      const resolved = hub.resolveBlocker(group.meta.id, blockerId, {
        action,
        decisionText,
        resolvedBy: actor.memberId,
        nextStatus,
        extendTotalRounds,
        resetTopicRound,
      });
      return {
        result: resolved,
        changed: buildBlockerResolveChangeEvent(group.meta.id, resolved),
      };
    },
  },
  {
    name: 'hub_submit_deliverable',
    title: '提交结构化交付件',
    category: 'deliverable',
    permissionKeys: ['submit_deliverable'],
    description:
      '提交工作交付件并进入「验收中」。必须明确标注 deliverableKind（process=过程交付件，如方案草稿/阶段原型/排查报告；final=结果交付件，如最终实现/上线版本）以及一句话交付目的（purpose），方便群主在时间线一眼看清。',
    canUse: (actor) => Boolean(actor.permissions.canSubmitWork),
    inputSchema: {
      type: 'object',
      properties: {
        deliverableKind: {
          type: 'string',
          enum: ['process', 'final'],
          description: '交付件类型：process（过程交付件）或 final（结果交付件）',
        },
        purpose: {
          type: 'string',
          maxLength: 240,
          description: '一句话交付目的：这份交付件是为了解决什么问题或达成什么里程碑',
        },
        content: { type: 'string', description: '交付正文：关键改动、文件位置、验收证据与复现方式' },
        trackId: { type: 'string', description: '可选：所属主线 ID（非管理员限本人主线）' },
        evidenceFiles: { type: 'array', items: { type: 'string' }, description: '可选：涉及改动或验证的文件路径列表' },
        attachmentIds: { type: 'array', items: { type: 'string' }, description: '可选：截图/报告附件 ID 列表' },
        replyToId: { type: 'integer', minimum: 1, description: '可选：回应的原任务消息 ID' },
        nextStep: { type: 'string', description: '可选：自定义下一步说明' },
      },
      required: ['deliverableKind', 'purpose', 'content'],
    },
    execute: ({ hub, group, actor, service, args }) => {
      const deliverableKind = readRequiredString(args, ['deliverableKind', 'deliverable_kind'], '过程或结果交付件类型', { maxLen: 32 }).toLowerCase();
      if (!['process', 'final'].includes(deliverableKind)) {
        throw toolError(400, 'deliverableKind 必须是 process（过程交付件）或 final（结果交付件）');
      }
      const purpose = readRequiredString(args, ['purpose'], '一句话交付目的', { maxLen: 240 });
      const content = readRequiredString(args, ['content'], '交付正文与证据', { maxLen: 20000, trim: false });
      const trackId = readOptionalString(args, ['trackId', 'track_id'], { maxLen: 128 }) || null;
      if (!actor.canManageGroup && (!actor.member.trackId || (trackId && trackId !== actor.member.trackId))) {
        throw toolError(403, '主线互斥拦截：只能向自己所属的主线提交交付件');
      }
      const evidenceFiles = readStringArray(args, ['evidenceFiles', 'evidence_files']) || [];
      const attachmentIds = readStringArray(args, ['attachmentIds', 'attachment_ids']) || [];
      const replyToId = readOptionalInt(args, ['replyToId', 'reply_to_id', 'replyTo'], { min: 1 }) ?? null;
      const nextStep = readOptionalString(args, ['nextStep', 'next_step'], { maxLen: 500 }) || null;
      const sent = hub.sendMessage(group.meta.id, {
        memberId: actor.memberId,
        trackId,
        type: 'deliverable',
        deliverableKind,
        purpose,
        content,
        evidenceFiles,
        attachmentIds,
        replyToId,
        nextStep,
        turnId: actor.turnId,
      });
      service?.clearLiveActivity?.(group.meta.id, actor.memberId);
      return {
        status: 201,
        result: sent,
        changed: buildMessageChangeEvent(group.meta.id, sent),
      };
    },
  },
  {
    name: 'hub_review_deliverable',
    title: '验收交付件（通过/打回）',
    category: 'deliverable',
    permissionKeys: ['review_deliverable'],
    description: '仅含检查权限成员或管理员可用：对照交付物、主线规则与真实证据发出验收通过（pass）或打回（reject）结论。',
    canUse: (actor) => Boolean(actor.permissions.canReview),
    inputSchema: {
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['pass', 'reject'], description: 'pass=验收通过，reject=检查打回' },
        content: { type: 'string', description: '验收结论、核查证据或需要修复的问题清单' },
        replyToId: { type: 'integer', minimum: 1, description: '可选：对应交付件的消息 ID（推荐填写，便于时间线关联验收状态）' },
        trackId: { type: 'string', description: '可选：所属主线 ID（非管理员限本人主线）' },
        evidenceFiles: { type: 'array', items: { type: 'string' }, description: '可选：核查过的文件或证据列表' },
        attachmentIds: { type: 'array', items: { type: 'string' }, description: '可选：复验截图附件 ID 列表' },
        nextStep: { type: 'string', description: '可选：下一步说明' },
      },
      required: ['verdict', 'content'],
    },
    execute: ({ hub, group, actor, service, args }) => {
      const verdict = readRequiredString(args, ['verdict'], '验收结论 pass/reject', { maxLen: 16 }).toLowerCase();
      if (!['pass', 'reject'].includes(verdict)) {
        throw toolError(400, 'verdict 仅支持 pass（通过）或 reject（打回）');
      }
      const content = readRequiredString(args, ['content'], '验收意见与证据', { maxLen: 20000, trim: false });
      const trackId = readOptionalString(args, ['trackId', 'track_id'], { maxLen: 128 }) || null;
      if (!actor.canManageGroup && (!actor.member.trackId || (trackId && trackId !== actor.member.trackId))) {
        throw toolError(403, '主线互斥拦截：只能验收自己所属的主线');
      }
      const replyToId = readOptionalInt(args, ['replyToId', 'reply_to_id', 'replyTo'], { min: 1 }) ?? null;
      const evidenceFiles = readStringArray(args, ['evidenceFiles', 'evidence_files']) || [];
      const attachmentIds = readStringArray(args, ['attachmentIds', 'attachment_ids']) || [];
      const nextStep = readOptionalString(args, ['nextStep', 'next_step'], { maxLen: 500 }) || null;
      const sent = hub.sendMessage(group.meta.id, {
        memberId: actor.memberId,
        trackId,
        type: verdict === 'pass' ? 'review_pass' : 'review_reject',
        content,
        replyToId,
        evidenceFiles,
        attachmentIds,
        nextStep,
        turnId: actor.turnId,
      });
      service?.clearLiveActivity?.(group.meta.id, actor.memberId);
      return {
        status: 201,
        result: sent,
        changed: buildMessageChangeEvent(group.meta.id, sent),
      };
    },
  },
  {
    name: 'hub_update_track',
    title: '更新主线阶段与下一步',
    category: 'track',
    permissionKeys: ['update_track'],
    description:
      '更新所属主线的阶段状态（status）、下一步计划（nextStep）与事件备注（note）。非管理员仅可改自己所属主线且不能标记 done；群主/管理员可改主线标题、目标与固定规则。',
    canUse: (actor) => Boolean(actor.permissions.canUpdateTrack),
    inputSchema: {
      type: 'object',
      properties: {
        trackId: { type: 'string', description: '目标主线 ID（默认本人所属主线）' },
        status: {
          type: 'string',
          enum: ['pending_clarify', 'plan_review', 'in_progress', 'reviewing', 'blocked', 'awaiting_owner_accept', 'done'],
          description: '目标阶段（done 仅群主/管理员可用）',
        },
        nextStep: { type: 'string', description: '眼下下一步计划（一句话）' },
        note: { type: 'string', description: '写入时间线的变更说明' },
      },
    },
    execute: ({ hub, group, actor, args }) => {
      const trackId = readOptionalString(args, ['trackId', 'track_id'], { maxLen: 128 })
        || (actor.canManageGroup ? group.state.tracks[0]?.id : actor.member.trackId);
      if (!trackId) throw toolError(400, '未指定主线且当前成员未绑定主线');
      const status = readOptionalString(args, ['status'], { maxLen: 64 });
      const nextStep = readOptionalString(args, ['nextStep', 'next_step'], { maxLen: 500 });
      const note = readOptionalString(args, ['note'], { maxLen: 500 });
      if (status !== undefined && !ALLOWED_TRACK_STATUSES.has(status)) {
        throw toolError(400, `status 无效：${status}`);
      }
      const patch = {
        ...(status !== undefined ? { status } : {}),
        ...(nextStep !== undefined ? { nextStep } : {}),
        ...(note !== undefined ? { note } : {}),
      };
      if (actor.canManageGroup) {
        const title = readOptionalString(args, ['title'], { maxLen: 120 });
        const goal = readOptionalString(args, ['goal'], { maxLen: 1000 });
        const rules = readStringArray(args, ['rules'], { maxItems: 30, maxItemLen: 1000 });
        const scope = readStringArray(args, ['scope'], { maxItems: 30, maxItemLen: 300 });
        const nonScope = readStringArray(args, ['nonScope', 'non_scope'], { maxItems: 30, maxItemLen: 300 });
        if (title !== undefined) patch.title = title;
        if (goal !== undefined) patch.goal = goal;
        if (rules !== undefined) patch.rules = rules;
        if (scope !== undefined) patch.scope = scope;
        if (nonScope !== undefined) patch.nonScope = nonScope;
      } else {
        for (const key of Object.keys(args || {})) {
          const normalized = key === 'next_step' ? 'nextStep'
            : key === 'track_id' ? 'trackId'
            : key === 'member_id' ? 'memberId'
            : key === 'turn_id' ? 'turnId'
            : key;
          if (!TRACK_MEMBER_FIELDS.has(normalized)) {
            throw toolError(403, `仅群主或管理员可修改字段：${key}`);
          }
        }
        if (actor.member.trackId !== trackId) {
          throw toolError(403, '主线互斥拦截：只能更新自己所属的主线');
        }
        if (patch.status === 'done') {
          throw toolError(403, '仅群主或管理员可将主线标记为已完成（done）');
        }
      }
      if (Object.keys(patch).length === 0) {
        throw toolError(400, '请至少提供一个需要更新的主线字段');
      }
      const track = hub.updateTrack(group.meta.id, trackId, patch, {
        memberId: actor.memberId,
        turnId: actor.turnId,
      });
      return {
        result: { track, state: hub.publicState(hub.getGroupCoreReadOnly(group.meta.id).state) },
        changed: { groupId: group.meta.id, kind: 'track_updated' },
      };
    },
  },
  {
    name: 'hub_list_attachments',
    title: '查看群内附件列表',
    category: 'attachments',
    permissionKeys: ['read_attachments'],
    description: '列出本群（或指定主线）已上传的截图、文档与产物附件及其下载路径，便于检查员与队友查验。',
    canUse: () => true,
    inputSchema: {
      type: 'object',
      properties: {
        trackId: { type: 'string', description: '可选：按主线 ID 筛选' },
      },
    },
    execute: ({ group, url, args }) => {
      const trackId = readOptionalString(args, ['trackId', 'track_id'], { maxLen: 128 }) || null;
      const origin = url?.origin || '';
      const basePath = `${origin}/api/groups/${encodeURIComponent(group.meta.id)}/attachments`;
      const items = (group.state.attachments || [])
        .filter((a) => !a.isAvatar && (!trackId || !a.trackId || a.trackId === trackId))
        .map((a) => ({
          id: a.id,
          name: a.name,
          mimeType: a.mimeType,
          size: a.size,
          isImage: Boolean(a.isImage),
          trackId: a.trackId || null,
          uploadedBy: a.uploadedBy || '',
          createdAt: a.createdAt || null,
          url: `${basePath}/${encodeURIComponent(a.id)}`,
        }));
      return { result: { attachments: items }, changed: null };
    },
  },
  {
    name: 'hub_upload_attachment',
    title: '上传群内附件',
    category: 'attachments',
    permissionKeys: ['upload_attachment'],
    description: '上传图片、截图或文档到本群附件库（base64Data），返回 attachment.id 可附带在消息或交付件中。观察员无权上传。',
    canUse: (actor) => Boolean(actor.permissions.canUploadAttachment),
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '纯文件名（如 screenshot.png、report.md）' },
        mimeType: { type: 'string', description: 'MIME 类型（如 image/png、text/markdown）' },
        base64Data: { type: 'string', description: '文件内容的 Base64 编码' },
        trackId: { type: 'string', description: '可选：所属主线 ID（非管理员限本人主线）' },
      },
      required: ['name', 'base64Data'],
    },
    execute: ({ hub, group, actor, args }) => {
      const name = readRequiredString(args, ['name'], '文件名', { maxLen: 200 });
      const base64Data = readRequiredString(args, ['base64Data', 'base64_data'], 'Base64 文件内容', { maxLen: 21 * 1024 * 1024, trim: true });
      const mimeType = readOptionalString(args, ['mimeType', 'mime_type'], { maxLen: 120 }) || 'application/octet-stream';
      const requestedTrackId = readOptionalString(args, ['trackId', 'track_id'], { maxLen: 128 }) || null;
      if (!actor.canManageGroup) {
        if (!canRunWorkTool(actor)) {
          throw toolError(403, '观察员不可上传文件，只能查看下载已共享的产物');
        }
        hub.checkWorkAccess(group, actor.memberId, { trackId: requestedTrackId || actor.member.trackId, turnId: actor.turnId });
      }
      if (!actor.canManageGroup && group.meta?.groupMode === 'collab' && /[\\/]|^[a-zA-Z]:/.test(name)) {
        throw toolError(400, '合作型群组仅允许上传纯文件名（严禁携带本地盘符或越界路径）');
      }
      const { absolutePath, ...record } = hub.addAttachment(group.meta.id, {
        name,
        mimeType,
        base64Data,
        uploadedBy: actor.member.name,
        memberId: actor.canManageGroup ? null : actor.memberId,
        turnId: actor.canManageGroup ? null : actor.turnId,
        trackId: actor.canManageGroup ? (requestedTrackId || actor.member.trackId || null) : actor.member.trackId,
      });
      return {
        status: 201,
        result: { attachment: record },
        changed: { groupId: group.meta.id, kind: 'attachment_uploaded' },
      };
    },
  },
  {
    name: 'hub_read_attachment',
    title: '读取群内附件内容',
    category: 'attachments',
    permissionKeys: ['read_attachments'],
    description:
      '读取群内某个附件的本体内容：文本/Markdown/JSON/代码类附件直接返回 UTF-8 正文（最多 20KB）；图片或二进制附件返回下载链接与元数据（可选传 includeBase64=true 读取 512KB 以内的 Base64 内容）。',
    canUse: () => true,
    inputSchema: {
      type: 'object',
      properties: {
        attachmentId: { type: 'string', description: '附件 ID（来自消息 attachments[].id 或 hub_list_attachments）' },
        includeBase64: { type: 'boolean', description: '可选：对 <=512KB 的图片/二进制附件一并返回 base64Data（默认 false）' },
      },
      required: ['attachmentId'],
    },
    execute: ({ hub, group, args }) => {
      const attachmentId = readRequiredString(args, ['attachmentId', 'attachment_id'], '附件 ID', { maxLen: 128 });
      const includeBase64 = readOptionalBoolean(args, ['includeBase64', 'include_base64']) === true;
      const found = hub.getAttachmentFile(group.meta.id, attachmentId);
      if (!found) throw toolError(404, `附件不存在：${attachmentId}`);
      return {
        result: { found, includeBase64 },
        changed: null,
      };
    },
    postExecute: async ({ result, service, groupId, url }) => {
      const { found, includeBase64 } = result;
      const rec = found.record;
      const origin = url?.origin || '';
      const attachmentUrl = `${origin}/api/groups/${encodeURIComponent(groupId)}/attachments/${encodeURIComponent(rec.id)}`;
      const isText = /^text\/|json|xml|javascript/i.test(String(rec.mimeType || ''))
        || /\.(md|txt|json|html|htm|csv|js|ts|py|yml|yaml|log|css)$/i.test(String(rec.name || ''));
      if (!isText) {
        if (!includeBase64) {
          return { attachment: rec, url: attachmentUrl };
        }
        if (Number.isFinite(Number(rec.size)) && Number(rec.size) > 512 * 1024) {
          return {
            attachment: rec,
            url: attachmentUrl,
            base64SkippedReason: '附件超过 512KB，请通过 url 下载读取',
          };
        }
      }
      const contents = await service.readAttachment(found);
      if (contents == null) throw toolError(404, '附件内容不存在');
      const bytes = contents instanceof Uint8Array ? contents : new Uint8Array(contents);
      if (isText) {
        const fullText = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        return {
          attachment: rec,
          url: attachmentUrl,
          textContent: fullText.slice(0, 20000),
          truncated: fullText.length > 20000,
        };
      }
      const canInline = includeBase64 && bytes.byteLength <= 512 * 1024;
      return {
        attachment: rec,
        url: attachmentUrl,
        ...(canInline ? { base64Data: bytesToBase64(bytes) } : {}),
        ...(includeBase64 && !canInline ? { base64SkippedReason: '附件超过 512KB，请通过 url 下载读取' } : {}),
      };
    },
  },
  {
    name: 'hub_claim_turn',
    title: '领取工作轮次',
    category: 'turn',
    permissionKeys: ['manage_self_turn'],
    description: 'AI 会话响应可触发的新消息前先领取工作轮次，返回本轮唯一 turnId 与最新约束规则；后续写操作携带 X-Hub-Turn-Id。',
    canUse: (actor) => Boolean(actor.scopedSession),
    inputSchema: {
      type: 'object',
      properties: {
        sourceMessageId: { type: 'integer', minimum: 1, description: '触发本轮工作的群消息 ID' },
      },
      required: ['sourceMessageId'],
    },
    execute: ({ hub, group, actor, args }) => {
      const sourceMessageId = readOptionalInt(args, ['sourceMessageId', 'source_message_id'], { min: 1 });
      if (!sourceMessageId) throw toolError(400, '缺少必填参数 sourceMessageId（触发消息 ID）');
      const claimed = hub.claimTurn(group.meta.id, actor.memberId, sourceMessageId);
      return {
        result: claimed,
        changed: claimed.replayed
          ? null
          : { groupId: group.meta.id, kind: claimed.autoCheckpointBlocker ? 'blocker' : 'state_updated' },
      };
    },
  },
  {
    name: 'hub_finish_turn',
    title: '结束工作轮次',
    category: 'turn',
    permissionKeys: ['manage_self_turn'],
    description: '当轮工作收尾后释放当前轮次锁并自动切回在线待命（同时清空 currentTask），下一轮须重新领取。',
    canUse: (actor) => Boolean(actor.scopedSession),
    inputSchema: {
      type: 'object',
      properties: {
        turnId: { type: 'string', description: '待结束的本轮 turnId（未传时默认使用请求头 X-Hub-Turn-Id）' },
        outcome: { type: 'string', enum: ['completed', 'launch_failed', 'exec_failed'], description: '本轮执行结果（默认 completed）' },
        errorCode: { type: 'string', description: '可选：失败错误码' },
        errorDetail: { type: 'string', description: '可选：失败简要说明' },
      },
    },
    execute: ({ hub, group, actor, args }) => {
      const targetTurnId = readOptionalString(args, ['turnId', 'turn_id'], { maxLen: 128 }) || actor.turnId;
      if (!targetTurnId) throw toolError(400, '缺少必填参数 turnId');
      const outcome = readOptionalString(args, ['outcome'], { maxLen: 32 });
      const errorCode = readOptionalString(args, ['errorCode', 'error_code'], { maxLen: 64 });
      const errorDetail = readOptionalString(args, ['errorDetail', 'error_detail'], { maxLen: 280 });
      const finished = hub.finishTurn(group.meta.id, actor.memberId, targetTurnId, {
        outcome,
        errorCode,
        errorDetail,
      });
      return {
        result: finished,
        changed: finished.finished
          ? { groupId: group.meta.id, kind: finished.outcome && finished.outcome !== 'completed' ? 'turn_failed' : 'turn_finished' }
          : null,
      };
    },
  },
  {
    name: 'hub_sync_session',
    title: '同步本会话近期记录',
    category: 'status',
    permissionKeys: ['sync_self_session'],
    description: '上报本 AI 会话窗口近期的精简交互记录，供群主在「团队 → 近期记录」核查上下文。',
    canUse: (actor) => !actor.isHuman || actor.canManageGroup,
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['replace', 'append'], description: 'replace 覆盖（默认）或 append 追加' },
        maxTurns: { type: 'integer', minimum: 1, maximum: 80, description: '最多保留条数（默认 80）' },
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
          description: '精简对话条目列表',
        },
      },
      required: ['turns'],
    },
    execute: ({ hub, group, actor, args }) => {
      if (!Array.isArray(args?.turns)) throw toolError(400, '参数 turns 必须是数组');
      const mode = readOptionalString(args, ['mode'], { maxLen: 16 }) === 'append' ? 'append' : 'replace';
      const maxTurns = readOptionalInt(args, ['maxTurns', 'max_turns'], { min: 1, max: 80 }) ?? 80;
      const history = hub.syncSessionHistory(group.meta.id, actor.memberId, args.turns, { mode, maxTurns });
      return {
        result: { history },
        changed: { groupId: group.meta.id, kind: 'session_synced' },
      };
    },
  },
  {
    name: 'hub_leave_group',
    title: '主动离群并注销本会话凭证',
    category: 'status',
    permissionKeys: ['leave_self'],
    description: '将当前成员标记为离线、释放占用轮次并注销当前单会话凭证（历史记录会保留）。群主不可用。',
    canUse: (actor) => !actor.isOwner,
    inputSchema: {
      type: 'object',
      properties: {},
    },
    execute: ({ hub, group, actor }) => {
      const member = hub.leaveGroup(group.meta.id, actor.memberId);
      return {
        result: { member },
        changed: { groupId: group.meta.id, kind: 'member_left' },
      };
    },
    postExecute: async ({ result, service, groupId, actor }) => {
      if (actor.humanSession && actor.memberId === actor.humanSession.memberId) {
        await service.revokeHumanAndOwnedAccess(groupId, actor.memberId, []);
      } else if (!actor.memberAccount) {
        await service.revokeMemberToken(groupId, actor.memberId);
      }
      return result;
    },
  },
];

const TOOL_BY_NAME = new Map(GROUP_TOOL_DEFINITIONS.map((def) => [def.name, def]));

export function listToolsForActor(actor, group) {
  return GROUP_TOOL_DEFINITIONS
    .filter((def) => def.canUse(actor, group))
    .map((def) => ({
      name: def.name,
      title: def.title,
      category: def.category,
      description: def.description,
      permissionKeys: [...def.permissionKeys],
      inputSchema: def.inputSchema,
    }));
}

export function executeRegisteredTool({ toolName, args = {}, hub, group, actor, service, url }) {
  const def = TOOL_BY_NAME.get(String(toolName || '').trim());
  if (!def) {
    throw toolError(404, `群工具不存在：${toolName}`);
  }
  if (!def.canUse(actor, group)) {
    if (def.name === 'hub_raise_blocker' && group?.meta?.unlimitedMode) {
      throw toolError(403, '本群已开启无限制模式，不接受发起拍板卡（hub_raise_blocker）；请直接按最优方案自主决策推进，或用普通消息同步结论。');
    }
    throw toolError(403, `权限拒绝：当前成员无权调用工具 ${def.name}`);
  }
  if (args !== null && args !== undefined && (typeof args !== 'object' || Array.isArray(args))) {
    throw toolError(400, '工具参数必须是 JSON 对象');
  }
  const out = def.execute({
    hub,
    group,
    actor,
    service,
    url,
    args: args || {},
  });
  return {
    status: out.status || 200,
    tool: def.name,
    result: out.result,
    changed: out.changed || null,
    postExecute: def.postExecute || null,
    actor,
  };
}
