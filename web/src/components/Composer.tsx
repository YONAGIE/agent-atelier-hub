import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowDown, ArrowUp, AtSign, FileText, Paperclip, X } from 'lucide-react';
import type { AttachmentRecord, GroupMember, HubMessage } from '@/types/hub';
import { APPLE_EASE, cn } from '@/lib/utils';
import { HubAvatar } from '@/components/ui/Avatar';

export interface ComposerHandle {
  focus: () => void;
  insertMention: (name: string) => void;
  clear: () => void;
}

interface ComposerProps {
  groupId: string;
  remoteHubId?: string | null;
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
  showScrollBottom: boolean;
  unreadBelowCount: number;
  onScrollToBottom: () => void;
}

export const Composer = React.memo(
  forwardRef<ComposerHandle, ComposerProps>(function Composer(
    {
      groupId,
      remoteHubId,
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
      showScrollBottom,
      unreadBelowCount,
      onScrollToBottom,
    },
    ref,
  ) {
    const [value, setValue] = useState('');
    const taRef = useRef<HTMLTextAreaElement>(null);
    const fileRef = useRef<HTMLInputElement>(null);
    const dockRef = useRef<HTMLDivElement>(null);
    const justSubmittedRef = useRef(false);
    const glareRafRef = useRef<number | null>(null);

    const [mentionOpen, setMentionOpen] = useState(false);
    const [mentionQuery, setMentionQuery] = useState('');
    const [mentionIndex, setMentionIndex] = useState(0);

    // Clear draft when switching groups
    useEffect(() => {
      setValue('');
      setMentionOpen(false);
    }, [groupId, remoteHubId]);

    useImperativeHandle(ref, () => ({
      focus: () => {
        requestAnimationFrame(() => taRef.current?.focus());
      },
      insertMention: (name: string) => {
        setValue((prev) => {
          const needsSpace = prev.length > 0 && !prev.endsWith(' ');
          return `${prev}${needsSpace ? ' ' : ''}@${name} `;
        });
        requestAnimationFrame(() => taRef.current?.focus());
      },
      clear: () => setValue(''),
    }));

    const mentionableMembers = members.filter(
      (m) => m.status !== 'left' && (!myMemberId || m.memberId !== myMemberId),
    );
    const mentionCandidates: Array<{ id: string; name: string; member?: GroupMember }> = [
      ...mentionableMembers
        .filter((m) => (mentionQuery ? m.name.toLowerCase().includes(mentionQuery.toLowerCase()) : true))
        .map((m) => ({ id: m.memberId, name: m.name, member: m })),
      ...(mentionableMembers.length >= 2 &&
      (!mentionQuery || '所有人'.includes(mentionQuery) || 'all'.includes(mentionQuery.toLowerCase()))
        ? [{ id: '__all__', name: '所有人' }]
        : []),
    ];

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
      const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
      if (match) {
        setMentionOpen(true);
        setMentionQuery(match[1] || '');
        setMentionIndex(0);
      } else {
        setMentionOpen(false);
      }
    };

    const insertMentionCandidate = (targetName: string) => {
      const ta = taRef.current;
      const pos = ta?.selectionStart ?? value.length;
      const before = value.slice(0, pos);
      const after = value.slice(pos);
      const replaced = before.replace(/(^|\s)@([^\s@]*)$/, `$1@${targetName} `);
      const next = replaced + after;
      setValue(next);
      setMentionOpen(false);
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

    const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      let nextVal = e.target.value;
      if (justSubmittedRef.current) {
        justSubmittedRef.current = false;
        if (nextVal === '\n' || nextVal === '\r\n') nextVal = '';
      }
      setValue(nextVal);
      detectMention(nextVal, e.target.selectionStart ?? nextVal.length);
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
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          const chosen = mentionCandidates[mentionIndex] || mentionCandidates[0];
          if (chosen) insertMentionCandidate(chosen.name);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setMentionOpen(false);
          return;
        }
      }

      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        submitDraft();
      }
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
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 px-3 sm:px-6 pb-3 sm:pb-4 pt-6 bg-gradient-to-t from-[var(--bg-canvas)] via-[var(--bg-canvas)]/70 to-transparent">
        <div className="relative mx-auto max-w-[820px]">
          {/* Floating Jump-to-Bottom Pill */}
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
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--glass-rim)] bg-[var(--bg-elevated)] apple-glass px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)] transition-colors cursor-pointer"
                >
                  <ArrowDown className="h-3.5 w-3.5 text-[var(--accent)]" />
                  {unreadBelowCount > 0 ? `${unreadBelowCount} 条新消息` : '回到底部'}
                </button>
              </motion.div>
            )}
          </AnimatePresence>

          {/* @Mention Autocomplete Popover */}
          <AnimatePresence>
            {mentionOpen && mentionCandidates.length > 0 && (
              <motion.div
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 6 }}
                transition={{ duration: 0.15, ease: APPLE_EASE }}
                style={{ boxShadow: 'var(--shadow-popover)' }}
                className="pointer-events-auto absolute bottom-full left-0 z-30 mb-2 w-[260px] max-h-[240px] overflow-y-auto rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] apple-glass p-1.5"
              >
                <div className="px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-tertiary)]">
                  点名成员（↑↓ 选择，Enter 确认）
                </div>
                {mentionCandidates.map((cand, idx) => (
                  <button
                    key={cand.id}
                    type="button"
                    onMouseDown={(e) => {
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
                        remoteHubId={remoteHubId}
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

              {/* Row 1: Generous Textarea */}
              <div className="px-4 pt-3 pb-1.5">
                <textarea
                  ref={taRef}
                  rows={1}
                  disabled={disabled}
                  value={value}
                  onChange={handleChange}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                  placeholder={
                    disabled
                      ? disabledReason || '当前群组已暂停'
                      : '发消息、@点名某位 AI、或直接粘贴截图（Enter 发送，Shift+Enter 换行）'
                  }
                  className="block w-full resize-none bg-transparent text-[14.2px] leading-[1.58] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] disabled:opacity-60"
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
                      const prefix = value && !value.endsWith(' ') ? `${value} @` : `${value}@`;
                      setValue(prefix);
                      setMentionOpen(true);
                      setMentionQuery('');
                      setMentionIndex(0);
                      requestAnimationFrame(() => taRef.current?.focus());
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
