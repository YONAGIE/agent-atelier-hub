import type { GroupDetail, HubMessage } from '@/types/hub';

/**
 * Pure merge helper for zero-RTT pushed WebSocket / optimistic messages.
 * Preserves `base.members` reference so ChatMessage React.memo stays warm.
 */
export function mergePushedMessages(
  base: GroupDetail,
  incomingMsgs: HubMessage[],
  updatedBlocker?: HubMessage | null,
): {
  changed: boolean;
  nextDetail: GroupDetail;
  added: HubMessage[];
  newestMsg: HubMessage | undefined;
  maxId: number;
} {
  const existingIds = new Set((base.messages || []).map((m) => m.id));
  const nextMessages = base.messages ? [...base.messages] : [];
  let changed = false;

  if (updatedBlocker) {
    const idx = nextMessages.findIndex((m) => m.id === updatedBlocker.id);
    if (idx >= 0) {
      nextMessages[idx] = updatedBlocker;
      changed = true;
    } else if (base.openBlockers?.some((b) => b.id === updatedBlocker.id)) {
      // Pinned blockers can predate the visible page, even without a decision message.
      changed = true;
    }
  }

  const added: HubMessage[] = [];
  for (const m of incomingMsgs) {
    if (!m || typeof m.id !== 'number') continue;
    if (existingIds.has(m.id)) {
      const idx = nextMessages.findIndex((x) => x.id === m.id);
      const prevMsg = idx >= 0 ? nextMessages[idx] : null;
      if (
        prevMsg &&
        (prevMsg.content !== m.content ||
          prevMsg.blockerStatus !== m.blockerStatus ||
          prevMsg.heldAt !== m.heldAt ||
          prevMsg.resolutionNote !== m.resolutionNote)
      ) {
        nextMessages[idx] = m;
        changed = true;
      }
    } else {
      existingIds.add(m.id);
      nextMessages.push(m);
      added.push(m);
      changed = true;
    }
  }

  if (!changed) {
    const newest = nextMessages[nextMessages.length - 1];
    const maxId = Math.max(newest?.id || 0, base.latestMessageId || 0);
    return { changed: false, nextDetail: base, added, newestMsg: newest, maxId };
  }

  nextMessages.sort((a, b) => a.id - b.id);

  let nextOpenBlockers = base.openBlockers ? [...base.openBlockers] : [];
  if (updatedBlocker) {
    if (updatedBlocker.blockerStatus === 'open') {
      const bIdx = nextOpenBlockers.findIndex((b) => b.id === updatedBlocker.id);
      if (bIdx >= 0) nextOpenBlockers[bIdx] = updatedBlocker;
      else nextOpenBlockers.push(updatedBlocker);
    } else {
      nextOpenBlockers = nextOpenBlockers.filter((b) => b.id !== updatedBlocker.id);
    }
  }
  for (const m of added) {
    if (m.type === 'blocker' && m.blockerStatus === 'open') {
      if (!nextOpenBlockers.some((b) => b.id === m.id)) nextOpenBlockers.push(m);
    }
  }

  const newestMsg = nextMessages[nextMessages.length - 1];
  const maxId = Math.max(newestMsg?.id || 0, base.latestMessageId || 0);
  const nextDetail: GroupDetail = {
    ...base,
    messages: nextMessages,
    openBlockers: nextOpenBlockers,
    latestMessageId: maxId,
    totalMessageCount: Math.max((base.totalMessageCount || 0) + added.length, nextMessages.length),
  };

  return { changed: true, nextDetail, added, newestMsg, maxId };
}
