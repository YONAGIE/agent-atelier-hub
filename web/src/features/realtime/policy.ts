import type { GroupDetail, GroupSummary, HubMessage } from '@/types/hub';
import { checkMessageMentionsMe } from '../../lib/mentions.ts';

export const BACKGROUND_GRACE_MS = 5 * 60_000;
export const HEALTHY_POLL_MS = 2 * 60_000;
export const INITIAL_RETRY_MS = 5_000;
export const nextRetryMs = (delay: number) => Math.min(delay * 2, 60_000);

// A successful handshake isn't proof of a healthy connection. Proxies can
// accept WS/SSE and close it immediately, including after the first ping.
export function createStreamBackoff() {
  let openedAt: number | null = null;
  let delay = INITIAL_RETRY_MS;
  const reset = () => {
    openedAt = null;
    delay = INITIAL_RETRY_MS;
  };
  const opened = () => { openedAt = Date.now(); };
  const failed = () => {
    if (openedAt !== null && Date.now() - openedAt >= 60_000) reset();
    openedAt = null;
    const wait = delay;
    delay = nextRetryMs(delay);
    return wait;
  };
  return { opened, failed, reset };
}

const directoryChanges = new Set([
  'group_created', 'group_dissolved', 'meta_updated', 'github_pulled',
  'member_joined', 'member_left', 'member_removed',
]);

export const changesDirectory = (kind: string) => directoryChanges.has(kind);

/** Preserve the last contiguous cursor if we missed data while disconnected. */
export function hasMessageGap(detail: GroupDetail, incoming: HubMessage[]): boolean {
  let cursor = detail.messages.at(-1)?.id || 0;
  for (const msg of incoming) {
    if (msg.id > cursor + 1) return true;
    cursor = Math.max(cursor, msg.id);
  }
  return false;
}

/** Both the global and the per-room channel can deliver the same event. */
export function patchInactiveSummary(
  group: GroupSummary, incoming: HubMessage[], updatedBlocker?: HubMessage,
): GroupSummary {
  const lastId = group.lastMessage?.id || 0;
  const fresh = incoming.filter((m) => m.id > lastId);
  const newest = fresh.at(-1);
  const recent = group.recentResolvedBlockerIds || [];
  const resolved = updatedBlocker?.blockerStatus === 'resolved' && !recent.includes(updatedBlocker.id)
    ? updatedBlocker : null;
  if (!newest && !resolved) return group;
  let unreadCount = group.unreadCount || 0;
  let unreadMentionCount = group.unreadMentionCount || 0;
  let latestUnreadMention = group.latestUnreadMention;
  let openBlockerCount = group.openBlockerCount || 0;
  for (const m of fresh) {
    if (m.type === 'blocker' && m.blockerStatus === 'open') openBlockerCount++;
    if (m.memberId === group.myMemberId || m.type === 'system') continue;
    unreadCount++;
    const kind = checkMessageMentionsMe(m, {
      myMemberId: group.myMemberId,
      isOwner: group.isGroupOwner,
    });
    if (kind) {
      unreadMentionCount++;
      latestUnreadMention = {
        id: m.id, senderName: m.senderName || m.memberId, kind, createdAt: m.createdAt,
        content: (m.content || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      };
    }
  }
  if (resolved) openBlockerCount = Math.max(0, openBlockerCount - 1);
  return {
    ...group,
    ...(resolved ? { recentResolvedBlockerIds: [...recent.slice(-31), resolved.id] } : {}),
    ...(newest ? { lastMessage: newest, updatedAt: newest.createdAt || group.updatedAt } : {}),
    unreadCount, unreadMentionCount, latestUnreadMention, openBlockerCount,
  };
}
