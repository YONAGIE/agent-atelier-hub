import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  Copy,
  Forward,
  RefreshCw,
  Reply,
  TextCursorInput,
} from 'lucide-react';
import type { HubMessage } from '@/types/hub';
import { APPLE_EASE, copyToClipboard } from '@/lib/utils';
import { Modal } from '@/components/ui/Dialog';

export interface ContextMenuState {
  message: HubMessage;
  x: number;
  y: number;
  selectedText?: string;
}

interface MessageContextMenuProps {
  state: ContextMenuState | null;
  canManageGroup: boolean;
  onClose: () => void;
  onReply: (msg: HubMessage) => void;
  onCopyAll: (msg: HubMessage) => void;
  onCopySelection: (text: string) => void;
  onSelectText: (msg: HubMessage) => void;
  onCopyHandoff: (msg: HubMessage) => void;
  onRedispatch: (msg: HubMessage) => void;
}

export function MessageContextMenu({
  state,
  canManageGroup,
  onClose,
  onReply,
  onCopyAll,
  onCopySelection,
  onSelectText,
  onCopyHandoff,
  onRedispatch,
}: MessageContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  useLayoutEffect(() => {
    if (!state) return;
    const menuW = menuRef.current?.offsetWidth || 196;
    const menuH = menuRef.current?.offsetHeight || 220;
    const pad = 12;
    let left = state.x;
    let top = state.y;
    if (left + menuW + pad > window.innerWidth) {
      left = Math.max(pad, window.innerWidth - menuW - pad);
    }
    if (top + menuH + pad > window.innerHeight) {
      top = Math.max(pad, state.y - menuH - 8);
    }
    left = Math.max(pad, left);
    top = Math.max(pad, top);
    setPos({ left, top });
  }, [state]);

  useEffect(() => {
    if (!state) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onScroll = () => onClose();
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [state, onClose]);

  const actions = state
    ? [
        ...(state.selectedText
          ? [
              {
                id: 'copy-selection',
                label: '复制所选文字',
                icon: <Copy className="h-4 w-4 text-[var(--accent)]" />,
                run: () => onCopySelection(state.selectedText!),
              },
            ]
          : []),
        {
          id: 'reply',
          label: '引用回复',
          icon: <Reply className="h-4 w-4 text-[var(--accent)]" />,
          run: () => onReply(state.message),
        },
        {
          id: 'copy-all',
          label: '复制全文',
          icon: <Copy className="h-4 w-4 text-[var(--text-secondary)]" />,
          run: () => onCopyAll(state.message),
        },
        {
          id: 'select-text',
          label: '选取文字',
          icon: <TextCursorInput className="h-4 w-4 text-[var(--text-secondary)]" />,
          run: () => onSelectText(state.message),
        },
        {
          id: 'handoff',
          label: '复制接手口令',
          icon: <Forward className="h-4 w-4 text-[var(--text-secondary)]" />,
          run: () => onCopyHandoff(state.message),
        },
        ...(canManageGroup
          ? [
              {
                id: 'redispatch',
                label: '重新派发 / 改派',
                icon: <RefreshCw className="h-4 w-4 text-[var(--text-secondary)]" />,
                run: () => onRedispatch(state.message),
              },
            ]
          : []),
      ]
    : [];

  return (
    <AnimatePresence>
      {state && (
        <>
          <div
            className="fixed inset-0 z-[65]"
            onClick={onClose}
            onContextMenu={(e) => {
              e.preventDefault();
              onClose();
            }}
          />
          <motion.div
            ref={menuRef}
            role="menu"
            aria-label="消息快捷菜单"
            initial={{ opacity: 0, scale: 0.94, y: -4 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: -4 }}
            transition={{ duration: 0.15, ease: APPLE_EASE }}
            style={{ left: pos.left, top: pos.top, boxShadow: 'var(--shadow-popover)' }}
            className="fixed z-[70] min-w-[186px] max-w-[calc(100vw-24px)] rounded-[16px] border border-[var(--border-subtle)] bg-white/[0.98] dark:bg-[#1c1e27]/[0.98] apple-glass p-1.5 text-[var(--text-primary)] select-none"
          >
            {actions.map((act) => (
              <button
                key={act.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  onClose();
                  act.run();
                }}
                className="flex w-full items-center gap-2.5 rounded-[11px] px-3 py-2 text-left text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] active:bg-[var(--bg-active)] transition-colors cursor-pointer"
              >
                {act.icon}
                <span>{act.label}</span>
              </button>
            ))}
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}

/* =========================================================================
   Free Text Selection Sheet ("选取文字") — Always freely selectable on touch & desktop
   ========================================================================= */
interface TextSelectModalProps {
  message: HubMessage | null;
  onClose: () => void;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function TextSelectModal({ message, onClose, onToast }: TextSelectModalProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [selectedSnippet, setSelectedSnippet] = useState('');
  const [copiedFlag, setCopiedFlag] = useState(false);

  useEffect(() => {
    setSelectedSnippet('');
    setCopiedFlag(false);
  }, [message?.id]);

  useEffect(() => {
    if (!message) return;
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !boxRef.current) {
        setSelectedSnippet('');
        return;
      }
      const anchorIn = sel.anchorNode && boxRef.current.contains(sel.anchorNode);
      const focusIn = sel.focusNode && boxRef.current.contains(sel.focusNode);
      if (anchorIn || focusIn) {
        setSelectedSnippet(sel.toString());
      } else {
        setSelectedSnippet('');
      }
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, [message]);

  const handleCopy = async (text: string, label: string) => {
    if (!text) return;
    if (await copyToClipboard(text)) {
      setCopiedFlag(true);
      onToast(label, 'success');
      setTimeout(() => setCopiedFlag(false), 1400);
    }
  };

  const handleSelectAll = () => {
    const el = boxRef.current;
    if (!el) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    setSelectedSnippet(el.innerText || message?.content || '');
  };

  return (
    <Modal
      open={Boolean(message)}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="选取文字"
      description="长按或拖选任意片段后点击复制，也可直接全选复制。"
      maxWidthClass="max-w-[540px]"
    >
      <div className="p-5 space-y-4">
        <div
          ref={boxRef}
          data-testid="text-select-surface"
          className="text-select-surface max-h-[52dvh] overflow-y-auto rounded-[16px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/75 px-4 py-3.5 text-[15px] leading-[1.75] text-[var(--text-primary)] whitespace-pre-wrap break-words"
        >
          {message?.content || ''}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={handleSelectAll}
            className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            全选文字
          </button>

          <div className="flex items-center gap-2">
            {selectedSnippet.trim() ? (
              <button
                type="button"
                onClick={() => handleCopy(selectedSnippet, '已复制所选片段')}
                style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
                className="inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-[12.5px] font-medium cursor-pointer"
              >
                {copiedFlag ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                复制所选片段
              </button>
            ) : (
              <button
                type="button"
                onClick={() => handleCopy(message?.content || '', '已复制全文')}
                style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }}
                className="inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-[12.5px] font-medium cursor-pointer"
              >
                {copiedFlag ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                复制全文
              </button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
