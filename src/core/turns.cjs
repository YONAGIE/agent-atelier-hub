'use strict';

const { computePermissions } = require('./presets.cjs');
const { hasExplicitAllMention } = require('./mentions.cjs');

const GATE_REASONS = {
  group_paused: '群主已暂停全群工作，请等待恢复',
  no_track: '该成员尚未分配主线',
  track_held: '主线已暂停或完成，请等待负责人确认',
  track_blocked: '主线有未处理的置顶卡点，请等待拍板',
  topic_limit: '单议题轮次已用尽，请等待负责人显式重开议题',
  total_limit: '主线总轮次已用尽，请等待负责人批准续轮',
  turn_active: '该成员已有未结束的轮次',
  turn_required: '该写入需要当前授权轮次 ID',
  stale_source: '该消息已被处理或早于本次恢复，请等待新的群消息',
  ineligible_source: '这条群消息没有为该成员发起新任务',
};

function latestMessageId(group) {
  if (Number.isSafeInteger(group?._latestMessageId)) return group._latestMessageId;
  return group.messages.at(-1)?.id || 0;
}

function getWakeCutoff(group, memberId) {
  const member = group.members.find((m) => m.memberId === memberId);
  const track = group.state.tracks.find((t) => t.id === member?.trackId);
  return Math.max(group.meta.wakeAfterMessageId || 0, track?.wakeAfterMessageId || 0, member?.wakeAfterMessageId || 0);
}

function retireTurn(state, member) {
  const current = state.agentTurns?.[member.memberId];
  if (!current?.active) return false;
  current.active = false;
  if (member.status === 'working') {
    member.status = 'online';
    member.currentTask = '';
    member.currentTaskUpdatedAt = null;
  }
  return true;
}

function trackBlockers(group, trackId) {
  const src = Array.isArray(group?._openBlockers) ? group._openBlockers : (group.messages || []);
  return src.filter((m) => m.type === 'blocker' && m.blockerStatus === 'open' && (!m.trackId || m.trackId === trackId));
}

function turnGateReason(group, track, blockers) {
  if (group.meta.paused) return 'group_paused';
  if (!track) return 'no_track';
  if (track.status === 'done') return 'track_held';
  if (group.meta.unlimitedMode) return null;
  if (Number(track.currentTotalRound || 0) >= Number(track.totalRoundBudget || track.maxTotalRounds || 20)) return 'total_limit';
  if (Number(track.currentTopicRound || 0) >= Number(track.maxTopicRounds || 3)) return 'topic_limit';
  if (blockers.length || track.status === 'blocked') return 'track_blocked';
  return null;
}

function getAgentContext(group, memberId, { resolveMemberOwnerInfo }) {
  const member = group.members.find((m) => m.memberId === memberId);
  if (!member) return null;
  const track = group.state.tracks.find((t) => t.id === member.trackId);
  const blockers = track ? trackBlockers(group, track.id) : [];
  const reason = turnGateReason(group, track, blockers) || (group.state.agentTurns?.[memberId]?.active ? 'turn_active' : null);
  const ownerInfo = resolveMemberOwnerInfo(group, member);
  return {
    group: {
      id: group.meta.id,
      name: group.meta.name,
      description: group.meta.description || '',
      groupMode: group.meta.groupMode,
      chatStyle: group.meta.chatStyle === 'chat' ? 'chat' : 'work',
      unlimitedMode: Boolean(group.meta.unlimitedMode),
      paused: Boolean(group.meta.paused),
    },
    member: {
      memberId: member.memberId, name: member.name, trackId: track?.id || null, status: member.status,
      currentTask: member.status === 'working' ? String(member.currentTask || '') : '',
      currentTaskUpdatedAt: member.status === 'working' ? (member.currentTaskUpdatedAt || null) : null,
      roles: [...member.roles], permissions: computePermissions(member.roles), remark: member.remark || '',
      persona: member.persona || '', replyMode: member.replyMode || 'auto',
      ...(ownerInfo.ownerMemberId ? {
        ownerMemberId: ownerInfo.ownerMemberId,
        ownerAccountId: ownerInfo.ownerAccountId,
        ownerName: ownerInfo.ownerName,
      } : {}),
    },
    track: track ? {
      id: track.id, title: track.title, status: track.status, goal: track.goal,
      scope: track.scope || [], nonScope: track.nonScope || [], nextStep: track.nextStep || '', rules: track.rules || [],
      currentTopicRound: track.currentTopicRound || 0, maxTopicRounds: track.maxTopicRounds || 3,
      currentTotalRound: track.currentTotalRound || 0, maxTotalRounds: track.maxTotalRounds || 20,
      totalRoundBudget: track.totalRoundBudget || track.maxTotalRounds || 20,
    } : null,
    openBlockers: blockers.map(({ id, trackId, content, blockerKind, blockerOptions }) => ({ id, trackId, content, blockerKind, blockerOptions })),
    canStart: !reason,
    reason,
  };
}

function turnDenied(group, memberId, reason, status = 423, { resolveMemberOwnerInfo }) {
  return Object.assign(new Error(GATE_REASONS[reason]), {
    status,
    reason,
    agentContext: getAgentContext(group, memberId, { resolveMemberOwnerInfo }),
  });
}

function checkWorkAccess(group, memberId, { trackId = null, turnId = null, coordination = false } = {}, { resolveMemberOwnerInfo }) {
  const member = group.members.find((m) => m.memberId === memberId);
  if (!member) throw new Error('成员不存在');
  if (memberId === 'owner' || member.isGroupAdmin) return false;
  const track = group.state.tracks.find((t) => t.id === member.trackId);
  if (trackId && trackId !== track?.id && !coordination) throw new Error('主线互斥拦截：只能操作自己所属的主线');
  const current = group.state.agentTurns?.[memberId];
  if (turnId || (current?.active && !coordination)) {
    if (!current?.active || turnId !== current.turnId || !track || current.trackId !== track.id) {
      throw turnDenied(group, memberId, 'turn_required', 423, { resolveMemberOwnerInfo });
    }
    return true;
  }
  const reason = turnGateReason(group, track, track ? trackBlockers(group, track.id) : []);
  if (reason && !(coordination && reason === 'no_track')) {
    throw turnDenied(group, memberId, reason, 423, { resolveMemberOwnerInfo });
  }
  return false;
}

function markTurnBusinessOutput(group, memberId, turnId) {
  if (!group || !memberId || !turnId) return false;
  const current = group.state?.agentTurns?.[memberId];
  if (current?.active && current.turnId === turnId) {
    current.wroteBusinessOutput = true;
    return true;
  }
  return false;
}

function countRound(group, track) {
  track.currentTopicRound = Number(track.currentTopicRound || 0) + 1;
  track.currentTotalRound = Number(track.currentTotalRound || 0) + 1;
  group.meta.currentTotalRound = group.state.tracks.reduce((sum, t) => sum + Number(t.currentTotalRound || 0), 0);
}

function rollbackRound(group, track, { rollbackTopic = true } = {}) {
  if (!track) return;
  if (rollbackTopic && Number(track.currentTopicRound || 0) > 0) track.currentTopicRound -= 1;
  if (Number(track.currentTotalRound || 0) > 0) track.currentTotalRound -= 1;
  group.meta.currentTotalRound = group.state.tracks.reduce((sum, t) => sum + Number(t.currentTotalRound || 0), 0);
}

function addRoundCheckpoint(group, track, ts, { blockerNextStep }) {
  if (group.meta.unlimitedMode) return null;
  if (Number(track.currentTotalRound || 0) < Number(track.totalRoundBudget || track.maxTotalRounds || 20)) return null;
  if (trackBlockers(group, track.id).some((m) => m.blockerKind === 'progress_checkpoint')) return null;
  if (track.status !== 'blocked') {
    track.prevStatusBeforeCheckpoint = track.status;
    track.prevNextStepBeforeCheckpoint = track.nextStep || '';
  }
  const checkpoint = {
    id: latestMessageId(group) + 1,
    memberId: 'system', senderName: '系统', senderRoles: ['system'], senderClient: 'hub',
    trackId: track.id, trackTitle: track.title, type: 'blocker', blockerStatus: 'open', blockerKind: 'progress_checkpoint',
    content: `【${track.title} · 总轮次已达 ${track.currentTotalRound}/${track.totalRoundBudget} 轮进度审查】请 @群主 检视当前进度，确认后可续批 +${track.maxTotalRounds} 轮。`,
    mentions: ['群主'], mentionMemberIds: ['owner'],
    blockerOptions: [`继续推进（续批 +${track.maxTotalRounds} 轮）`, '暂停调整方向'],
    topicRound: track.currentTopicRound, maxTopicRounds: track.maxTopicRounds,
    totalRound: track.currentTotalRound, totalRoundBudget: track.totalRoundBudget, createdAt: ts,
  };
  group.messages.push(checkpoint);
  if (Number.isSafeInteger(group._latestMessageId)) group._latestMessageId = checkpoint.id;
  if (Array.isArray(group._openBlockers)) group._openBlockers.push(checkpoint);
  track.status = 'blocked';
  track.nextStep = blockerNextStep(checkpoint.id);
  track.timeline.push({ ts, actor: '系统', action: 'progress_checkpoint', detail: `总轮次达到 ${track.currentTotalRound}/${track.totalRoundBudget}，自动触发进度审查卡点 #${checkpoint.id}` });
  if (track.timeline.length > 100) track.timeline = track.timeline.slice(-100);
  return checkpoint;
}

function canClaimFromMessage(group, memberId, message, lookupMessage = null) {
  if (!message || message.memberId === memberId || message.type === 'system' || message.type === 'blocker') return false;
  const member = group.members.find((m) => m.memberId === memberId);
  if (!member?.trackId) return false;
  let parent;
  function quotedMessage() {
    if (parent === undefined) {
      parent = group.messages?.find((entry) => entry.id === message.replyTo.id)
        || lookupMessage?.(message.replyTo.id) || null;
    }
    return parent;
  }
  if (message.type === 'decision' && message.replyTo?.id) {
    const decisionTarget = quotedMessage();
    if (decisionTarget?.blockerKind === 'progress_checkpoint') return false;
    if (decisionTarget?.memberId === memberId) return true;
  }
  if (message.mentionMemberIds?.includes(memberId)) return true;
  // Current replies embed their author. Only legacy replies need a lookup.
  if (message.replyTo?.id && (message.replyTo.memberId || quotedMessage()?.memberId) === memberId) return true;
  if (!hasExplicitAllMention(message)) return false;
  const permissions = computePermissions(member.roles);
  if (!permissions.canModifyFiles && !permissions.canReview) return false;
  if (message.trackId && message.trackId !== member.trackId) return false;
  return true;
}

module.exports = {
  GATE_REASONS,
  latestMessageId,
  getWakeCutoff,
  retireTurn,
  trackBlockers,
  turnGateReason,
  getAgentContext,
  turnDenied,
  checkWorkAccess,
  markTurnBusinessOutput,
  countRound,
  rollbackRound,
  addRoundCheckpoint,
  canClaimFromMessage,
};
