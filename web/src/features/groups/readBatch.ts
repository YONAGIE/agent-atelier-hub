// Send one high-water mark per second while messages stream in. Flush the old
// group on switch, and forget all state on account changes.
export function createReadBatch(send: (groupId: string, id: number) => Promise<unknown>) {
  let latest: { groupId: string; id: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clear = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const flush = () => {
    if (!latest || timer === null) return;
    clear();
    const receipt = latest;
    void send(receipt.groupId, receipt.id).catch(() => {
      // Allow the next detail refresh to retry a failed write.
      if (receipt === latest) latest = null;
    });
  };

  const queue = (groupId: string, id: number) => {
    if (id <= 0 || (latest?.groupId === groupId && latest.id >= id)) return;
    if (latest?.groupId !== groupId) flush();
    latest = { groupId, id };
    timer ??= setTimeout(flush, 1000);
  };

  const reset = () => {
    clear();
    latest = null;
  };
  return { queue, flush, reset };
}
