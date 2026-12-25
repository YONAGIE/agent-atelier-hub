import React, { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowDown, ArrowUp, AtSign, FileText, Paperclip, X } from 'lucide-react';
import type { AttachmentRecord, GroupMember, HubMessage } from '@/types/hub';
import { APPLE_EASE, cn } from '@/lib/utils';
import { HubAvatar } from '@/components/ui/Avatar';
import { useHubStore } from '@/store/useHubStore';

const ScrollToBottomPill = React.memo(function ScrollToBottomPill({
  onScrollToBottom,
}: {
  onScrollToBottom: () => void;
}) {
  const showScrollBottom = useHubStore((s) => s.showScrollBottom);
  const unreadBelowCount = useHubStore((s) => s.unreadBelowCount);

  return (
    <AnimatePresence>
      {showScrollBottom && (
        <motion.div
          initial={{ opacity: 0, y: 8, scale: 0.94 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 6, scale: 0.94 }}
          transition={{ duration: 0.18, ease: APPLE_EASE }}
          className="pointer-events-auto absolute -top-12 right-1 z-30"
        >
          <button
            id="scrollBottomBtn"
            type="button"
            onClick={onScrollToBottom}
            style={{ boxShadow: 'var(--shadow-popover)' }}
            className="inline-flex items-center gap-1.5 rounded-full border border-[var(--glass-rim)] bg-white/95 dark:bg-[#1c1e27]/95 apple-glass px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)] transition-colors cursor-pointer"
          >
            <ArrowDown className="h-3.5 w-3.5 text-[var(--accent)]" />
            {unreadBelowCount > 0 ? `${unreadBelowCount} 条新消息` : '回到底部'}
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  );
});

export interface ComposerHandle {
  focus: () => void;
  insertMention: (name: string) => void;
  clear: () => void;
}

interface ComposerProps {
  groupId: string;
  myMemberId?: string | null;
  onSend: (text: string) => void;
  sending?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  replyTo: HubMessage | null;
  onCancelReply: () => void;
  pendingAttachments: AttachmentRecord[];
  onUploadFiles: (files: FileList | File[]) => void;
  onRemoveAttachment: (attId: string) => void;
  uploading?: boolean;
  members: GroupMember[];
  onScrollToBottom: () => void;
}

interface MentionSpan {
  start: number;
  end: number;
  name: string;
}

/**
 * Matches `@query` (or Chinese full-width `＠query`) at the end of `beforeCursor`,
 * allowing Chinese/punctuation directly before `@`, while ignoring email addresses like `abc@example.com`.
 */
function matchActiveMentionQuery(beforeCursor: string): { atIndex: number; query: string } | null {
  const m = /(?:^|[^A-Za-z0-9._%+-])([@＠])([^\s@＠]*)$/.exec(beforeCursor);
  if (!m) return null;
  const atIndex = m.index + m[0].length - m[2].length - 1;
  return { atIndex, query: m[2] || '' };
}

/**
 * Finds all complete `@MemberName` (optionally with trailing single space) spans in `text`,
 * matching longest names first so prefixes never shadow longer member names.
 */
function findMentionSpans(text: string, sortedNames: string[]): MentionSpan[] {
  if (!text || sortedNames.length === 0) return [];
  const spans: MentionSpan[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if ((ch === '@' || ch === '＠') && (i === 0 || !/[A-Za-z0-9._%+-]/.test(text[i - 1]))) {
      let matched: MentionSpan | null = null;
      for (const name of sortedNames) {
        if (!name) continue;
        if (text.startsWith(name, i + 1)) {
          const afterNameIdx = i + 1 + name.length;
          const nextCh = text[afterNameIdx];
          // Boundary check: end of string, whitespace, or punctuation (not part of a longer ASCII word)
          if (
            afterNameIdx === text.length ||
            /[\s,，.。!！?？:：;；、()（）[\]【】@＠]/.test(nextCh)
          ) {
            const end = nextCh === ' ' ? afterNameIdx + 1 : afterNameIdx;
            matched = { start: i, end, name };
            break;
          }
        }
      }
      if (matched) {
        spans.push(matched);
        i = matched.end;
        continue;
      }
    }
    i += 1;
  }
  return spans;
}

export const Composer = React.memo(
  forwardRef<ComposerHandle, ComposerProps>(function Composer(
    {
      groupId,
      myMemberId,
      onSend,
      sending = false,
      disabled = false,
      disabledReason,
      replyTo,
      onCancelReply,
      pendingAttachments,
      onUploadFiles,
      onRemoveAttachment,
      uploading = false,
      members,
      onScrollToBottom,
    },
    ref,
  ) {
    const [value, setValue] = useState('');
    const valueRef = useRef('');
    valueRef.current = value;

    const taRef = useRef<HTMLTextAreaElement>(null);
    const fileRef = useRef<HTMLInputElement>(null);
    const dockRef = useRef<HTMLDivElement>(null);
    const justSubmittedRef = useRef(false);
    const justPickedMentionRef = useRef<{ value: string; caret: number } | null>(null);
    const glareRafRef = useRef<number | null>(null);

    const [mentionOpen, setMentionOpen] = useState(false);
    const [mentionQuery, setMentionQuery] = useState('');
    const [mentionIndex, setMentionIndex] = useState(0);

    const draftStorageKey = `hub_draft:${groupId}`;
    const legacyDraftStorageKey = `hub_draft:local:${groupId}`;
    const loadedDraftKeyRef = useRef<string>('');

    // Restore per-group draft when opening or switching groups (with one-time fallback for legacy key)
    useEffect(() => {
      let restored = '';
      try {
        const direct = localStorage.getItem(draftStorageKey);
        if (direct !== null) {
          restored = direct;
        } else {
          const legacy = localStorage.getItem(legacyDraftStorageKey) || '';
          restored = legacy;
          if (legacy) {
            localStorage.setItem(draftStorageKey, legacy);
            localStorage.removeItem(legacyDraftStorageKey);
          }
        }
      } catch {
        restored = '';
      }
      loadedDraftKeyRef.current = draftStorageKey;
      setValue(restored);
      setMentionOpen(false);
    }, [draftStorageKey, legacyDraftStorageKey]);

    // Persist per-group draft cleanly whenever text changes
    useEffect(() => {
      if (loadedDraftKeyRef.current !== draftStorageKey) return;
      try {
        if (value) localStorage.setItem(draftStorageKey, value);
        else localStorage.removeItem(draftStorageKey);
      } catch {
        // Ignore storage quota errors
      }
    }, [value, draftStorageKey]);

    useImperativeHandle(ref, () => ({
      focus: () => {
        requestAnimationFrame(() => taRef.current?.focus());
      },
      insertMention: (name: string) => {
        setValue((prev) => {
          const needsSpace = prev.length > 0 && !/\s$/.test(prev);
          return `${prev}${needsSpace ? ' ' : ''}@${name} `;
        });
        setMentionOpen(false);
        requestAnimationFrame(() => {
          const ta = taRef.current;
          if (ta) {
            ta.focus();
            const len = ta.value.length;
            ta.setSelectionRange(len, len);
          }
        });
      },
      clear: () => {
        setValue('');
        try {
          localStorage.removeItem(draftStorageKey);
        } catch {}
      },
    }));

    const mentionableMembers = useMemo(
      () => members.filter((m) => m.status !== 'left' && (!myMemberId || m.memberId !== myMemberId)),
      [members, myMemberId],
    );

    // Sorted longest-first for exact atomic @mention token matching
    const sortedMentionNames = useMemo(() => {
      const set = new Set<string>(['所有人']);
      for (const m of members) {
        if (m.name && m.status !== 'left') set.add(m.name);
      }
      return Array.from(set).sort((a, b) => b.length - a.length);
    }, [members]);

    const mentionCandidates = useMemo<Array<{ id: string; name: string; member?: GroupMember }>>(() => {
      const q = mentionQuery.toLowerCase();
      return [
        ...mentionableMembers
          .filter((m) => (q ? m.name.toLowerCase().includes(q) : true))
          .map((m) => ({ id: m.memberId, name: m.name, member: m })),
        ...(mentionableMembers.length >= 2 && (!q || '所有人'.includes(mentionQuery) || 'all'.includes(q))
          ? [{ id: '__all__', name: '所有人' }]
          : []),
      ];
    }, [mentionableMembers, mentionQuery]);

    // Auto-grow textarea height smoothly up to 160px
    useEffect(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(160, Math.max(40, ta.scrollHeight))}px`;
    }, [value]);

    useEffect(() => {
      return () => {
        if (glareRafRef.current !== null) cancelAnimationFrame(glareRafRef.current);
      };
    }, []);

    const detectMention = (text: string, cursorPos: number) => {
      const before = text.slice(0, cursorPos);
      const found = matchActiveMentionQuery(before);
      if (found) {
        setMentionOpen(true);
        setMentionQuery(found.query);
        setMentionIndex(0);
      } else {
        setMentionOpen(false);
      }
    };

    const insertMentionCandidate = (targetName: string, fromEnterKey = false) => {
      const ta = taRef.current;
      const curText = valueRef.current;
      const pos = ta?.selectionStart ?? curText.length;
      const before = curText.slice(0, pos);
      const after = curText.slice(pos);
      const found = matchActiveMentionQuery(before);
      const replaced = found
        ? `${before.slice(0, found.atIndex)}@${targetName} `
        : `${before}${before && !/\s$/.test(before) ? ' ' : ''}@${targetName} `;
      const next = replaced + after;
      if (fromEnterKey) {
        justPickedMentionRef.current = { value: next, caret: replaced.length };
        window.setTimeout(() => {
          justPickedMentionRef.current = null;
        }, 120);
      }
      setValue(next);
      setMentionOpen(false);
      setMentionQuery('');
      requestAnimationFrame(() => {
        if (ta) {
          ta.focus();
          ta.setSelectionRange(replaced.length, replaced.length);
        }
      });
    };

    const submitDraft = () => {
      const trimmed = value.trim();
      if (disabled || uploading || (!trimmed && pendingAttachments.length === 0)) return;
      justSubmittedRef.current = true;
      setValue('');
      setMentionOpen(false);
      onSend(trimmed);
    };

    const applyAtomicDeletion = (nextVal: string, nextCaret: number) => {
      setValue(nextVal);
      setMentionOpen(false);
      requestAnimationFrame(() => {
        const ta = taRef.current;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(nextCaret, nextCaret);
        }
      });
    };

    const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const prevVal = valueRef.current;
      let nextVal = e.target.value;
      const caret = e.target.selectionStart ?? nextVal.length;

      if (justSubmittedRef.current) {
        justSubmittedRef.current = false;
        if (nextVal === '\n' || nextVal === '\r\n') nextVal = '';
      }

      // Guard against browser/IME inserting a stray trailing newline right after Enter picks a mention
      if (justPickedMentionRef.current) {
        const picked = justPickedMentionRef.current;
        justPickedMentionRef.current = null;
        const withLf = picked.value.slice(0, picked.caret) + '\n' + picked.value.slice(picked.caret);
        const withCrLf = picked.value.slice(0, picked.caret) + '\r\n' + picked.value.slice(picked.caret);
        if (nextVal === withLf || nextVal === withCrLf || nextVal === picked.value + '\n') {
          applyAtomicDeletion(picked.value, picked.caret);
          return;
        }
      }

      // Mobile / IME soft-keyboard atomic backspace fallback:
      // If user deleted exactly 1 char while NOT filtering a live mention popup,
      // check if that char belonged to a complete `@MemberName ` token and remove the whole token!
      if (!mentionOpen && nextVal.length === prevVal.length - 1) {
        const deletedPos = caret;
        if (prevVal.slice(0, deletedPos) === nextVal.slice(0, deletedPos) && prevVal.slice(deletedPos + 1) === nextVal.slice(deletedPos)) {
          const spans = findMentionSpans(prevVal, sortedMentionNames);
          const hit = spans.find((sp) => deletedPos >= sp.start && deletedPos < sp.end);
          if (hit) {
            const cleaned = prevVal.slice(0, hit.start) + prevVal.slice(hit.end);
            applyAtomicDeletion(cleaned, hit.start);
            return;
          }
        }
      }

      setValue(nextVal);
      detectMention(nextVal, caret);
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (mentionOpen && mentionCandidates.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setMentionIndex((i) => (i + 1) % mentionCandidates.length);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setMentionIndex((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
          return;
        }
        if ((e.key === 'Enter' || e.key === 'Tab') && !e.nativeEvent.isComposing) {
          e.preventDefault();
          const chosen = mentionCandidates[mentionIndex] || mentionCandidates[0];
          if (chosen) insertMentionCandidate(chosen.name, true);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setMentionOpen(false);
          return;
        }
      }

      // Atomic whole-mention deletion on Backspace / Delete (Desktop + iOS Safari)
      const ta = taRef.current;
      if (!e.nativeEvent.isComposing && ta && ta.selectionStart === ta.selectionEnd) {
        const pos = ta.selectionStart;
        if (e.key === 'Backspace' && pos > 0 && !mentionOpen) {
          const spans = findMentionSpans(value, sortedMentionNames);
          const hit = spans.find((sp) => pos > sp.start && pos <= sp.end);
          if (hit) {
            e.preventDefault();
            applyAtomicDeletion(value.slice(0, hit.start) + value.slice(hit.end), hit.start);
            return;
          }
        } else if (e.key === 'Delete' && pos < value.length && !mentionOpen) {
          const spans = findMentionSpans(value, sortedMentionNames);
          const hit = spans.find((sp) => pos >= sp.start && pos < sp.end);
          if (hit) {
            e.preventDefault();
            applyAtomicDeletion(value.slice(0, hit.start) + value.slice(hit.end), hit.start);
            return;
          }
        }
      }

      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        submitDraft();
      }
    };

    const handleCompositionEnd = (e: React.CompositionEvent<HTMLTextAreaElement>) => {
      const ta = e.currentTarget;
      detectMention(ta.value, ta.selectionStart ?? ta.value.length);
    };

    const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const files: File[] = [];
      for (const item of Array.from(e.clipboardData.items || [])) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        onUploadFiles(files);
      }
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      if (glareRafRef.current !== null) return;
      const clientX = e.clientX;
      const clientY = e.clientY;
      glareRafRef.current = requestAnimationFrame(() => {
        glareRafRef.current = null;
        const el = dockRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        el.style.setProperty('--glare-x', `${clientX - rect.left}px`);
        el.style.setProperty('--glare-y', `${clientY - rect.top}px`);
      });
    };

    const canSend = !disabled && !uploading && (Boolean(value.trim()) || pendingAttachments.length > 0);

    return (
      <div className="mobile-safe-bottom pointer-events-none relative shrink-0 md:absolute md:inset-x-0 md:bottom-0 z-20 px-2.5 sm:px-6 pb-2.5 sm:pb-4 pt-1.5 md:pt-6 bg-[var(--bg-canvas-solid)] md:bg-transparent md:bg-gradient-to-t md:from-[var(--bg-canvas)] md:via-[var(--bg-canvas)]/70 md:to-transparent">
        <div className="relative mx-auto max-w-[820px]">
          {/* Floating Jump-to-Bottom Pill (isolated Zustand subscriber -> zero Composer re-renders on scroll) */}
          <ScrollToBottomPill onScrollToBottom={onScrollToBottom} />

          {/* @Mention Autocomplete Popover */}
          <AnimatePresence>
            {mentionOpen && mentionCandidates.length > 0 && (
              <motion.div
                data-testid="mention-popover"
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 6 }}
                transition={{ duration: 0.15, ease: APPLE_EASE }}
                style={{ boxShadow: 'var(--shadow-popover)' }}
                className="pointer-events-auto absolute bottom-full left-0 z-30 mb-2 w-[260px] max-w-[calc(100vw-24px)] max-h-[220px] sm:max-h-[240px] overflow-y-auto rounded-[16px] border border-[var(--border-subtle)] bg-white/[0.98] dark:bg-[#1c1e27]/[0.98] apple-glass p-1.5"
              >
                <div className="px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-tertiary)]">
                  点名成员（点击或 Enter 选择）
                </div>
                {mentionCandidates.map((cand, idx) => (
                  <button
                    key={cand.id}
                    type="button"
                    onPointerDown={(e) => {
                      e.preventDefault();
                      insertMentionCandidate(cand.name);
                    }}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-left transition-colors cursor-pointer',
                      idx === mentionIndex ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'hover:bg-[var(--bg-hover)]',
                    )}
                  >
                    {cand.member ? (
                      <HubAvatar
                        avatar={cand.member.avatar}
                        name={cand.member.name}
                        groupId={groupId}
                        status={cand.member.status}
                        size="xs"
                      />
                    ) : (
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[11px] font-semibold text-[var(--accent)]">
                        @
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">{cand.name}</div>
                    </div>
                  </button>
                ))}
              </motion.div>
            )}
          </AnimatePresence>

          {/* Floating Apple Liquid Glass 2-Row Composer Dock */}
          <div
            ref={dockRef}
            onPointerMove={handlePointerMove}
            style={{ boxShadow: 'var(--shadow-dock)' }}
            className={cn(
              'pointer-events-auto relative overflow-hidden rounded-[22px] border border-[var(--glass-rim)] bg-[var(--bg-elevated)] apple-glass transition-colors',
              'focus-within:border-[var(--accent)]/50',
            )}
          >
            <div className="liquid-glare pointer-events-none absolute inset-0 opacity-75" />

            <div className="relative z-10">
              {/* Quote Reply Banner */}
              {replyTo && (
                <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 px-4 py-2 text-[12px]">
                  <div className="min-w-0 truncate text-[var(--text-secondary)]">
                    <span className="font-semibold text-[var(--accent)]">
                      回复 {replyTo.senderName || `#${replyTo.id}`}:{' '}
                    </span>
                    {replyTo.content}
                  </div>
                  <button
                    type="button"
                    onClick={onCancelReply}
                    aria-label="取消引用"
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {/* Pending Attachments Strip */}
              {pendingAttachments.length > 0 && (
                <div className="flex flex-wrap gap-2 border-b border-[var(--border-hairline)] px-4 py-2">
                  {pendingAttachments.map((att) => (
                    <div
                      key={att.id}
                      className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] pl-2.5 pr-1.5 py-1 text-[12px]"
                    >
                      <FileText className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span className="max-w-[160px] truncate">{att.name}</span>
                      <button
                        type="button"
                        onClick={() => onRemoveAttachment(att.id)}
                        className="flex h-4 w-4 items-center justify-center rounded-full hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Row 1: Generous Textarea (16px on mobile prevents iOS Safari auto-zoom!) */}
              <div className="px-3.5 sm:px-4 pt-2.5 sm:pt-3 pb-1 sm:pb-1.5">
                <textarea
                  ref={taRef}
                  rows={1}
                  disabled={disabled}
                  value={value}
                  onChange={handleChange}
                  onKeyDown={handleKeyDown}
                  onCompositionEnd={handleCompositionEnd}
                  onPaste={handlePaste}
                  placeholder={
                    disabled
                      ? disabledReason || '当前群组已暂停'
                      : '发消息、@点名 AI 或粘贴截图…'
                  }
                  className="block w-full resize-none bg-transparent text-[16px] md:text-[14.2px] leading-[1.52] md:leading-[1.58] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] disabled:opacity-60"
                />
              </div>

              {/* Row 2: Calm Apple Action Strip */}
              <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-1">
                <div className="flex items-center gap-1">
                  <input
                    ref={fileRef}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files && e.target.files.length > 0) {
                        onUploadFiles(e.target.files);
                        e.target.value = '';
                      }
                    }}
                  />
                  <button
                    type="button"
                    disabled={disabled || uploading}
                    onClick={() => fileRef.current?.click()}
                    title="上传附件或图片"
                    className="inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer disabled:opacity-45"
                  >
                    <Paperclip className="h-4 w-4" />
                    <span className="hidden sm:inline">{uploading ? '上传中…' : '附件'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                      const prefix = value && !/\s$/.test(value) ? `${value} @` : `${value}@`;
                      setValue(prefix);
                      setMentionOpen(true);
                      setMentionQuery('');
                      setMentionIndex(0);
                      requestAnimationFrame(() => {
                        const ta = taRef.current;
                        if (ta) {
                          ta.focus();
                          ta.setSelectionRange(prefix.length, prefix.length);
                        }
                      });
                    }}
                    title="点名成员"
                    className="inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer disabled:opacity-45"
                  >
                    <AtSign className="h-4 w-4" />
                    <span className="hidden sm:inline">点名</span>
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  <span className="hidden md:inline text-[11px] text-[var(--text-tertiary)]">Enter 发送</span>
                  <button
                    type="button"
                    disabled={!canSend || sending}
                    onClick={submitDraft}
                    aria-label="发送消息"
                    style={
                      canSend
                        ? { background: 'var(--cta-bg)', color: 'var(--cta-text)', boxShadow: 'var(--cta-shadow)' }
                        : undefined
                    }
                    className={cn(
                      'flex h-8 w-8 items-center justify-center rounded-full transition-all cursor-pointer',
                      canSend
                        ? 'hover:scale-[1.04] active:scale-95'
                        : 'bg-[var(--bg-subtle)] text-[var(--text-tertiary)] cursor-not-allowed',
                    )}
                  >
                    <ArrowUp className="h-4 w-4" strokeWidth={2.2} />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }),
);
