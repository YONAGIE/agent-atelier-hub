import { useCallback, useState } from 'react';
import type { ToastItem } from '@/components/ui/Toast';
import type { PushToastFn } from '@/features/mentions/useMentionAlerts';

export function useToastQueue() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const pushToast: PushToastFn = useCallback((message, tone = 'info', opts) => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [
      ...prev.slice(-3),
      { id, message, tone, actionLabel: opts?.actionLabel, onAction: opts?.onAction },
    ]);
    window.setTimeout(
      () => setToasts((prev) => prev.filter((t) => t.id !== id)),
      opts?.durationMs ?? (tone === 'mention' ? 6000 : 3400),
    );
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  return { toasts, pushToast, dismissToast };
}
