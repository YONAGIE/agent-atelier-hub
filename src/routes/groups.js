import { Hono } from 'hono';
import { randomCode } from '../auth-crypto.js';
import {
  buildToolActor,
  listToolsForActor,
  executeRegisteredTool,
  buildMessageChangeEvent,
  buildBlockerResolveChangeEvent,
} from '../tool-registry.js';
import {
  PROFILE_FIELDS,
  RouteError,
  SAFE_ID,
  digest,
  enforceTrack,
  hex,
  json,
  memberFrom,
  newToken,
  readId,
  readJson,
  rejectFields,
  requireGroup,
  requireGroupWithMessages,
  requireMember,
  requireOwner,
  resolveAuthContext,
  resolveGroupAccess,
  responseAttachment,
} from '../http/helpers.js';

export function createGroupRoutes() {
  const app = new Hono();

  // ===== Global Group Directory (HubRoomDO) =====

  app.get('/api/groups', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const auth = await resolveAuthContext(request, env, service);
    if (auth.scopedSession && !auth.owner && !auth.isHumanAuthed && !auth.hasAgentKey) {
      throw new RouteError(403, '单会话凭证仅限访问受邀加入的群组，不能枚举其他群');
    }
    return json(200, await service.run((hub) => {
      let filtered;
      if (auth.legacyOwner || auth.hasAgentKey) {
        filtered = hub.listGroups().map((g) => ({ ...g, myMemberId: auth.legacyOwner ? 'owner' : null, isGroupOwner: auth.legacyOwner, isGroupAdmin: false }));
      } else if (auth.accountObj) {
        filtered = hub.listGroupsForAccount(auth.accountObj.accountId);
      } else {
        filtered = hub.listGroups()
          .filter((g) => g.id === auth.humanSession.groupId)
          .map((g) => {
            const lite = hub.getGroupMetaAndMembers(g.id);
            const me = lite?.members?.find((m) => m.memberId === auth.humanSession.memberId);
            return { ...g, myMemberId: auth.humanSession.memberId, isGroupOwner: false, isGroupAdmin: Boolean(me?.isGroupAdmin) };
          });
      }
      const groups = filtered.map((g) => {
        const coreGroup = hub.getGroupCoreReadOnly
          ? hub.getGroupCoreReadOnly(g.id)
          : (hub.getGroupReadOnly ? hub.getGroupReadOnly(g.id) : hub.getGroup(g.id));
        const liveMembers = service.overlayHumanPresence(g.id, coreGroup?.members || []);
        const onlineCount = liveMembers.filter((m) => m.status === 'online' || m.status === 'working').length;
        const viewerId = g.myMemberId;
        let unreadCount = 0;
        let unreadMentionCount = 0;
        let latestUnreadMention = null;
        if (viewerId && coreGroup) {
          const lastReadId = Number(coreGroup.state?.readReceipts?.[viewerId]?.lastReadId || 0);
          const latestKnownId = Number(coreGroup.state?.messageStats?.latestMessageId || g.lastMessage?.id || 0);
          if (latestKnownId > lastReadId) {
            const viewerMember = liveMembers.find((m) => m.memberId === viewerId) || { memberId: viewerId, name: '' };
            const isViewerOwner = Boolean(g.isGroupOwner || viewerId === 'owner');
            const msgs = hub.getGroupMessagesPage
              ? hub.getGroupMessagesPage(
                  g.id,
                  lastReadId > 0
                    ? { afterId: lastReadId, includeCount: false }
                    : { limit: 100, includeCount: false },
                ).messages
              : (coreGroup.messages || []);
            for (let i = msgs.length - 1; i >= 0; i--) {
              const m = msgs[i];
              if (m.id <= lastReadId) break;
              if (m.memberId === viewerId || m.type === 'system') continue;
              unreadCount += 1;
              const hit = hub.isMessageMentioningMember(m, viewerMember, { isOwner: isViewerOwner });
              if (hit.matched) {
                unreadMentionCount += 1;
                if (!latestUnreadMention) {
                  latestUnreadMention = {
                    id: m.id,
                    senderName: m.senderName || m.memberId || '',
                    content: String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 80),
                    createdAt: m.createdAt || '',
                    kind: hit.kind,
                  };
                }
              }
            }
          }
        }
        return { ...g, onlineCount, unreadCount, unreadMentionCount, latestUnreadMention };
      });
      return { groups, roles: hub.ROLES, taskStates: hub.TASK_STATES };
    }));
  });

  app.post('/api/groups', async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const auth = await resolveAuthContext(request, env, service);
    if (!auth.owner) {
      throw new RouteError(403, '仅拥有自有本地存档或自有 GitHub 数据仓的实例主人可在本实例建群，受邀账号不能把群建在他人数据仓上');
    }
    const body = await readJson(request);
    const created = await service.run(
      (hub) => hub.createGroup({ ...body, ownerAccount: auth.accountObj || null }),
      { changed: (result) => ({ groupId: result.meta.id, kind: 'group_created' }) },
    );
    return json(201, created);
  });

  // ===== Shared Group Context Middleware for `/api/groups/:groupId/*` =====

  const withGroupContext = async (c) => {
    const request = c.req.raw;
    const { env, service } = c.env;
    const groupId = readId(c.req.param('groupId'));
    const auth = await resolveAuthContext(request, env, service);
    const access = await resolveGroupAccess(auth, service, groupId);
    const url = new URL(request.url);
    const turnId = request.headers.get('X-Hub-Turn-Id') || null;
    const change = (kind) => ({ changed: { groupId, kind } });
    return { request, env, service, groupId, auth, access, url, searchParams: url.searchParams, turnId, change };
  };

  // ===== Turn Locks =====

  app.post('/api/groups/:groupId/turns/claim', async (c) => {
    const { request, service, groupId, auth } = await withGroupContext(c);
    if (!auth.scopedSession) throw new RouteError(403, '请用该成员的单会话凭证操作轮次');
    const body = await readJson(request, 16 * 1024);
    const memberId = await requireMember(request, service, groupId, body.memberId, auth.scopedSession);
    const claimed = await service.run((hub) => hub.claimTurn(groupId, memberId, body.sourceMessageId), {
      changed: (result) => result.replayed ? null : ({ groupId, kind: result.autoCheckpointBlocker ? 'blocker' : 'state_updated' }),
    });
    return json(200, claimed);
  });

  app.post('/api/groups/:groupId/turns/finish', async (c) => {
    const { request, service, groupId, auth } = await withGroupContext(c);
    if (!auth.scopedSession) throw new RouteError(403, '请用该成员的单会话凭证操作轮次');
    const body = await readJson(request, 16 * 1024);
    const memberId = await requireMember(request, service, groupId, body.memberId, auth.scopedSession);
    const finishedRes = await service.run((hub) => hub.finishTurn(groupId, memberId, body.turnId, {
      outcome: body.outcome,
      errorCode: body.errorCode,
      errorDetail: body.errorDetail,
    }), {
      changed: (result) => result.finished ? { groupId, kind: result.outcome && result.outcome !== 'completed' ? 'turn_failed' : 'turn_finished' } : null,
    });
    service.clearLiveActivity?.(groupId, memberId);
    return json(200, finishedRes);
  });

  // ===== Human & AI Invites (Control Plane: HubRoomDO) =====

  app.get('/api/groups/:groupId/human-invite-cards', async (c) => {
    const { service, groupId, access, url } = await withGroupContext(c);
    access.requireGroupManager('查看真人邀请卡片');
    await service.run((hub) => { requireGroup(hub, groupId); });
    const cards = service.listHumanInviteCards(groupId, access.isGroupOwner ? null : access.myHumanMemberId);
    return json(200, {
      cards: cards.map((card) => ({ ...card, joinUrl: `${url.origin}/?join=${encodeURIComponent(card.code)}` })),
    });
  });

  app.post('/api/groups/:groupId/human-invite-cards', async (c) => {
    const { request, service, groupId, access, url } = await withGroupContext(c);
    access.requireGroupManager('生成真人邀请卡片');
    const body = await readJson(request, 64 * 1024);
    const grantAdmin = Boolean(body.isGroupAdmin);
    if (grantAdmin && !access.isGroupOwner) throw new RouteError(403, '仅本群群主（超级管理员）可授予管理员身份');
    const meta = await service.run((hub) => requireGroup(hub, groupId).meta);
    const card = service.createHumanInviteCard({
      groupId,
      isGroupAdmin: grantAdmin,
      maxUses: body.maxUses || 1,
      expiresInMinutes: body.expiresInMinutes || 7 * 24 * 60,
      createdBy: access.myHumanMemberId || 'owner',
    });
    return json(201, {
      card,
      groupName: meta.name,
      joinUrl: `${url.origin}/?join=${encodeURIComponent(card.code)}`,
    });
  });

  app.delete('/api/groups/:groupId/human-invite-cards/:code', async (c) => {
    const { service, groupId, access } = await withGroupContext(c);
    access.requireGroupManager('吊销真人邀请卡片');
    service.revokeHumanInviteCard(groupId, decodeURIComponent(c.req.param('code')), access.isGroupOwner ? null : access.myHumanMemberId);
    return json(200, { ok: true });
  });

  app.post('/api/groups/:groupId/human-invites', async (c) => {
    const { request, service, groupId, access, url, change } = await withGroupContext(c);
    access.requireGroupManager('邀请真人成员');
    const body = await readJson(request, 64 * 1024);
    const name = String(body.name || '').trim();
    if (!name) throw new RouteError(400, '请填写成员昵称');
    const grantAdmin = Boolean(body.isGroupAdmin);
    if (grantAdmin && !access.isGroupOwner) throw new RouteError(403, '仅本群群主（超级管理员）可授予管理员身份');
    const passcode = randomCode('HM', 2, 4);
    const passcodeHash = hex(await digest(passcode));
    const joined = await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      if (body.trackId && !group.state.tracks.some((t) => t.id === body.trackId)) {
        throw new RouteError(404, '指定的主线不存在');
      }
      return hub.joinGroup(groupId, {
        name,
        remark: String(body.remark || '协作群成员').trim(),
        clientType: 'human',
        isHuman: true,
        isGroupAdmin: grantAdmin,
        roles: ['worker'],
        trackId: body.trackId || null,
        avatar: body.avatar || undefined,
        invitedBy: access.myHumanMemberId || 'owner',
        initialStatus: 'offline',
      });
    }, change('member_joined'));
    service.createHumanPasscode(groupId, joined.member.memberId, joined.member.name, passcodeHash);
    await service.syncRoomMembersFromGlobal?.(groupId, { groupId, kind: 'member_joined' });
    return json(201, {
      passcode,
      member: joined.member,
      loginUrl: url.origin,
    });
  });

  app.get('/api/groups/:groupId/invites', async (c) => {
    const { service, groupId, access, url } = await withGroupContext(c);
    if (!access.isGroupHuman) throw new RouteError(403, '仅群主或真人成员可查看邀请码');
    await service.run((hub) => { requireGroup(hub, groupId); });
    const createdByFilter = access.canManageGroup ? null : { createdBy: access.myHumanMemberId, createdByAccountId: access.myAccountId };
    return json(200, { invites: service.listInvites(groupId, createdByFilter), skillUrl: `${url.origin}/skill.md` });
  });

  app.post('/api/groups/:groupId/invites', async (c) => {
    const { request, service, groupId, access, url } = await withGroupContext(c);
    if (!access.isGroupHuman) throw new RouteError(403, '仅群主或真人成员可生成邀请码');
    const body = await readJson(request, 64 * 1024);
    await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      if (body.trackId && !group.state.tracks.some((t) => t.id === body.trackId)) {
        throw new RouteError(404, '指定的主线不存在');
      }
    });
    const invite = service.createInvite({
      groupId,
      trackId: body.trackId || null,
      roles: body.roles || ['worker'],
      maxUses: body.maxUses,
      expiresInMinutes: body.expiresInMinutes,
      createdBy: access.myHumanMemberId || 'owner',
      createdByAccountId: access.myAccountId || null,
      createdByName: access.myHumanDisplayName || '',
    });
    return json(201, {
      invite,
      skillUrl: `${url.origin}/skill.md`,
      redeemUrl: `${url.origin}/api/invites/redeem`,
    });
  });

  app.delete('/api/groups/:groupId/invites/:code', async (c) => {
    const { service, groupId, access } = await withGroupContext(c);
    if (!access.isGroupHuman) throw new RouteError(403, '仅群主或真人成员可吊销邀请码');
    const filter = access.canManageGroup ? null : { createdBy: access.myHumanMemberId, createdByAccountId: access.myAccountId };
    service.revokeInvite(groupId, decodeURIComponent(c.req.param('code')), filter);
    return json(200, { ok: true });
  });

  // ===== Group Detail, Meta & State (Data Plane: GroupRoomDO) =====

  app.get('/api/groups/:groupId', async (c) => {
    const { service, groupId, access, searchParams } = await withGroupContext(c);
    return json(200, await service.run((hub) => {
      const rawLimit = Number(searchParams.get('limit') || 0);
      const afterId = Number(searchParams.get('afterId') || 0);
      const beforeId = Number(searchParams.get('beforeId') || 0);
      const lite = searchParams.get('lite') === '1';
      const useIndexedPage = (lite || rawLimit > 0 || afterId > 0 || beforeId > 0)
        && typeof hub.getGroupCoreReadOnly === 'function'
        && typeof hub.getGroupMessagesPage === 'function';
      const group = useIndexedPage
        ? hub.getGroupCoreReadOnly(groupId)
        : (hub.getGroupReadOnly ? hub.getGroupReadOnly(groupId) : hub.getGroup(groupId));
      if (!group) throw new RouteError(404, `群组不存在: ${groupId}`);

      const liveMembers = hub.enrichMembersWithOwnership(group, service.overlayHumanPresence(groupId, group.members));
      let openBlockers;
      let messagesOut;
      let hasMoreMessages = false;
      let incremental = false;
      let updatedBlockers = undefined;
      let totalMessageCount = 0;
      let latestMessageId = 0;
      let oldestMessageId = null;
      let overviewGroup = group;

      if (useIndexedPage) {
        const hasMatCount = Boolean(group.state?.messageStats && Number.isSafeInteger(group.state.messageStats.messageCount));
        const page = hub.getGroupMessagesPage(groupId, {
          limit: rawLimit,
          afterId,
          beforeId,
          includeCount: !hasMatCount,
        });
        openBlockers = hub.getGroupOpenBlockers(groupId);
        messagesOut = page.messages;
        hasMoreMessages = page.hasMoreMessages;
        totalMessageCount = hasMatCount
          ? Math.max(Number(group.state.messageStats.messageCount || 0), page.messages.length)
          : page.totalMessageCount;
        latestMessageId = Math.max(
          Number(page.latestMessageId || 0),
          Number(group.state?.messageStats?.latestMessageId || 0),
        );
        oldestMessageId = page.oldestMessageId;
        if (afterId > 0) {
          incremental = true;
          updatedBlockers = hub.getGroupRecentBlockersBefore(groupId, afterId, 120);
        }
        if (!lite) {
          const timelineMsgs = typeof hub.getGroupTimelineMessages === 'function'
            ? hub.getGroupTimelineMessages(groupId)
            : openBlockers;
          overviewGroup = { ...group, messages: timelineMsgs };
        }
      } else {
        const allMessages = group.messages || [];
        openBlockers = allMessages.filter((message) => message.type === 'blocker' && message.blockerStatus === 'open');
        totalMessageCount = allMessages.length;
        latestMessageId = totalMessageCount > 0 ? allMessages[totalMessageCount - 1].id : 0;
        messagesOut = allMessages;
        if (afterId > 0) {
          incremental = true;
          messagesOut = allMessages.filter((m) => m.id > afterId);
          updatedBlockers = allMessages
            .slice(-120)
            .filter((m) => m.type === 'blocker' && m.id <= afterId);
        } else if (beforeId > 0) {
          const lim = Math.max(1, Math.min(500, rawLimit || 60));
          const older = allMessages.filter((m) => m.id < beforeId);
          hasMoreMessages = older.length > lim;
          messagesOut = older.slice(-lim);
        } else if (rawLimit > 0) {
          const lim = Math.max(1, Math.min(500, rawLimit));
          hasMoreMessages = allMessages.length > lim;
          messagesOut = allMessages.slice(-lim);
        }
        oldestMessageId = messagesOut.length > 0 ? messagesOut[0].id : null;
      }

      return {
        ...group,
        messages: messagesOut,
        incremental,
        hasMoreMessages,
        oldestMessageId,
        latestMessageId,
        totalMessageCount,
        ...(updatedBlockers ? { updatedBlockers } : {}),
        state: hub.publicState(group.state),
        members: liveMembers,
        openBlockers,
        ...(lite ? {} : { overview: hub.buildGroupOverview(overviewGroup, liveMembers) }),
        bridgeMeta: service.getGroupBridgeSummary ? service.getGroupBridgeSummary(groupId, liveMembers) : null,
        liveActivities: service.listLiveActivities ? service.listLiveActivities(groupId) : [],
        viewer: {
          memberId: access.myHumanMemberId,
          accountId: access.myAccountId || null,
          isOwner: access.isGroupOwner,
          isGroupOwner: access.isGroupOwner,
          isInstanceOwner: access.isInstanceOwner,
          isGroupAdmin: access.isGroupAdmin,
          canManageGroup: access.canManageGroup,
        },
        ...(lite ? {} : { stateSummary: hub.buildStateSummaryText(group.meta, group.state, liveMembers, openBlockers) }),
        roles: hub.ROLES, taskStates: hub.TASK_STATES, deliverableKinds: hub.DELIVERABLE_KINDS,
      };
    }));
  });

  app.get('/api/groups/:groupId/state', async (c) => {
    const { service, groupId, auth, searchParams } = await withGroupContext(c);
    return json(200, await service.run((hub) => {
      const coreGroup = hub.getGroupCoreReadOnly ? hub.getGroupCoreReadOnly(groupId) : hub.getGroup(groupId);
      if (!coreGroup) throw new RouteError(404, `群组不存在: ${groupId}`);
      const openBlockers = hub.getGroupOpenBlockers
        ? hub.getGroupOpenBlockers(groupId)
        : (coreGroup.messages || []).filter((message) => message.type === 'blocker' && message.blockerStatus === 'open');
      const group = { ...coreGroup, messages: openBlockers };
      const trackId = searchParams.get('trackId') || null;
      const ownTurn = auth.scopedSession ? group.state.agentTurns?.[auth.scopedSession.memberId] : null;
      return {
        meta: group.meta,
        state: hub.publicState(group.state),
        openBlockers: trackId ? openBlockers.filter((message) => !message.trackId || message.trackId === trackId) : openBlockers,
        stateSummary: hub.buildStateSummaryText(group.meta, group.state, group.members, openBlockers, trackId),
        ...(auth.scopedSession && { agentContext: hub.getAgentContext(group, auth.scopedSession.memberId) }),
        ...(ownTurn?.active && {
          activeTurn: { turnId: ownTurn.turnId, sourceMessageId: ownTurn.sourceMessageId, startedAt: ownTurn.startedAt },
        }),
      };
    }));
  });

  app.get('/api/groups/:groupId/overview', async (c) => {
    const { service, groupId } = await withGroupContext(c);
    return json(200, await service.run((hub) => {
      const group = requireGroupWithMessages(hub, groupId);
      const liveMembers = service.overlayHumanPresence(groupId, group.members);
      return hub.buildGroupOverview(group, liveMembers);
    }));
  });

  app.patch('/api/groups/:groupId', async (c) => {
    const { request, service, groupId, access, change } = await withGroupContext(c);
    access.requireGroupManager('修改群配置');
    const body = await readJson(request);
    const meta = await service.run((hub) => hub.updateGroupMeta(groupId, body), change('meta_updated'));
    return json(200, { meta });
  });

  app.delete('/api/groups/:groupId', async (c) => {
    const { service, groupId, access, change } = await withGroupContext(c);
    requireOwner(access.isGroupOwner, '解散群组');
    await service.revokeGroupAccess(groupId);
    service.clearBridgeGroup?.(groupId);
    service.clearGroupLiveActivities?.(groupId);
    const dissolved = await service.run((hub) => hub.deleteGroup(groupId), change('group_dissolved'));
    await service.notifyRoomDissolved?.(groupId);
    return json(200, { dissolved });
  });

  // ===== Bridge Telemetry & Remote Update =====

  app.get('/api/groups/:groupId/bridge', async (c) => {
    const { service, groupId, access } = await withGroupContext(c);
    if (!access.isGroupHuman) throw new RouteError(403, '仅群内真人成员可查看桥接版本面板');
    return json(200, await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const liveMembers = hub.enrichMembersWithOwnership(group, service.overlayHumanPresence(groupId, group.members));
      const aiMembers = liveMembers.filter((m) => m.memberId !== 'owner' && !m.isHuman && m.clientType !== 'human');
      return {
        latestVersion: service.getLatestBridgeVersion(),
        summary: service.getGroupBridgeSummary(groupId, liveMembers),
        members: aiMembers.map((m) => ({
          memberId: m.memberId,
          name: m.name,
          status: m.status,
          trackId: m.trackId || null,
          ownerName: m.ownerName || null,
          ownerAccountId: m.ownerAccountId || null,
          canPush: Boolean(access.canManageGroup || access.isMyOwnedAi(m)),
          bridge: m.bridge,
        })),
      };
    }));
  });

  app.post('/api/groups/:groupId/bridge-update', async (c) => {
    const { request, service, groupId, access } = await withGroupContext(c);
    if (!access.isGroupHuman) throw new RouteError(403, '仅群主、管理员或所属成员可补推桥接更新');
    const body = await readJson(request, 32 * 1024);
    const mode = body.mode === 'all' ? 'all' : 'outdated_or_failed';
    const force = body.force !== undefined ? Boolean(body.force) : true;
    const requestedIds = Array.isArray(body.memberIds)
      ? new Set(body.memberIds.map((x) => String(x || '').trim()).filter(Boolean))
      : null;

    const candidates = await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const liveMembers = service.overlayHumanPresence(groupId, group.members);
      const eligible = [];
      const skippedLegacy = [];
      const denied = [];
      for (const m of liveMembers) {
        if (m.memberId === 'owner' || m.isHuman || m.clientType === 'human') continue;
        if (requestedIds && !requestedIds.has(m.memberId)) continue;
        if (!access.canManageGroup && !access.isMyOwnedAi(m)) {
          if (requestedIds) denied.push(m.memberId);
          continue;
        }
        const b = m.bridge;
        if (!b || !b.canRemotePush) {
          if (requestedIds || mode === 'outdated_or_failed' || mode === 'all') {
            skippedLegacy.push({ memberId: m.memberId, name: m.name, status: b?.status || 'legacy' });
          }
          continue;
        }
        const shouldInclude = requestedIds
          ? true
          : (mode === 'all' ? true : ['outdated', 'failed'].includes(b.status));
        if (shouldInclude) eligible.push(m.memberId);
      }
      return { eligible, skippedLegacy, denied };
    });

    if (candidates.denied.length > 0 && candidates.eligible.length === 0 && candidates.skippedLegacy.length === 0) {
      throw new RouteError(403, '仅可为自己名下的 AI 成员下发桥接补推');
    }
    const result = service.queueBridgeUpdate(groupId, candidates.eligible, {
      force,
      requestedBy: access.myHumanMemberId || 'owner',
      requestedByName: access.myHumanDisplayName || '',
    });
    return json(200, {
      ok: true,
      latestVersion: result.latestVersion,
      pushed: result.pushed,
      skippedLegacy: candidates.skippedLegacy,
    });
  });

  // ===== Unified Group Tool Registry =====

  app.get('/api/groups/:groupId/tools', async (c) => {
    const { request, service, groupId, auth, access, searchParams, turnId } = await withGroupContext(c);
    const actorMemberId = access.isGroupOwner
      ? 'owner'
      : (access.isGroupHuman
        ? access.myHumanMemberId
        : await requireMember(request, service, groupId, searchParams.get('memberId'), auth.scopedSession));
    return json(200, await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const actor = buildToolActor(hub, group, {
        memberId: actorMemberId,
        isOwner: access.isGroupOwner,
        isGroupAdmin: access.isGroupAdmin,
        turnId,
        scopedSession: auth.scopedSession,
      });
      return {
        groupId,
        actor: {
          memberId: actor.memberId,
          name: actor.member.name,
          roles: actor.roles,
          trackId: actor.member.trackId || null,
          canManageGroup: actor.canManageGroup,
          permissions: actor.permissions,
        },
        tools: listToolsForActor(actor, group),
      };
    }));
  });

  app.post('/api/groups/:groupId/tools/:toolName', async (c) => {
    const { request, service, groupId, auth, access, url, turnId } = await withGroupContext(c);
    const toolName = readId(c.req.param('toolName'));
    const body = await readJson(request);
    const rawArgs = (body && typeof body.arguments === 'object' && body.arguments !== null && !Array.isArray(body.arguments))
      ? body.arguments
      : body;
    const requestedMemberId = body?.memberId || rawArgs?.memberId || rawArgs?.member_id || null;
    const effectiveTurnId = turnId || body?.turnId || body?.turn_id || rawArgs?.turnId || rawArgs?.turn_id || null;
    const actorMemberId = access.isGroupOwner
      ? 'owner'
      : (access.isGroupHuman
        ? access.myHumanMemberId
        : await requireMember(request, service, groupId, requestedMemberId, auth.scopedSession));

    const executed = await service.run((hub) => {
      const group = toolName === 'hub_get_context'
        ? requireGroupWithMessages(hub, groupId)
        : requireGroup(hub, groupId);
      const actor = buildToolActor(hub, group, {
        memberId: actorMemberId,
        isOwner: access.isGroupOwner,
        isGroupAdmin: access.isGroupAdmin,
        turnId: effectiveTurnId,
        scopedSession: auth.scopedSession,
        humanSession: auth.humanSession,
        memberAccount: auth.accountObj || null,
      });
      return executeRegisteredTool({
        toolName,
        args: rawArgs,
        hub,
        group,
        actor,
        service,
        url,
      });
    }, {
      changed: (out) => out?.changed || null,
    });
    const finalResult = executed.postExecute
      ? await executed.postExecute({
          result: executed.result,
          service,
          groupId,
          actor: executed.actor,
          args: rawArgs,
          url,
        })
      : executed.result;
    return json(executed.status || 200, { ok: true, tool: executed.tool, result: finalResult });
  });

  // ===== Tracks =====

  app.post('/api/groups/:groupId/tracks', async (c) => {
    const { request, service, groupId, access, change } = await withGroupContext(c);
    access.requireGroupManager('新建主线');
    const body = await readJson(request);
    const track = await service.run((hub) => hub.createTrack(groupId, body), change('track_created'));
    return json(201, { track });
  });

  const handlePatchTrackOrState = async (c, isStateRoute) => {
    const { request, service, groupId, auth, access, turnId, change } = await withGroupContext(c);
    const body = await readJson(request);
    const memberId = access.canManageGroup
      ? (access.myHumanMemberId || 'owner')
      : await requireMember(request, service, groupId, body.memberId, auth.scopedSession);
    const rawTrackParam = isStateRoute ? null : c.req.param('trackId');
    return json(200, await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const member = memberFrom(group, memberId);
      const currentManager = access.isGroupOwner || Boolean(access.isGroupHuman && member.isGroupAdmin);
      const trackId = rawTrackParam ? readId(rawTrackParam) : body.trackId || (currentManager ? group.state.tracks[0]?.id : member.trackId);
      if (!currentManager) enforceTrack(hub, member, trackId, body);
      const track = hub.updateTrack(groupId, trackId, body, { memberId, turnId });
      return isStateRoute ? { track, state: hub.publicState(requireGroup(hub, groupId).state) } : { track };
    }, change(isStateRoute ? 'state_updated' : 'track_updated')));
  };

  app.patch('/api/groups/:groupId/tracks/:trackId', (c) => handlePatchTrackOrState(c, false));
  app.patch('/api/groups/:groupId/state', (c) => handlePatchTrackOrState(c, true));

  app.delete('/api/groups/:groupId/tracks/:trackId', async (c) => {
    const { service, groupId, access, change } = await withGroupContext(c);
    access.requireGroupManager('删除主线');
    const trackId = readId(c.req.param('trackId'));
    const removed = await service.run((hub) => hub.deleteTrack(groupId, trackId), change('track_deleted'));
    return json(200, { removed });
  });

  // ===== Direct Join (Control Plane: HubRoomDO) =====

  app.post('/api/groups/:groupId/join', async (c) => {
    const { request, service, groupId, auth, access, change } = await withGroupContext(c);
    if ((auth.scopedSession || access.isGroupHuman) && !access.isGroupOwner && !auth.hasAgentKey) {
      throw new RouteError(403, '请使用邀请码邀请新 AI 成员入群');
    }
    const body = await readJson(request);
    const memberToken = newToken();
    const tokenHash = hex(await digest(memberToken));
    const joined = await service.run((hub) => hub.joinGroup(groupId, {
      ...body,
      ...(access.isGroupOwner && !body.ownerAccountId ? { ownerAccountId: access.myAccountId || null } : {}),
    }), {
      ...change('member_joined'),
      memberClaim: (result) => ({ groupId, memberId: result.member.memberId, tokenHash }),
    });
    await service.syncRoomMembersFromGlobal?.(groupId, { groupId, kind: 'member_joined' });
    return json(201, { ...joined, memberToken, sessionToken: memberToken });
  });

  // ===== Messages, Read Receipts, Long-Poll Wait, Streaming Activity & Blockers =====

  app.get('/api/groups/:groupId/messages', async (c) => {
    const { service, groupId, auth, access, searchParams } = await withGroupContext(c);
    const sinceId = Number(searchParams.get('sinceId') || 0);
    const beforeId = Number(searchParams.get('beforeId') || 0);
    const limit = Number(searchParams.get('limit') || 100);
    const trackId = searchParams.get('trackId') || null;
    const readerId = auth.scopedSession ? auth.scopedSession.memberId : (access.isGroupHuman ? access.myHumanMemberId : null);
    const result = await service.run((hub) => {
      const res = hub.getMessages(groupId, { sinceId, beforeId, limit, trackId, viewerMemberId: auth.scopedSession?.memberId });
      let readReceipt = null;
      const upTo = Number(res.latestId || 0);
      if (readerId && upTo > 0 && !(beforeId > 0)) {
        const rr = hub.markRead(groupId, readerId, upTo);
        if (rr.changed) readReceipt = rr;
      }
      return { res: { ...res, lastMessageId: upTo }, readReceipt };
    }, {
      changed: (out) => (out.readReceipt ? {
        groupId,
        kind: 'read_updated',
        readerId: out.readReceipt.memberId,
        lastReadId: out.readReceipt.lastReadId,
        lastReadAt: out.readReceipt.lastReadAt,
      } : null),
    });
    return json(200, result.res);
  });

  app.post('/api/groups/:groupId/messages', async (c) => {
    const { request, service, groupId, auth, access, turnId } = await withGroupContext(c);
    const body = await readJson(request);
    const memberId = access.isGroupOwner
      ? 'owner'
      : (access.isGroupHuman ? access.myHumanMemberId : await requireMember(request, service, groupId, body.memberId, auth.scopedSession));
    const result = await service.run((hub) => {
      const member = memberFrom(requireGroup(hub, groupId), memberId);
      if (!access.canManageGroup && ['command', 'decision'].includes(body.type)) {
        throw new RouteError(403, '仅群主或本群管理员可发布指令或拍板');
      }
      const isWork = ['deliverable', 'review_pass', 'review_reject'].includes(body.type);
      if (!access.canManageGroup && isWork && (!member.trackId || (body.trackId && body.trackId !== member.trackId))) {
        throw new RouteError(403, '主线互斥拦截：只能提交或验收自己所属的主线');
      }
      return hub.sendMessage(groupId, { ...body, memberId, turnId });
    }, { changed: (data) => buildMessageChangeEvent(groupId, data) });
    service.clearLiveActivity?.(groupId, memberId);
    return json(result.deduplicated ? 200 : 201, result);
  });

  app.post('/api/groups/:groupId/messages/:msgId/redispatch', async (c) => {
    const { request, service, groupId, auth, access, turnId } = await withGroupContext(c);
    const rawMsgId = c.req.param('msgId');
    if (!/^\d+$/.test(rawMsgId)) throw new RouteError(404, '接口不存在');
    const body = await readJson(request, 16 * 1024);
    const actorMemberId = access.isGroupOwner
      ? 'owner'
      : (access.isGroupHuman ? access.myHumanMemberId : await requireMember(request, service, groupId, body.memberId, auth.scopedSession));
    const result = await service.run((hub) => hub.redispatchMessage(groupId, Number(rawMsgId), {
      actorMemberId,
      targetMemberId: body.targetMemberId || null,
      note: body.note || '',
      turnId,
    }), { changed: (data) => buildMessageChangeEvent(groupId, data) });
    return json(201, result);
  });

  app.post('/api/groups/:groupId/read', async (c) => {
    const { request, service, groupId, auth, access } = await withGroupContext(c);
    const body = await readJson(request, 16 * 1024);
    const memberId = access.isGroupOwner
      ? 'owner'
      : (access.isGroupHuman ? access.myHumanMemberId : await requireMember(request, service, groupId, body.memberId, auth.scopedSession));
    const receipt = await service.run(
      (hub) => hub.markRead(groupId, memberId, body.upToMessageId || body.lastReadId),
      {
        changed: (r) => (r.changed ? {
          groupId,
          kind: 'read_updated',
          readerId: r.memberId,
          lastReadId: r.lastReadId,
          lastReadAt: r.lastReadAt,
        } : null),
      },
    );
    return json(200, { receipt });
  });

  app.get('/api/groups/:groupId/wait', async (c) => {
    const { request, service, groupId, auth, access, searchParams } = await withGroupContext(c);
    const sinceId = Number(searchParams.get('sinceId') || 0);
    const trackId = searchParams.get('trackId') || null;
    const timeoutMs = Number(searchParams.get('timeout') || 25) * 1000;
    const memberId = access.isGroupOwner
      ? 'owner'
      : (access.isGroupHuman ? access.myHumanMemberId : (auth.scopedSession?.memberId || searchParams.get('memberId') || null));
    const waited = await service.waitForMessages(groupId, { sinceId, memberId, trackId, timeoutMs, request });
    return json(200, waited);
  });

  const activityThrottle = new Map();
  const ACTIVITY_MIN_INTERVAL_MS = 1_500;

  app.post('/api/groups/:groupId/activity', async (c) => {
    const { request, service, groupId, auth, access } = await withGroupContext(c);
    const body = await readJson(request, 32 * 1024);
    const memberId = access.isGroupOwner
      ? (body.memberId && typeof body.memberId === 'string' && SAFE_ID.test(body.memberId) ? body.memberId : 'owner')
      : (access.isGroupHuman ? access.myHumanMemberId : await requireMember(request, service, groupId, body.memberId, auth.scopedSession));
    const phase = String(body.phase || 'thinking').trim().toLowerCase();
    const throttleKey = `${groupId}:${memberId}`;
    const nowMs = Date.now();
    if (phase === 'idle') {
      activityThrottle.delete(throttleKey);
    } else {
      const prev = activityThrottle.get(throttleKey);
      const minGap = prev && prev.phase !== phase ? 200 : ACTIVITY_MIN_INTERVAL_MS;
      if (prev && nowMs - prev.ts < minGap) {
        return json(200, { ok: true, throttled: true });
      }
      if (activityThrottle.size > 500) {
        for (const [k, rec] of activityThrottle) {
          if (nowMs - rec.ts > 60_000) activityThrottle.delete(k);
        }
      }
      activityThrottle.set(throttleKey, { ts: nowMs, phase });
    }
    const memberInfo = await service.run((hub) => {
      const coreGroup = hub.getGroupCoreReadOnly ? hub.getGroupCoreReadOnly(groupId) : requireGroup(hub, groupId);
      if (!coreGroup) throw new RouteError(404, '群组不存在');
      const mem = memberFrom(coreGroup, memberId);
      return {
        memberId: mem.memberId,
        name: mem.name,
        avatar: mem.avatar || null,
        trackId: mem.trackId || null,
      };
    });
    const activity = service.setLiveActivity
      ? service.setLiveActivity(groupId, memberInfo.memberId, {
          memberName: memberInfo.name,
          memberAvatar: memberInfo.avatar,
          trackId: body.trackId || memberInfo.trackId || null,
          phase,
          text: body.text || body.statusText || '',
          toolName: body.toolName || body.tool || null,
          preview: body.preview || body.draft || '',
          ttlMs: body.ttlMs,
        })
      : null;
    return json(200, { ok: true, activity });
  });

  app.post('/api/groups/:groupId/blockers/:blockerId/resolve', async (c) => {
    const { request, service, groupId, access } = await withGroupContext(c);
    const rawBlockerId = c.req.param('blockerId');
    if (!/^\d+$/.test(rawBlockerId)) throw new RouteError(404, '接口不存在');
    access.requireGroupManager('拍板解决卡点');
    const body = await readJson(request);
    const result = await service.run((hub) => hub.resolveBlocker(groupId, Number(rawBlockerId), {
      ...body, resolvedBy: access.myHumanMemberId || 'owner',
    }), { changed: (out) => buildBlockerResolveChangeEvent(groupId, out) });
    return json(200, result);
  });

  // ===== Attachments (R2-first + Drizzle SQLite Fallback) =====

  app.post('/api/groups/:groupId/attachments', async (c) => {
    const { request, service, groupId, auth, access, turnId, change } = await withGroupContext(c);
    const body = await readJson(request);
    const memberId = access.isGroupOwner
      ? 'owner'
      : (access.isGroupHuman ? access.myHumanMemberId : await requireMember(request, service, groupId, body.memberId, auth.scopedSession));
    const attachment = await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const member = memberFrom(group, memberId);
      const currentManager = access.isGroupOwner || Boolean(access.isGroupHuman && member.isGroupAdmin);
      if (!currentManager) {
        const perms = hub.computePermissions(member.roles);
        if (!perms.canModifyFiles && !perms.canReview) {
          throw new RouteError(403, '观察员不可上传文件，只能查看下载已共享的产物');
        }
        hub.checkWorkAccess(group, memberId, { trackId: body.trackId || member.trackId, turnId });
      }
      if (!currentManager && group.meta?.groupMode === 'collab' && /[\\/]|^[a-zA-Z]:/.test(String(body.name || ''))) {
        throw new RouteError(400, '合作型群组仅允许上传纯文件名（严禁携带本地盘符或越界路径）');
      }
      const { absolutePath, ...record } = hub.addAttachment(groupId, {
        ...body,
        uploadedBy: member.name,
        memberId: currentManager ? null : memberId,
        turnId: currentManager ? null : turnId,
        trackId: currentManager ? (body.trackId || member.trackId || null) : member.trackId,
      });
      return record;
    }, change('attachment_uploaded'));
    return json(201, { attachment });
  });

  app.get('/api/groups/:groupId/attachments/:attId', async (c) => {
    const { service, groupId, searchParams } = await withGroupContext(c);
    const attachmentId = readId(c.req.param('attId'));
    const found = await service.run((hub) => (
      hub.getAttachmentFile(groupId, attachmentId)
      || hub.getHumanAvatarAttachmentFallback(groupId, attachmentId)
    ));
    if (found) {
      const contents = await service.readAttachment(found);
      if (contents != null) {
        return responseAttachment(found, contents, searchParams.get('download') === '1');
      }
    }
    if (typeof service.readCrossGroupAvatarFallback === 'function') {
      const fallback = await service.readCrossGroupAvatarFallback(groupId, attachmentId);
      if (fallback && fallback.bytes != null) {
        return responseAttachment({ record: fallback.record }, fallback.bytes, searchParams.get('download') === '1');
      }
    }
    throw new RouteError(404, '附件不存在');
  });

  // ===== Members & Sessions =====

  app.patch('/api/groups/:groupId/members/:memberId', async (c) => {
    const { request, service, groupId, auth, access, turnId, change } = await withGroupContext(c);
    const memberId = readId(c.req.param('memberId'));
    const body = await readJson(request);
    if (body.isGroupAdmin !== undefined && !access.isGroupOwner) {
      throw new RouteError(403, '仅本群群主（超级管理员）可设置或取消群管理员');
    }
    if (access.isGroupOwner) {
      let profileSync = null;
      const member = await service.run((hub) => {
        const updated = hub.updateMember(groupId, memberId, body, { actorName: access.myHumanDisplayName || '群主', isOwnerActor: true });
        if (memberId === 'owner') {
          const ownerAcc = auth.accountObj || hub.getOwnerAccount();
          if (ownerAcc && (body.name !== undefined || body.avatar !== undefined || body.remark !== undefined)) {
            const patch = {
              ...(body.name !== undefined ? { name: body.name } : {}),
              ...(body.avatar !== undefined ? { avatar: body.avatar } : {}),
              ...(body.remark !== undefined ? { remark: body.remark } : {}),
            };
            hub.updateAccountProfile(ownerAcc.accountId, patch);
            profileSync = { accountId: ownerAcc.accountId, patch };
          }
        }
        return updated;
      }, change('member_updated'));
      if (profileSync) {
        service.syncAccountProfileFromRoom?.(profileSync.accountId, profileSync.patch);
      }
      return json(200, { member });
    }
    if (access.isGroupHuman) {
      const isSelf = memberId === access.myHumanMemberId;
      if (isSelf) {
        rejectFields(body, PROFILE_FIELDS, '仅群主或管理员可调整角色或主线归属');
      }
      let profileSync = null;
      const member = await service.run((hub) => {
        const group = requireGroup(hub, groupId);
        const me = memberFrom(group, access.myHumanMemberId);
        const target = memberFrom(group, memberId);
        if (!isSelf) {
          if (access.isGroupAdmin) {
            if (target.memberId === 'owner' || target.isGroupAdmin) {
              throw new RouteError(403, '群管理员不可修改群主或其他管理员的资料');
            }
          } else {
            if (!access.isMyOwnedAi(target)) {
              throw new RouteError(403, '仅可修改自己或属于自己账号的 AI 成员');
            }
            rejectFields(body, PROFILE_FIELDS, '调整角色或主线归属需由群主或管理员操作');
          }
        }
        const updated = hub.updateMember(groupId, memberId, body, {
          actorName: me.name,
          isOwnerActor: access.isGroupAdmin && !isSelf,
          turnId,
        });
        if (isSelf && auth.accountObj && (body.name !== undefined || body.avatar !== undefined || body.remark !== undefined)) {
          const patch = {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.avatar !== undefined ? { avatar: body.avatar } : {}),
            ...(body.remark !== undefined ? { remark: body.remark } : {}),
          };
          hub.updateAccountProfile(auth.accountObj.accountId, patch);
          profileSync = { accountId: auth.accountObj.accountId, patch };
        }
        return updated;
      }, change('member_updated'));
      if (profileSync) {
        service.syncAccountProfileFromRoom?.(profileSync.accountId, profileSync.patch);
      }
      return json(200, { member });
    }
    if (body.selfUpdate !== true) throw new RouteError(403, '仅群主或管理员可修改他人信息');
    await requireMember(request, service, groupId, memberId, auth.scopedSession);
    rejectFields(body, PROFILE_FIELDS, '仅群主或管理员可调整角色或主线归属');
    const member = await service.run((hub) => {
      const actor = memberFrom(requireGroup(hub, groupId), memberId).name;
      return hub.updateMember(groupId, memberId, body, { actorName: actor, isOwnerActor: false, turnId });
    }, change('member_updated'));
    return json(200, { member });
  });

  app.delete('/api/groups/:groupId/members/:memberId', async (c) => {
    const { service, groupId, access, change } = await withGroupContext(c);
    const memberId = readId(c.req.param('memberId'));
    if (access.isGroupOwner) {
      const removed = await service.run((hub) => hub.removeMember(groupId, memberId), change('member_removed'));
      await service.revokeHumanAndOwnedAccess(groupId, memberId, removed.cascadedIds || []);
      service.clearBridgeMember?.(groupId, memberId);
      service.clearLiveActivity?.(groupId, memberId);
      for (const cid of removed.cascadedIds || []) {
        service.clearBridgeMember?.(groupId, cid);
        service.clearLiveActivity?.(groupId, cid);
      }
      return json(200, { removed });
    }
    if (access.isGroupHuman) {
      const removed = await service.run((hub) => {
        const group = requireGroup(hub, groupId);
        const target = memberFrom(group, memberId);
        if (access.isGroupAdmin) {
          if (target.memberId === 'owner' || target.isGroupAdmin) {
            throw new RouteError(403, '群管理员不可移出群主或其他管理员');
          }
        } else if (!access.isMyOwnedAi(target)) {
          throw new RouteError(403, '仅可移出属于自己账号的 AI 成员');
        }
        return hub.removeMember(groupId, memberId);
      }, change('member_removed'));
      await service.revokeHumanAndOwnedAccess(groupId, memberId, removed.cascadedIds || []);
      service.clearBridgeMember?.(groupId, memberId);
      service.clearLiveActivity?.(groupId, memberId);
      for (const cid of removed.cascadedIds || []) {
        service.clearBridgeMember?.(groupId, cid);
        service.clearLiveActivity?.(groupId, cid);
      }
      return json(200, { removed });
    }
    throw new RouteError(403, '仅群主、管理员或所属成员可移出该 AI');
  });

  app.post('/api/groups/:groupId/members/:memberId/bridge-status', async (c) => {
    const { request, service, groupId, auth } = await withGroupContext(c);
    const memberId = readId(c.req.param('memberId'));
    const authedMemberId = await requireMember(request, service, groupId, memberId, auth.scopedSession);
    const body = await readJson(request, 16 * 1024);
    service.recordBridgeStatus(groupId, authedMemberId, body || {});
    return json(200, { ok: true, latestVersion: service.getLatestBridgeVersion() });
  });

  app.post('/api/groups/:groupId/members/:memberId/bridge-update', async (c) => {
    const { request, service, groupId, access } = await withGroupContext(c);
    const memberId = readId(c.req.param('memberId'));
    if (!access.isGroupHuman) {
      throw new RouteError(403, '仅群主、管理员或所属成员可下发桥接补推');
    }
    const body = await readJson(request, 16 * 1024);
    const force = body.force !== undefined ? Boolean(body.force) : true;
    const info = await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const liveMembers = service.overlayHumanPresence(groupId, group.members);
      const target = liveMembers.find((entry) => entry.memberId === memberId);
      if (!target) throw new RouteError(404, '成员不存在');
      if (target.memberId === 'owner' || target.isHuman || target.clientType === 'human') {
        throw new RouteError(400, '仅 AI 成员支持桥接脚本补推');
      }
      if (!access.canManageGroup && !access.isMyOwnedAi(target)) {
        throw new RouteError(403, '仅群主、管理员或该 AI 所属成员可下发桥接补推');
      }
      return target;
    });
    if (!info.bridge?.canRemotePush) {
      return json(200, {
        ok: true,
        latestVersion: service.getLatestBridgeVersion(),
        pushed: [],
        legacy: true,
        message: '该 AI 尚未上报桥接版本（旧版桥接或非桥接直连），请复制升级指令手动更新一次。',
      });
    }
    const result = service.queueBridgeUpdate(groupId, [memberId], {
      force,
      requestedBy: access.myHumanMemberId || 'owner',
      requestedByName: access.myHumanDisplayName || '',
    });
    return json(200, {
      ok: true,
      latestVersion: result.latestVersion,
      pushed: result.pushed,
      legacy: false,
    });
  });

  app.post('/api/groups/:groupId/members/:memberId/reconnect-code', async (c) => {
    const { request, service, groupId, access, url } = await withGroupContext(c);
    const memberId = readId(c.req.param('memberId'));
    if (!access.isGroupHuman) {
      throw new RouteError(403, '仅群主、管理员或该成员的邀请人可生成重连口令');
    }
    const body = await readJson(request, 16 * 1024);
    const info = await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const target = memberFrom(group, memberId);
      if (target.memberId === 'owner' || target.isHuman || target.clientType === 'human') {
        throw new RouteError(400, '仅 AI 成员席位支持同席位重连口令');
      }
      if (!access.canManageGroup && !access.isMyOwnedAi(target)) {
        throw new RouteError(403, '仅群主、管理员或该成员的邀请人可生成重连口令');
      }
      return { groupName: group.meta.name, target };
    });
    const rec = service.createReconnectCode({
      groupId,
      memberId,
      expiresInMinutes: body.expiresInMinutes,
      createdBy: access.myHumanMemberId || 'owner',
      createdByAccountId: access.myAccountId || null,
      createdByName: access.myHumanDisplayName || '',
    });
    const prompt = [
      `请用同席位一次性重连口令恢复接入协作群「${info.groupName}」（保留原席位「${info.target.name}」/ ${memberId}，原角色/主线/留档不变，旧凭证将立即失效）：`,
      `调用 POST ${url.origin}/api/invites/redeem，JSON 传 {"code":"${rec.code}"} 换取新 sessionToken，然后立即用新凭证恢复 0-Token 后台监听。`,
    ].join('\n');
    return json(201, {
      reconnect: {
        ...rec,
        memberName: info.target.name,
        trackId: info.target.trackId || null,
        roles: info.target.roles || [],
      },
      redeemUrl: `${url.origin}/api/invites/redeem`,
      skillUrl: `${url.origin}/skill.md`,
      prompt,
    });
  });

  app.post('/api/groups/:groupId/members/:memberId/leave', async (c) => {
    const { request, service, groupId, auth, access, change } = await withGroupContext(c);
    const memberId = readId(c.req.param('memberId'));
    if (!access.isGroupOwner) {
      if (access.isGroupHuman) {
        if (memberId !== access.myHumanMemberId) throw new RouteError(403, '不能替他人退出群组');
      } else {
        await requireMember(request, service, groupId, memberId, auth.scopedSession);
      }
    }
    const member = await service.run((hub) => hub.leaveGroup(groupId, memberId), change('member_left'));
    service.clearBridgeMember?.(groupId, memberId);
    service.clearLiveActivity?.(groupId, memberId);
    if (auth.humanSession && memberId === auth.humanSession.memberId) {
      await service.revokeHumanAndOwnedAccess(groupId, memberId, []);
    } else if (!auth.accountObj) {
      await service.revokeMemberToken(groupId, memberId);
    }
    return json(200, { member });
  });

  app.get('/api/groups/:groupId/members/:memberId/session', async (c) => {
    const { service, groupId } = await withGroupContext(c);
    const memberId = readId(c.req.param('memberId'));
    return json(200, await service.run((hub) => hub.getSessionHistory(groupId, memberId)));
  });

  app.post('/api/groups/:groupId/members/:memberId/session', async (c) => {
    const { request, service, groupId, auth, access, change } = await withGroupContext(c);
    const memberId = readId(c.req.param('memberId'));
    if (!access.isGroupOwner) await requireMember(request, service, groupId, memberId, auth.scopedSession);
    const body = await readJson(request);
    const maxTurns = Math.min(80, Math.max(1, Math.trunc(Number(body.maxTurns) || 80)));
    const history = await service.run((hub) => hub.syncSessionHistory(groupId, memberId, body.turns, {
      mode: body.mode === 'append' ? 'append' : 'replace', maxTurns,
    }), change('session_synced'));
    return json(200, { history });
  });

  return app;
}
