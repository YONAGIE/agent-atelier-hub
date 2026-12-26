// Other 503s are transient failures. Only the server's explicit daily-quota
// response should stop background work until the next UTC day.
export function isDailyQuotaError(status: number, data: unknown): boolean {
  return status === 503 && Boolean(data && typeof data === 'object' &&
    'code' in data && data.code === 'DO_QUOTA_EXCEEDED');
}

export function nextQuotaReset(now: number, response?: unknown): number {
  if (response && typeof response === 'object' && 'resetAt' in response && typeof response.resetAt === 'string') {
    const reset = Date.parse(response.resetAt);
    if (Number.isFinite(reset) && reset > now) return reset;
    if ('retryAfterSeconds' in response && typeof response.retryAfterSeconds === 'number' &&
      response.retryAfterSeconds > 0 && response.retryAfterSeconds <= 86_400) {
      return now + response.retryAfterSeconds * 1000;
    }
  }
  const midnight = new Date(now);
  midnight.setUTCHours(24, 0, 0, 0);
  return midnight.getTime();
}

export function quotaPauseText(resetAt: number): string {
  const localTime = new Date(resetAt).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return `今日读写额度已用完，暂停自动刷新，预计 ${localTime} 恢复`;
}
