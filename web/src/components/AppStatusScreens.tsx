import React from 'react';
import { RefreshCw, Sparkles, WifiOff } from 'lucide-react';
import { cn } from '@/lib/utils';
import { quotaPauseText } from '@/lib/dailyQuota';
import { useHubStore } from '@/store/useHubStore';
import { TooltipProvider } from '@/components/ui/Tooltip';
import { ToastStack, type ToastItem } from '@/components/ui/Toast';

export function QuotaStatusBar({ className }: { className?: string }) {
  const reset = useHubStore((s) => s.quotaResetAt);
  if (!reset) return null;
  return (
    <div
      role="status"
      data-testid="quota-status-bar"
      className={cn(
        'flex shrink-0 items-center gap-1.5 border-b border-amber-500/25 bg-amber-500/12 px-3.5 py-1.5 text-[12px] text-amber-800 dark:text-amber-200',
        className,
      )}
    >
      <WifiOff className="h-3.5 w-3.5 shrink-0" />
      {quotaPauseText(reset)}
    </div>
  );
}

export const RealtimeStatusBar = React.memo(function RealtimeStatusBar({
  onReconnect,
}: {
  onReconnect: () => void;
}) {
  const sseStatus = useHubStore((s) => s.sseStatus);
  const quotaResetAt = useHubStore((s) => s.quotaResetAt);
  if (quotaResetAt) return <QuotaStatusBar />;
  if (sseStatus !== 'reconnecting' && sseStatus !== 'offline') return null;

  return (
    <div
      role="status"
      data-testid="sse-status-bar"
      className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/25 bg-amber-500/12 px-3.5 py-1.5 text-[12px] text-amber-800 dark:text-amber-200"
    >
      <span className="flex min-w-0 items-center gap-1.5 truncate">
        <WifiOff className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">
          {sseStatus === 'offline' ? '当前网络已断开，消息将在恢复后同步' : '实时连接已断开，正在自动重连…'}
        </span>
      </span>
      <button
        type="button"
        onClick={onReconnect}
        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/20 hover:bg-amber-500/30 px-2.5 py-0.5 text-[11.5px] font-medium transition-colors cursor-pointer"
      >
        <RefreshCw className="h-3 w-3" />
        立即重连
      </button>
    </div>
  );
});

export function BootSplash() {
  return (
    <div className="flex h-dvh w-full items-center justify-center">
      <div className="flex items-center gap-3 rounded-full border border-[var(--glass-rim)] bg-[var(--bg-elevated)] apple-glass px-5 py-2.5 shadow-[var(--shadow-popover)]">
        <Sparkles className="h-4 w-4 animate-pulse text-[var(--accent)]" />
        <span className="text-[13.5px] font-medium text-[var(--text-primary)]">正在连接 Agent Atelier Hub…</span>
      </div>
    </div>
  );
}

export function BootErrorScreen({
  toasts,
  onDismissToast,
  bootError,
  bootRetrying,
  onRetry,
}: {
  toasts: ToastItem[];
  onDismissToast: (id: string) => void;
  bootError: string | null;
  bootRetrying: boolean;
  onRetry: () => void;
}) {
  const quotaResetAt = useHubStore((s) => s.quotaResetAt);
  return (
    <TooltipProvider>
      <ToastStack items={toasts} onDismiss={onDismissToast} />
      <div className="login-screen relative flex min-h-dvh w-full flex-col items-center justify-center px-4 py-8">
        <div
          style={{ boxShadow: 'var(--shadow-modal)' }}
          className="w-full max-w-[440px] rounded-[26px] border border-[var(--glass-rim)] bg-[var(--bg-elevated)] apple-glass p-6 sm:p-7 text-center"
        >
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-500/15 text-amber-600 dark:text-amber-300">
            <WifiOff className="h-6 w-6" />
          </div>
          <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
            {quotaResetAt ? '今日协作服务额度已用完' : '暂时无法连接到协作服务'}
          </h2>
          <p className="mt-2 text-[13px] leading-relaxed text-[var(--text-secondary)]">
            {quotaResetAt ? '额度重置后会自动重新连接。' : '你的登录状态并未失效，通常是网络波动或代理刚唤醒导致的连接超时。网络恢复后会自动重连，也可以直接点下方重试。'}
          </p>
          {bootError && (
            <p className="mt-3 rounded-xl bg-amber-500/10 px-3 py-2 text-[12px] text-amber-700 dark:text-amber-200 break-words">
              {bootError}
            </p>
          )}
          {!quotaResetAt && <button
            type="button"
            disabled={bootRetrying}
            onClick={onRetry}
            style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
            className="mt-5 flex w-full items-center justify-center gap-2 rounded-[14px] py-2.5 text-[14px] font-medium transition-opacity hover:opacity-95 disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={cn('h-4 w-4', bootRetrying && 'animate-spin')} />
            {bootRetrying ? '正在重新连接…' : '重新连接'}
          </button>}
        </div>
      </div>
    </TooltipProvider>
  );
}
