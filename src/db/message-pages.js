// Perform separate index seeks for track-local and global messages. SQLite
// otherwise sorts an unbounded OR result before applying LIMIT on busy rooms.
export function readMessageWindow(options, { query, count, latest }) {
  const { limit, afterId, beforeId, trackId, includeCount, tailOnly } = options;
  const after = Number(afterId) || 0;
  const before = Number(beforeId) || 0;
  const ascending = (after > 0 || options.scanSize > 0) && !tailOnly;
  const size = ascending ? Math.min(500, Math.max(0, Number(options.scanSize) || 0))
    : (!limit && !before) ? 0 : Math.min(500, Math.max(1, Number(limit) || 60));
  const take = size ? size + (tailOnly ? 0 : 1) : 0;
  const scopes = trackId ? [trackId, null] : [undefined];
  let totalMessageCount = 0;
  const messages = [];
  for (const track of scopes) {
    if (includeCount) totalMessageCount += count(track);
    for (const row of query({ after, before, track, ascending, take })) {
      messages.push(JSON.parse(row.payload));
    }
  }
  if (trackId) messages.sort((a, b) => ascending ? a.id - b.id : b.id - a.id);
  const hasMoreMessages = Boolean(size && messages.length > size);
  if (hasMoreMessages) messages.length = size;
  if (!ascending) messages.reverse();
  return {
    messages, hasMoreMessages, totalMessageCount,
    latestMessageId: tailOnly ? (messages.at(-1)?.id || after) : latest(),
    oldestMessageId: messages[0]?.id ?? null,
  };
}
