import type { GroupDetail, HubMessage } from '@/types/hub';

type HistoryPage = Pick<GroupDetail, 'messages' | 'hasMoreMessages'>;

/** Scrolling reads one page. A jump fills only the gap to its target, newest page first. */
export async function readOlderPages(
  beforeId: number,
  targetId: number | undefined,
  getPage: (opts: { beforeId: number; limit: number; lite: true }) => Promise<HistoryPage>,
): Promise<HistoryPage> {
  const pages: HubMessage[][] = [];
  let hasMoreMessages = true;
  while (hasMoreMessages && (targetId === undefined || beforeId > targetId)) {
    const limit = targetId === undefined ? 60 : Math.min(500, Math.max(60, beforeId - targetId));
    const response = await getPage({ beforeId, limit, lite: true });
    const page = response.messages.filter((m) => m.id < beforeId);
    if (!page.length) {
      hasMoreMessages = false;
      break;
    }
    pages.push(page);
    beforeId = page[0].id;
    hasMoreMessages = Boolean(response.hasMoreMessages);
    if (targetId === undefined) break;
  }
  return { messages: pages.reverse().flat(), hasMoreMessages };
}
