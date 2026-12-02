import React from 'react';
import * as RadixDialog from '@radix-ui/react-dialog';
import { AnimatePresence, motion } from 'motion/react';
import { X } from 'lucide-react';
import { APPLE_EASE, cn } from '@/lib/utils';

interface ModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: React.ReactNode;
  maxWidthClass?: string;
  hideHeader?: boolean;
  contentClassName?: string;
}

export function Modal({
  open,
  onOpenChange,
  title,
  description,
  children,
  maxWidthClass = 'max-w-[560px]',
  hideHeader = false,
  contentClassName,
}: ModalProps) {
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <AnimatePresence>
        {open && (
          <RadixDialog.Portal forceMount>
            <RadixDialog.Overlay asChild>
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.18, ease: APPLE_EASE }}
                className="fixed inset-0 z-50 bg-black/28 dark:bg-black/58 backdrop-blur-[4px]"
              />
            </RadixDialog.Overlay>
            <div className="fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-6 pointer-events-none">
              <RadixDialog.Content asChild>
                <motion.div
                  initial={{ opacity: 0, scale: 0.97, y: 10 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.98, y: 6 }}
                  transition={{ duration: 0.22, ease: APPLE_EASE }}
                  style={{ boxShadow: 'var(--shadow-modal)' }}
                  className={cn(
                    'pointer-events-auto relative w-full max-h-[calc(var(--app-vh,100dvh)-20px)] sm:max-h-[90dvh] flex flex-col rounded-[20px] sm:rounded-[22px] border border-[var(--border-subtle)] bg-white/[0.98] dark:bg-[#1c1e27]/[0.98] apple-glass text-[var(--text-primary)] overflow-hidden focus:outline-none',
                    maxWidthClass,
                    contentClassName,
                  )}
                >
                  {hideHeader ? (
                    <>
                      <RadixDialog.Title className="sr-only">{title}</RadixDialog.Title>
                      {description && <RadixDialog.Description className="sr-only">{description}</RadixDialog.Description>}
                    </>
                  ) : (
                    <div className="flex shrink-0 items-start justify-between gap-4 px-5 pt-5 pb-3.5 border-b border-[var(--border-hairline)]">
                      <div className="min-w-0">
                        <RadixDialog.Title className="text-[16px] font-semibold tracking-[-0.02em] text-[var(--text-primary)] truncate">
                          {title}
                        </RadixDialog.Title>
                        {description && (
                          <RadixDialog.Description className="mt-1 text-[12.5px] text-[var(--text-secondary)]">
                            {description}
                          </RadixDialog.Description>
                        )}
                      </div>
                      <RadixDialog.Close asChild>
                        <button
                          type="button"
                          aria-label="关闭"
                          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors active:scale-95 cursor-pointer"
                        >
                          <X className="h-4 w-4" strokeWidth={1.75} />
                        </button>
                      </RadixDialog.Close>
                    </div>
                  )}
                  <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
                </motion.div>
              </RadixDialog.Content>
            </div>
          </RadixDialog.Portal>
        )}
      </AnimatePresence>
    </RadixDialog.Root>
  );
}
