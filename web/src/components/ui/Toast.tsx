import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { AlertCircle, ArrowRight, AtSign, CheckCircle2, Info } from 'lucide-react';
import { APPLE_EASE, cn } from '@/lib/utils';

export interface ToastItem {
  id: string;
  message: string;
  tone?: 'info' | 'success' | 'error' | 'mention';
  actionLabel?: string;
  onAction?: () => void;
}

export function ToastStack({ items, onDismiss }: { items: ToastItem[]; onDismiss: (id: string) => void }) {
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed top-5 left-1/2 z-[100] flex -translate-x-1/2 flex-col items-center gap-2 px-4 w-full max-w-[480px]"
    >
      <AnimatePresence initial={false}>
        {items.map((t) => (
          <motion.button
            key={t.id}
            type="button"
            onClick={() => {
              if (t.onAction) t.onAction();
              onDismiss(t.id);
            }}
            initial={{ opacity: 0, y: -12, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -10, scale: 0.96 }}
            transition={{ duration: 0.2, ease: APPLE_EASE }}
            style={{ boxShadow: 'var(--shadow-popover)' }}
            className={cn(
              'pointer-events-auto inline-flex items-center gap-2 rounded-full border px-4 py-2 text-[13px] font-medium apple-glass cursor-pointer max-w-full text-left',
              t.tone === 'error'
                ? 'border-rose-400/35 bg-rose-50/92 text-rose-700 dark:bg-rose-950/88 dark:text-rose-200'
                : t.tone === 'mention'
                  ? 'border-amber-500/40 bg-amber-50/[0.96] text-amber-900 dark:bg-[#2a2319]/[0.96] dark:text-amber-100'
                  : t.tone === 'success'
                    ? 'border-emerald-400/35 bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)]',
            )}
          >
            {t.tone === 'error' ? (
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-500" />
            ) : t.tone === 'mention' ? (
              <AtSign className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-300" />
            ) : t.tone === 'success' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
            ) : (
              <Info className="h-4 w-4 shrink-0 text-[var(--accent)]" />
            )}
            <span className="truncate">{t.message}</span>
            {t.actionLabel && (
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-amber-500/18 px-2 py-0.5 text-[11.5px] font-semibold text-amber-700 dark:text-amber-200">
                {t.actionLabel}
                <ArrowRight className="h-3 w-3" />
              </span>
            )}
          </motion.button>
        ))}
      </AnimatePresence>
    </div>
  );
}
