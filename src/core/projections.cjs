'use strict';

const { ROLES, TASK_STATES } = require('./presets.cjs');

const DELIVERABLE_KINDS = Object.freeze({
  process: { id: 'process', label: '过程交付件' },
  final: { id: 'final', label: '结果交付件' },
});

function formatLastMessagePreview(raw) {
  if (!raw) return null;
  return {
    id: raw.id,
    memberId: raw.memberId,
    senderName: raw.senderName,
    type: raw.type,
    content: String(raw.content || '').slice(0, 180),
    createdAt: raw.createdAt,
    ...(Array.isArray(raw.attachments) && raw.attachments.length > 0
      ? {
          attachments: raw.attachments.slice(0, 2).map((a) => ({
            id: a.id,
            name: a.name,
            isImage: Boolean(a.isImage),
          })),
        }
      : {}),
  };
}

function countByTrack(list, previous = {}) {
  const counts = Object.assign(Object.create(null), previous);
  for (const msg of list) {
    const key = msg.trackId || '';
    counts[key] = Number(counts[key] || 0) + 1;
  }
  return counts;
}

function countDeliveries(list, previous = {}) {
  const counts = { deliverables: 0, finalDeliverables: 0, processDeliverables: 0, ...previous };
  for (const msg of list) {
    if (msg.type !== 'deliverable') continue;
    counts.deliverables += 1;
    if (msg.deliverableKind === 'process') counts.processDeliverables += 1;
    if (msg.deliverableKind === 'final') counts.finalDeliverables += 1;
  }
  return counts;
}

function buildMessageStatsFromList(allMessages) {
  const list = Array.isArray(allMessages) ? allMessages : [];
  const openBlockers = list.filter((m) => m && m.type === 'blocker' && m.blockerStatus === 'open');
  const lastRaw = list.length > 0 ? list[list.length - 1] : null;
  return {
    messageCount: list.length,
    trackCounts: countByTrack(list),
    deliveryCounts: countDeliveries(list),
    latestMessageId: lastRaw ? Number(lastRaw.id || 0) : 0,
    openBlockerCount: openBlockers.length,
    latestBlocker: openBlockers.length > 0 ? openBlockers[openBlockers.length - 1] : null,
    lastMessage: formatLastMessagePreview(lastRaw),
  };
}

function updateMessageStatsOnAppend(prevStats, appendedMsgs, openBlockersAfter = null) {
  const added = Array.isArray(appendedMsgs) ? appendedMsgs.filter(Boolean) : [];
  if (added.length === 0) return prevStats || buildMessageStatsFromList([]);
  const lastRaw = added[added.length - 1];
  const prevCount = Number(prevStats?.messageCount || 0);
  const prevLatest = Number(prevStats?.latestMessageId || 0);
  const nextLatest = Math.max(prevLatest, Number(lastRaw.id || 0));
  const openList = Array.isArray(openBlockersAfter) ? openBlockersAfter : null;
  const addedOpen = added.filter((m) => m.type === 'blocker' && m.blockerStatus === 'open');
  return {
    messageCount: prevCount + added.length,
    ...(prevStats?.trackCounts ? { trackCounts: countByTrack(added, prevStats.trackCounts) } : {}),
    ...(prevStats?.deliveryCounts ? { deliveryCounts: countDeliveries(added, prevStats.deliveryCounts) } : {}),
    latestMessageId: nextLatest,
    openBlockerCount: openList ? openList.length : (Number(prevStats?.openBlockerCount || 0) + addedOpen.length),
    latestBlocker: openList
      ? (openList.length > 0 ? openList[openList.length - 1] : null)
      : (addedOpen.length > 0 ? addedOpen[addedOpen.length - 1] : (prevStats?.latestBlocker || null)),
    lastMessage: formatLastMessagePreview(lastRaw),
  };
}

function summarizeBriefText(raw, maxLen = 96) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  const firstBreak = clean.search(/[。！？\n]/);
  if (firstBreak > 12 && firstBreak <= maxLen) return clean.slice(0, firstBreak + 1);
  return `${clean.slice(0, maxLen - 1)}…`;
}

function buildTrackSummaryText(meta, track, members, attachments, openBlockers) {
  const stLabel = TASK_STATES[track.status]?.label || track.status;
  const trackMembers = members.filter((m) => m.trackId === track.id || m.memberId === 'owner');
  const trackBlockers = openBlockers.filter((b) => !b.trackId || b.trackId === track.id);
  const lines = [
    `## 主线：${track.title}（ID: ${track.id}）`,
    `- 当前阶段：**${stLabel}**（${track.status}）`,
    meta.unlimitedMode
      ? `- 轮次进度：无限制模式（已运行 ${track.currentTotalRound} 轮，关闭单议题/总轮次限制，禁止发起拍板卡）`
      : `- 轮次进度：单议题 ${track.currentTopicRound}/${track.maxTopicRounds} 轮 ｜ 主线总计 ${track.currentTotalRound}/${track.totalRoundBudget} 轮`,
    `- 任务目标：${track.goal}`,
    `- 本期范围 (Scope)：${track.scope.length ? track.scope.join('；') : '待补充'}`,
    `- 明确不做 (Non-scope)：${track.nonScope.length ? track.nonScope.join('；') : '无'}`,
    `- 下一步怎么做：${track.nextStep || '待定'}`,
    '- 本主线固定必守规则（不可违背）：',
  ];
  if (track.rules && track.rules.length > 0) {
    track.rules.forEach((r, i) => lines.push(`  ${i + 1}. ${r}`));
  } else {
    lines.push('  （暂无额外主线红线）');
  }
  lines.push(`- 本主线成员：${trackMembers.map((m) => `${m.name}${m.remark ? `(${m.remark})` : ''}[${m.roles.map((r) => ROLES[r]?.label || r).join('+')}|${m.status}${m.status === 'working' && m.currentTask ? `:${String(m.currentTask).slice(0, 48)}` : ''}${m.memberId !== 'owner' && m.persona ? `|说话风格:${String(m.persona).slice(0, 36)}` : ''}]`).join('、')}`);
  if (trackBlockers.length > 0) {
    lines.push(`- 待群主拍板卡点（${trackBlockers.length}）：`);
    for (const b of trackBlockers) lines.push(`  * #${b.id} (${b.senderName}): ${b.content}`);
  }
  if ((track.evidences || []).length > 0) {
    lines.push('- 近期证据：');
    for (const ev of track.evidences.slice(-5)) lines.push(`  * [${ev.actor}] ${ev.summary}${ev.files?.length ? ` (${ev.files.join(', ')})` : ''}`);
  }
  const visAtts = (attachments || []).filter((a) => !a.isAvatar);
  if (visAtts.length > 0) {
    lines.push(`- 群内附件/图片（${visAtts.length} 个）：`);
    for (const att of visAtts.slice(-10)) lines.push(`  * [${att.id}] ${att.name} (${att.isImage ? '图片' : '文件'}, ${Math.max(1, Math.round(att.size / 1024))}KB)`);
  }
  if ((track.timeline || []).length > 0) {
    lines.push('- 最近事件：');
    for (const ev of track.timeline.slice(-8)) lines.push(`  * ${ev.ts.slice(5, 16).replace('T', ' ')} [${ev.actor}] ${ev.detail}`);
  }
  return lines.join('\n');
}

function buildStateSummaryText(meta, state, members, openBlockers, focusTrackId = null, maxTracksPerGroup = 3) {
  const tracks = focusTrackId ? state.tracks.filter((t) => t.id === focusTrackId) : state.tracks;
  const modeNote = meta.groupMode === 'collab'
    ? '\n> 🔒 【合作型群组 · 产物上云共享】只允许上传本主线工作交付产物到线上 GitHub 共享库供队友查阅下载；严禁私自读取或上传电脑私人文件及其他主线资料！'
    : '\n> 🔓 【开放型群组 · 自用模式】可按群主指令读取并发送本机截图与文件。';
  const pauseBanner = meta.paused ? '\n> 【全群已暂停新轮次】已经开始的轮次可以收尾，后续继续静默监听。' : '';
  const unlimitedBanner = meta.unlimitedMode
    ? '\n> ∞ 【无限制模式已开启】本群不受单议题与总轮次上限限制，也不会自动弹进度审查卡，且【不接受发起拍板卡（blocker）】；遇到方案选择或细节分歧请直接自主决策并继续推进，无需反复请示拍板。'
    : '';
  const styleNote = meta.chatStyle === 'chat'
    ? '\n> 🗣️ 【闲聊模式 · 去 AI 味铁律】像真人在微信群随手打字，控制在 1～2 句大白话，严禁做作表演、营销号套话（主打一个/绝了/救命/抛个砖/哈哈哈哈连发）、满屏 emoji 和 **加粗** 标题感；按人设自然说话，别演小品。'
    : '\n> 📐 【工作模式 · 原汁原味排版】本群为正式工作/学术协作群，不限制 AI 输出格式与篇幅；群端原生完整支持 Markdown（标题/加粗/列表/表格/代码高亮）与 KaTeX 数学公式（$...$、$$...$$、\\(...\\)、\\[...\\]），直接按最清晰专业的方式原汁原味输出即可，无需刻意压成纯文本。';
  const header = `# 协作群：${meta.name}（共 ${state.tracks.length}/${maxTracksPerGroup} 条主线，单人单主线互斥）${modeNote}${pauseBanner}${unlimitedBanner}${styleNote}`;
  return [header, ...tracks.map((t) => buildTrackSummaryText(meta, t, members, state.attachments, openBlockers))].join('\n\n');
}

function buildGroupOverview(group, liveMembers = null, { resolveMemberOwnerInfo }) {
  const meta = group.meta;
  const state = group.state;
  const members = Array.isArray(liveMembers) ? liveMembers : (group.members || []);
  const messages = group.messages || [];
  const memberById = new Map(members.map((m) => [m.memberId, m]));
  const trackById = new Map((state.tracks || []).map((t) => [t.id, t]));
  const evidenceByMsgId = new Map();
  for (const trk of (state.tracks || [])) {
    for (const ev of (trk.evidences || [])) {
      const mid = Number(ev.messageId || String(ev.id || '').replace(/^ev_/, ''));
      if (Number.isInteger(mid) && mid > 0) evidenceByMsgId.set(mid, ev);
    }
  }

  const overviewMembers = members.map((m) => {
    const ownerInfo = resolveMemberOwnerInfo(group, m);
    return {
      memberId: m.memberId,
      name: m.name,
      avatar: m.avatar,
      status: m.status || 'offline',
      currentTask: m.status === 'working' ? String(m.currentTask || '') : '',
      currentTaskUpdatedAt: m.status === 'working' ? (m.currentTaskUpdatedAt || null) : null,
      remark: m.remark || '',
      roles: [...(m.roles || [])],
      trackId: m.trackId || null,
      trackTitle: m.trackId ? (trackById.get(m.trackId)?.title || '') : '',
      isHuman: Boolean(m.isHuman || m.clientType === 'human'),
      isGroupAdmin: Boolean(m.isGroupAdmin),
      clientType: m.clientType || 'agent',
      invitedBy: m.invitedBy || null,
      ownerMemberId: ownerInfo.ownerMemberId,
      ownerAccountId: ownerInfo.ownerAccountId,
      ownerName: ownerInfo.ownerName,
      lastSeenAt: m.lastSeenAt || null,
    };
  });

  const tracks = (state.tracks || []).map((t) => {
    const openBlockers = messages.filter((m) => m.type === 'blocker' && m.blockerStatus === 'open' && (!m.trackId || m.trackId === t.id));
    const trackMembers = overviewMembers.filter((m) => m.trackId === t.id || (m.memberId === 'owner' && state.tracks.length === 1));
    return {
      id: t.id,
      title: t.title,
      status: t.status,
      statusLabel: TASK_STATES[t.status]?.label || t.status,
      goal: t.goal || '',
      briefGoal: summarizeBriefText(t.goal || meta.description || '', 96),
      nextStep: t.nextStep || '',
      scope: t.scope || [],
      nonScope: t.nonScope || [],
      rules: t.rules || [],
      currentTopicRound: t.currentTopicRound || 0,
      maxTopicRounds: t.maxTopicRounds || 3,
      currentTotalRound: t.currentTotalRound || 0,
      totalRoundBudget: t.totalRoundBudget || t.maxTotalRounds || 20,
      openBlockerCount: openBlockers.length,
      members: trackMembers,
    };
  });

  const timelineTypes = new Set(['deliverable', 'review_pass', 'review_reject', 'blocker', 'decision']);
  const relevantMsgs = messages.filter((m) => timelineTypes.has(m.type));

  const timeline = relevantMsgs.map((m, idx) => {
    const liveMem = memberById.get(m.memberId);
    const ev = evidenceByMsgId.get(m.id);
    const deliverableKind = m.type === 'deliverable'
      ? (m.deliverableKind === 'process' || m.deliverableKind === 'final'
          ? m.deliverableKind
          : (ev?.deliverableKind === 'process' || ev?.deliverableKind === 'final' ? ev.deliverableKind : null))
      : null;
    const purpose = m.type === 'deliverable'
      ? String(m.purpose || ev?.purpose || '').trim()
      : '';

    let reviewStatus = null;
    let reviewMessageId = null;
    if (m.type === 'deliverable') {
      reviewStatus = 'pending';
      for (let j = idx + 1; j < relevantMsgs.length; j++) {
        const next = relevantMsgs[j];
        if (next.trackId && m.trackId && next.trackId !== m.trackId) continue;
        if (next.type === 'deliverable' && (!next.replyTo || next.replyTo.id !== m.id)) break;
        if (next.type === 'review_pass' || next.type === 'review_reject') {
          if (!next.replyTo || next.replyTo.id === m.id || reviewStatus === 'pending') {
            reviewStatus = next.type === 'review_pass' ? 'passed' : 'rejected';
            reviewMessageId = next.id;
            if (next.replyTo?.id === m.id) break;
          }
        }
      }
    }

    const rawTs = String(m.createdAt || '');
    const dateKey = /^\d{4}-\d{2}-\d{2}/.test(rawTs) ? rawTs.slice(0, 10) : '未知日期';
    return {
      id: `msg_${m.id}`,
      messageId: m.id,
      ts: rawTs,
      dateKey,
      trackId: m.trackId || null,
      trackTitle: m.trackTitle || (m.trackId ? (trackById.get(m.trackId)?.title || '') : ''),
      kind: m.type,
      actorName: liveMem?.name || m.senderName || m.memberId,
      actorMemberId: m.memberId,
      actorAvatar: liveMem?.avatar || m.senderAvatar || null,
      deliverableKind,
      purpose,
      reviewStatus,
      reviewMessageId,
      blockerStatus: m.type === 'blocker' ? (m.blockerStatus || 'open') : null,
      blockerOptions: m.type === 'blocker' && Array.isArray(m.blockerOptions) ? m.blockerOptions : [],
      resolutionNote: m.type === 'blocker' ? (m.resolutionNote || '') : '',
      replyToId: m.replyTo?.id || null,
      summary: summarizeBriefText(m.content || '', 140),
      content: String(m.content || ''),
      attachments: Array.isArray(m.attachments) ? m.attachments : [],
      files: Array.isArray(ev?.files) ? ev.files : [],
    };
  });

  const workingCount = overviewMembers.filter((m) => m.status === 'working').length;
  const onlineCount = workingCount + overviewMembers.filter((m) => m.status === 'online').length;
  return {
    group: {
      id: meta.id,
      name: meta.name,
      description: meta.description || '',
      briefDescription: summarizeBriefText(meta.description || tracks[0]?.goal || '', 96),
      paused: Boolean(meta.paused),
      groupMode: meta.groupMode || 'open',
      chatStyle: meta.chatStyle === 'chat' ? 'chat' : 'work',
      unlimitedMode: Boolean(meta.unlimitedMode),
    },
    counts: {
      members: overviewMembers.length,
      online: onlineCount,
      working: workingCount,
      deliverables: timeline.filter((x) => x.kind === 'deliverable').length,
      finalDeliverables: timeline.filter((x) => x.kind === 'deliverable' && x.deliverableKind === 'final').length,
      processDeliverables: timeline.filter((x) => x.kind === 'deliverable' && x.deliverableKind === 'process').length,
      openBlockers: messages.filter((m) => m.type === 'blocker' && m.blockerStatus === 'open').length,
    },
    tracks,
    members: overviewMembers,
    timeline,
  };
}

function publicState(state) {
  const { agentTurns, ...visible } = state;
  return visible;
}

module.exports = {
  DELIVERABLE_KINDS,
  buildMessageStatsFromList,
  updateMessageStatsOnAppend,
  summarizeBriefText,
  buildTrackSummaryText,
  buildStateSummaryText,
  buildGroupOverview,
  publicState,
};
