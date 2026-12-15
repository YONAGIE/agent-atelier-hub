import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import { preprocessLatexDelimiters, renderPlainTextWithMathAndLinks } from '@/lib/math';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileText,
  RotateCcw,
  ShieldAlert,
  Trash2,
  XCircle,
} from 'lucide-react';
import type { GroupMember, HubMessage, ReadReceiptEntry } from '@/types/hub';
import { attachmentUrl } from '@/api/client';
import { cn, copyToClipboard, formatBytes, formatTime } from '@/lib/utils';
import { mentionTagLabel, type MentionHitKind } from '@/lib/mentions';
import { HubAvatar } from '@/components/ui/Avatar';

const COLLAPSE_HEIGHT = 276;

export interface ResolveBlockerPayload {
  action: 'resolve' | 'hold' | 'extend';
  decisionText: string;
  extendTotalRounds?: boolean;
  resetTopicRound?: boolean;
}

interface ChatMessageProps {
  message: HubMessage;
  groupId: string;
  remoteHubId?: string | null;
  isMe: boolean;
  mentionKind?: MentionHitKind | null;
  canManageGroup: boolean;
  senderMember?: GroupMember | null;
  members: GroupMember[];
  readReceipts?: Record<string, ReadReceiptEntry>;
  expanded: boolean;
  onToggleExpand: (msgId: number) => void;
  onJumpToMessage: (msgId: number) => void;
  onOpenContextMenu: (msg: HubMessage, x: number, y: number, selectedText?: string) => void;
  onResolveBlocker: (msg: HubMessage, payload: ResolveBlockerPayload) => Promise<void>;
  onRetryPending?: (tempId: string) => void;
  onDismissPending?: (tempId: string) => void;
  onOpenLightbox: (src: string) => void;
  onAvatarClick: (member: GroupMember, anchorEl: HTMLElement) => void;
  onAvatarLongPress?: (member: GroupMember) => void;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

function CodeBlock({
  className,
  children,
  onCopied,
}: {
  className?: string;
  children?: React.ReactNode;
  onCopied: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const langMatch = /language-([\w-]+)/.exec(className || '');
  const lang = langMatch?.[1] || '';

  const handleCopy = async () => {
    const raw = preRef.current?.innerText || '';
    if (await copyToClipboard(raw)) {
      setCopied(true);
      onCopied();
      setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div className="group/code relative my-2">
      <div className="flex items-center justify-between rounded-t-[13px] border border-b-0 border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1 text-[11px] text-[var(--text-tertiary)]">
        <span className="font-mono uppercase">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre ref={preRef} className="!mt-0 !rounded-t-none">
        <code className={className}>{children}</code>
      </pre>
    </div>
  );
}

const TYPE_META: Record<string, { label: string; tone: string; icon?: React.ReactNode }> = {
  command: { label: '指令', tone: 'bg-sky-500/12 text-sky-600 dark:text-sky-300' },
  deliverable: { label: '成果交付', tone: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-300' },
  review_pass: {
    label: '验收通过',
    tone: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300',
    icon: <CheckCircle2 className="h-3 w-3" />,
  },
  review_reject: {
    label: '退回修改',
    tone: 'bg-amber-500/14 text-amber-700 dark:text-amber-300',
    icon: <XCircle className="h-3 w-3" />,
  },
  blocker: {
    label: '卡点待拍板',
    tone: 'bg-rose-500/14 text-rose-600 dark:text-rose-300',
    icon: <ShieldAlert className="h-3 w-3" />,
  },
  decision: { label: '群主拍板', tone: 'bg-indigo-500/14 text-indigo-600 dark:text-indigo-300' },
};

const REMARK_BASE = [remarkGfm];
const REMARK_WITH_MATH = [remarkGfm, remarkMath];
const REHYPE_NONE: never[] = [];
const REHYPE_MATH_ONLY = [[rehypeKatex, { throwOnError: false, strict: 'ignore' }]] as const;
const REHYPE_CODE_ONLY = [rehypeHighlight] as const;
const REHYPE_BOTH = [[rehypeKatex, { throwOnError: false, strict: 'ignore' }], rehypeHighlight] as const;
const MATH_HINT_RE = /\$|\\[\[(]|\\begin\{/;

const MarkdownContent = React.memo(function MarkdownContent({
  content,
  contentFormat,
  onToast,
}: {
  content: string;
  contentFormat?: 'markdown' | 'text';
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const hasMath = useMemo(() => contentFormat !== 'text' && MATH_HINT_RE.test(content), [content, contentFormat]);
  const hasCode = useMemo(() => content.includes('```'), [content]);

  const preparedMarkdown = useMemo(
    () => (contentFormat === 'text' || !hasMath ? content : preprocessLatexDelimiters(content)),
    [content, contentFormat, hasMath],
  );

  const remarkPlugins = hasMath ? REMARK_WITH_MATH : REMARK_BASE;
  const rehypePlugins = hasMath
    ? (hasCode ? REHYPE_BOTH : REHYPE_MATH_ONLY)
    : (hasCode ? REHYPE_CODE_ONLY : REHYPE_NONE);

  const components = useMemo(
    () => ({
      a: ({
        href,
        children,
        ...rest
      }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { children?: React.ReactNode }) => {
        const cleanHref = typeof href === 'string' ? href.trim() : '';
        const isSafe = /^(https?:|mailto:)/i.test(cleanHref);
        if (!isSafe) {
          return <span className="underline decoration-dotted">{children}</span>;
        }
        const isHttp = /^https?:/i.test(cleanHref);
        return (
          <a
            {...rest}
            href={cleanHref}
            target={isHttp ? '_blank' : undefined}
            rel={isHttp ? 'noopener noreferrer' : undefined}
          >
            {children}
          </a>
        );
      },
      pre: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
      code: ({
        className,
        children,
        ...rest
      }: React.HTMLAttributes<HTMLElement> & { children?: React.ReactNode }) => {
        const isMath = Boolean(className && /\blanguage-math\b|\bmath-/.test(className));
        const isBlock = !isMath && (Boolean(className) || String(children).includes('\n'));
        if (isBlock) {
          return (
            <CodeBlock className={className} onCopied={() => onToast('代码已复制', 'success')}>
              {children}
            </CodeBlock>
          );
        }
        return (
          <code className={className} {...rest}>
            {children}
          </code>
        );
      },
    }),
    [onToast],
  );

  if (contentFormat === 'text') {
    return <div className="whitespace-pre-wrap">{renderPlainTextWithMathAndLinks(content)}</div>;
  }

  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rehypePlugins={rehypePlugins as any}
      components={components}
    >
      {preparedMarkdown}
    </ReactMarkdown>
  );
});

export const ChatMessage = React.memo(function ChatMessage({
  message,
  groupId,
  remoteHubId,
  isMe,
  mentionKind = null,
  canManageGroup,
  senderMember,
  members,
  readReceipts,
  expanded,
  onToggleExpand,
  onJumpToMessage,
  onOpenContextMenu,
  onResolveBlocker,
  onRetryPending,
  onDismissPending,
  onOpenLightbox,
  onAvatarClick,
  onAvatarLongPress,
  onToast,
}: ChatMessageProps) {
  const avatarLongPressTimerRef = useRef<number | null>(null);
  const avatarLongPressFiredRef = useRef(false);
  const avatarPressOriginRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    return () => {
      if (avatarLongPressTimerRef.current !== null) {
        window.clearTimeout(avatarLongPressTimerRef.current);
      }
    };
  }, []);

  const clearAvatarLongPress = () => {
    if (avatarLongPressTimerRef.current !== null) {
      window.clearTimeout(avatarLongPressTimerRef.current);
      avatarLongPressTimerRef.current = null;
    }
    avatarPressOriginRef.current = null;
  };
  const bubbleRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const receiptWrapRef = useRef<HTMLDivElement>(null);
  const receiptPopoverRef = useRef<HTMLDivElement>(null);
  const [needsCollapse, setNeedsCollapse] = useState(false);
  const [showReceipts, setShowReceipts] = useState(false);
  const [receiptPos, setReceiptPos] = useState<{ left: number; top?: number; bottom?: number; width: number } | null>(null);
  const [customDecision, setCustomDecision] = useState('');
  const [resolving, setResolving] = useState(false);
  const [touchPressing, setTouchPressing] = useState(false);

  const longPressRef = useRef<{
    timer: number | null;
    startX: number;
    startY: number;
    triggered: boolean;
  }>({ timer: null, startX: 0, startY: 0, triggered: false });

  const clearLongPress = () => {
    if (longPressRef.current.timer !== null) {
      window.clearTimeout(longPressRef.current.timer);
      longPressRef.current.timer = null;
    }
    setTouchPressing(false);
  };

  useEffect(() => {
    const el = bubbleRef.current;
    if (!el) return;
    const onSelectStart = (e: Event) => {
      if (longPressRef.current.timer !== null || longPressRef.current.triggered) {
        e.preventDefault();
      }
    };
    el.addEventListener('selectstart', onSelectStart);
    return () => el.removeEventListener('selectstart', onSelectStart);
  }, []);

  useEffect(() => clearLongPress, []);

  // Dismiss read-receipt popover when clicking anywhere outside, scrolling, or pressing Escape
  useEffect(() => {
    if (!showReceipts) return;
    const updatePos = () => {
      const anchor = receiptWrapRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(228, window.innerWidth - 24);
      const rawLeft = isMe ? rect.right - width : rect.left;
      const left = Math.max(12, Math.min(rawLeft, window.innerWidth - width - 12));
      if (rect.top > 190) {
        setReceiptPos({ left, bottom: Math.max(12, window.innerHeight - rect.top + 8), width });
      } else {
        setReceiptPos({ left, top: Math.min(window.innerHeight - 120, rect.bottom + 8), width });
      }
    };
    updatePos();
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        receiptWrapRef.current &&
        !receiptWrapRef.current.contains(target) &&
        (!receiptPopoverRef.current || !receiptPopoverRef.current.contains(target))
      ) {
        setShowReceipts(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowReceipts(false);
    };
    const onScroll = () => setShowReceipts(false);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', updatePos);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', updatePos);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [showReceipts, isMe]);

  // Skip expensive DOM scrollHeight reflow on short messages; measure long candidates asynchronously after paint
  useEffect(() => {
    const text = message.content || '';
    const lineBreaks = (text.match(/\n/g) || []).length;
    const obviouslyShort =
      text.length < 220 &&
      lineBreaks < 6 &&
      !text.includes('```') &&
      !text.includes('|---') &&
      !text.includes('$$');
    if (obviouslyShort) {
      setNeedsCollapse((prev) => (prev ? false : prev));
      return;
    }
    const rafId = requestAnimationFrame(() => {
      const el = bodyRef.current;
      if (!el) return;
      const tall = el.scrollHeight > COLLAPSE_HEIGHT + 32;
      setNeedsCollapse((prev) => (prev === tall ? prev : tall));
    });
    return () => cancelAnimationFrame(rafId);
  }, [message.content]);

  // System event pill
  if (message.type === 'system') {
    return (
      <div data-msg-id={message.id} className="my-2 flex justify-center px-3 sm:px-4">
        <div className="inline-flex max-w-[92%] sm:max-w-[85%] items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 sm:px-3.5 py-1 text-[11px] sm:text-[11.5px] text-[var(--text-secondary)]">
          <span className="truncate">{message.content}</span>
          <span className="shrink-0 text-[10px] sm:text-[10.5px] text-[var(--text-tertiary)] tabular-nums">
            {formatTime(message.createdAt)}
          </span>
        </div>
      </div>
    );
  }

  const displayName = senderMember?.name || message.senderName || message.memberId;
  const avatarVal = senderMember?.avatar || message.senderAvatar || null;
  const typeMeta =
    message.type === 'blocker'
      ? message.blockerStatus === 'resolved'
        ? {
            label: '已拍板',
            tone: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300',
            icon: <CheckCircle2 className="h-3 w-3" />,
          }
        : message.heldAt
          ? {
              label: '卡点已暂缓',
              tone: 'bg-amber-500/14 text-amber-700 dark:text-amber-300',
              icon: <ShieldAlert className="h-3 w-3" />,
            }
          : TYPE_META.blocker
      : TYPE_META[message.type];

  // Read receipt computation (only for persisted messages)
  const activeMembers = members.filter((m) => m.status !== 'left' && m.memberId !== message.memberId);
  const readList: GroupMember[] = [];
  const unreadList: GroupMember[] = [];
  if (!message._pending && !message._failed && message.id > 0 && readReceipts) {
    for (const m of activeMembers) {
      const rr = readReceipts[m.memberId];
      if (rr && Number(rr.lastReadId || 0) >= message.id) readList.push(m);
      else unreadList.push(m);
    }
  }

  const isClipped = needsCollapse && !expanded;
  const canOpenMenu = !message._pending && !message._failed;

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!canOpenMenu) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('input, textarea')) return;
    e.preventDefault();
    let selectedText = '';
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && bubbleRef.current && sel.anchorNode && bubbleRef.current.contains(sel.anchorNode)) {
      selectedText = sel.toString().trim();
    }
    onOpenContextMenu(message, e.clientX, e.clientY, selectedText || undefined);
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!canOpenMenu || e.touches.length !== 1) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, textarea')) return;
    const t = e.touches[0];
    clearLongPress();
    setTouchPressing(true);
    longPressRef.current.startX = t.clientX;
    longPressRef.current.startY = t.clientY;
    longPressRef.current.triggered = false;
    longPressRef.current.timer = window.setTimeout(() => {
      longPressRef.current.timer = null;
      longPressRef.current.triggered = true;
      setTouchPressing(false);
      // Clear any accidental native selection before opening menu
      try {
        window.getSelection()?.removeAllRanges();
      } catch {}
      try {
        navigator.vibrate?.(12);
      } catch {}
      onOpenContextMenu(message, t.clientX, t.clientY);
    }, 420);
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (longPressRef.current.timer === null || e.touches.length !== 1) return;
    const t = e.touches[0];
    if (
      Math.abs(t.clientX - longPressRef.current.startX) > 10 ||
      Math.abs(t.clientY - longPressRef.current.startY) > 10
    ) {
      clearLongPress();
    }
  };

  const handleTouchEndOrCancel = () => {
    clearLongPress();
  };

  const handleClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (longPressRef.current.triggered) {
      longPressRef.current.triggered = false;
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const isCheckpointBlocker =
    message.blockerKind === 'progress_checkpoint' ||
    (message.type === 'blocker' && /总轮次已达|进度审查|续批/.test(message.content || ''));

  const handleResolve = async (decisionText: string, forceHold = false) => {
    const cleanText = decisionText.trim();
    if (!cleanText) return;
    setResolving(true);
    try {
      const payload: ResolveBlockerPayload = isCheckpointBlocker
        ? forceHold || /暂停|暂缓/.test(cleanText)
          ? { action: 'hold', decisionText: cleanText }
          : { action: 'extend', extendTotalRounds: true, resetTopicRound: true, decisionText: cleanText }
        : { action: 'resolve', resetTopicRound: true, decisionText: cleanText };
      await onResolveBlocker(message, payload);
      setCustomDecision('');
    } finally {
      setResolving(false);
    }
  };

  const attachments = message.attachments || [];
  const imageAttachments = attachments.filter((att) => (att.mimeType || '').startsWith('image/'));
  const fileAttachments = attachments.filter((att) => !(att.mimeType || '').startsWith('image/'));
  const rawContent = (message.content || '').trim();
  const isAttachmentPlaceholderOnly =
    attachments.length > 0 && (!rawContent || rawContent === '（发送了附件）');
  const showTextBubble =
    !isAttachmentPlaceholderOnly ||
    Boolean(message.replyTo) ||
    Boolean(message.purpose) ||
    message.type === 'blocker' ||
    Boolean(message.dispatchWarning) ||
    Boolean(message._failed);

  return (
    <div
      data-msg-id={message.id > 0 ? message.id : undefined}
      className={cn(
        'chat-msg-row group/msg flex w-full max-w-full gap-2 sm:gap-2.5 px-2.5 sm:px-6 py-2',
        isMe ? 'flex-row-reverse' : 'flex-row',
      )}
    >
      {/* Avatar (tap: live status card; long-press on others: @mention directly) */}
      <div
        className="pt-0.5 shrink-0 select-none"
        title={!isMe && senderMember ? '点击查看状态 · 长按 @对方' : undefined}
        onPointerDown={
          !isMe && senderMember && onAvatarLongPress
            ? (e) => {
                if (e.pointerType === 'mouse' && e.button !== 0) return;
                clearAvatarLongPress();
                avatarLongPressFiredRef.current = false;
                avatarPressOriginRef.current = { x: e.clientX, y: e.clientY };
                const targetMember = senderMember;
                avatarLongPressTimerRef.current = window.setTimeout(() => {
                  avatarLongPressTimerRef.current = null;
                  avatarLongPressFiredRef.current = true;
                  try {
                    navigator.vibrate?.(12);
                  } catch {}
                  onAvatarLongPress(targetMember);
                }, 420);
              }
            : undefined
        }
        onPointerMove={
          !isMe && senderMember && onAvatarLongPress
            ? (e) => {
                const origin = avatarPressOriginRef.current;
                if (!origin) return;
                if (Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 8) {
                  clearAvatarLongPress();
                }
              }
            : undefined
        }
        onPointerUp={clearAvatarLongPress}
        onPointerCancel={clearAvatarLongPress}
        onPointerLeave={clearAvatarLongPress}
        onContextMenu={
          !isMe && senderMember && onAvatarLongPress
            ? (e) => {
                e.preventDefault();
              }
            : undefined
        }
      >
        <HubAvatar
          avatar={avatarVal}
          name={displayName}
          groupId={groupId}
          remoteHubId={remoteHubId}
          status={senderMember?.status}
          size="md"
          onClick={
            senderMember
              ? (e) => {
                  e.stopPropagation();
                  if (avatarLongPressFiredRef.current) {
                    avatarLongPressFiredRef.current = false;
                    return;
                  }
                  onAvatarClick(senderMember, e.currentTarget);
                }
              : undefined
          }
        />
      </div>

      {/* Column */}
      <div className={cn('flex min-w-0 max-w-[85%] sm:max-w-[74%] flex-col', isMe ? 'items-end' : 'items-start')}>
        {/* Header meta */}
        <div
          className={cn(
            'mb-1 flex max-w-full flex-wrap items-center gap-1 sm:gap-1.5 text-[11.5px] sm:text-[12px]',
            isMe ? 'flex-row-reverse' : 'flex-row',
          )}
        >
          <span className="max-w-[160px] sm:max-w-none truncate font-semibold text-[var(--text-primary)]">{displayName}</span>
          {senderMember?.status === 'working' && (
            <span
              title={senderMember.currentTask || '正在执行任务'}
              className="inline-flex items-center gap-1 rounded-full bg-sky-500/14 px-2 py-0.5 text-[10.5px] font-semibold text-sky-600 dark:text-sky-300"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-sky-500 animate-pulse" />
              干活中
            </span>
          )}
          {message.trackTitle && (
            <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
              {message.trackTitle}
            </span>
          )}
          {!isMe && mentionKind && (
            <span
              data-testid="mention-me-badge"
              className={cn(
                'inline-flex items-center rounded-full px-2 py-0.5 text-[10.5px] font-semibold',
                mentionKind === 'direct'
                  ? 'bg-rose-500/14 text-rose-600 dark:text-rose-300'
                  : 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
              )}
            >
              {mentionTagLabel(mentionKind)}
            </span>
          )}
          {typeMeta && (
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold',
                typeMeta.tone,
              )}
            >
              {typeMeta.icon}
              {message.type === 'deliverable' && message.deliverableKind === 'final'
                ? '最终交付'
                : message.type === 'deliverable' && message.deliverableKind === 'process'
                  ? '过程交付'
                  : typeMeta.label}
            </span>
          )}
          {message._pending && (
            <span className="text-[11px] text-[var(--accent)] font-medium">发送中…</span>
          )}
          {message._failed && (
            <span className="text-[11px] text-rose-500 font-medium">发送失败</span>
          )}
        </div>

        {/* Symmetric Apple Liquid Glass Text Bubble (Separated cleanly from standalone Image/File attachments below) */}
        {showTextBubble && (
          <div
            ref={bubbleRef}
            data-testid="chat-bubble"
            onContextMenu={handleContextMenu}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEndOrCancel}
            onTouchCancel={handleTouchEndOrCancel}
            onClickCapture={handleClickCapture}
            style={{
              background: isMe ? 'var(--bubble-me-bg)' : 'var(--bubble-other-bg)',
              color: isMe ? 'var(--bubble-me-text)' : 'var(--bubble-other-text)',
              borderColor:
                message.type === 'blocker' && message.blockerStatus === 'open'
                  ? 'rgba(244, 63, 94, 0.38)'
                  : !isMe && mentionKind === 'direct'
                    ? 'rgba(244, 63, 94, 0.36)'
                    : !isMe && mentionKind
                      ? 'rgba(245, 158, 11, 0.38)'
                      : isMe
                        ? 'var(--bubble-me-border)'
                        : 'var(--bubble-other-border)',
              boxShadow: isMe ? 'var(--bubble-me-shadow)' : 'var(--bubble-other-shadow)',
            }}
            className={cn(
              'msg-bubble-surface relative max-w-full rounded-[18px] sm:rounded-[20px] border px-3 py-2 sm:px-4 sm:py-2.5 transition-[box-shadow,transform] duration-150',
              isMe ? 'rounded-tr-[6px]' : 'rounded-tl-[6px]',
              !isMe && mentionKind === 'direct' && 'ring-1 ring-rose-500/20',
              !isMe && mentionKind && mentionKind !== 'direct' && 'ring-1 ring-amber-500/20',
              touchPressing && 'is-touch-pressing scale-[0.985]',
              message._pending && 'opacity-80',
              message._failed && 'ring-1 ring-rose-500/45',
            )}
          >
            {/* Quote Reply Reference */}
            {message.replyTo && (
              <button
                type="button"
                onClick={() => onJumpToMessage(message.replyTo!.id)}
                className="mb-2 flex w-full items-start gap-2 rounded-[11px] border-l-[2.5px] border-[var(--accent)] bg-black/[0.04] dark:bg-white/[0.06] px-2.5 py-1.5 text-left text-[12px] hover:bg-black/[0.06] dark:hover:bg-white/[0.09] transition-colors cursor-pointer"
              >
                <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">
                  <span className="font-medium text-[var(--text-primary)]">
                    回复 {message.replyTo.senderName || `#${message.replyTo.id}`}:{' '}
                  </span>
                  {message.replyTo.content || ''}
                </span>
              </button>
            )}

            {/* Deliverable Purpose */}
            {message.purpose && (
              <div className="mb-1.5 text-[12px] font-medium text-[var(--text-secondary)]">
                目标：{message.purpose}
              </div>
            )}

            {/* Markdown / Plain-Text Body + Auto-Collapse Wrapper */}
            {!isAttachmentPlaceholderOnly && (
              <div
                className={cn(
                  'bubble-clip-wrap relative',
                  isClipped && 'max-h-[276px] overflow-hidden',
                )}
              >
                <div ref={bodyRef} className="hub-prose">
                  <MarkdownContent
                    content={message.content || ''}
                    contentFormat={message.contentFormat}
                    onToast={onToast}
                  />
                </div>

                {isClipped && (
                  <div
                    style={{
                      background: `linear-gradient(180deg, transparent 0%, ${
                        isMe ? 'var(--bubble-me-fade-from)' : 'var(--bubble-other-fade-from)'
                      } 92%)`,
                    }}
                    className="pointer-events-none absolute inset-x-0 bottom-0 h-16"
                  />
                )}
              </div>
            )}

            {needsCollapse && (
              <button
                type="button"
                onClick={() => onToggleExpand(message.id)}
                className="bubble-expand-btn mt-1.5 inline-flex items-center gap-1 rounded-full bg-[var(--bg-subtle)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)] transition-colors cursor-pointer"
              >
                {expanded ? (
                  <>
                    <ChevronUp className="h-3.5 w-3.5" />
                    收起全文
                  </>
                ) : (
                  <>
                    <ChevronDown className="h-3.5 w-3.5" />
                    展开全文
                  </>
                )}
              </button>
            )}

            {/* Dispatch Warning */}
            {message.dispatchWarning && (
              <div className="mt-2 flex items-center gap-1.5 rounded-xl bg-amber-500/12 px-2.5 py-1.5 text-[11.5px] text-amber-700 dark:text-amber-300">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>{message.dispatchWarning}</span>
              </div>
            )}

            {/* Blocker Decision Card */}
            {message.type === 'blocker' && (
              <div className="mt-3 rounded-[14px] border border-[var(--border-hairline)] bg-black/[0.025] dark:bg-white/[0.04] p-3">
                {message.blockerStatus === 'resolved' ? (
                  <div className="flex items-start gap-2 text-[12px] text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                    <div>
                      <div className="font-semibold">已拍板解决</div>
                      {message.resolutionNote && (
                        <p className="mt-0.5 text-[var(--text-secondary)]">{message.resolutionNote}</p>
                      )}
                    </div>
                  </div>
                ) : canManageGroup ? (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-[12px] font-semibold text-rose-600 dark:text-rose-300">
                        请拍板决定下一步方向：
                      </div>
                      {message.heldAt && (
                        <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                          已暂缓 · 可随时点击继续推进
                        </span>
                      )}
                    </div>
                    {message.blockerOptions && message.blockerOptions.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {message.blockerOptions.map((opt, idx) => (
                          <button
                            key={idx}
                            type="button"
                            disabled={resolving}
                            onClick={() => handleResolve(opt, isCheckpointBlocker && idx > 0 && /暂停|暂缓/.test(opt))}
                            className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)] transition-colors cursor-pointer disabled:opacity-50"
                          >
                            {opt}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5">
                      <input
                        type="text"
                        value={customDecision}
                        onChange={(e) => setCustomDecision(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && customDecision.trim()) {
                            e.preventDefault();
                            handleResolve(customDecision.trim());
                          }
                        }}
                        placeholder={isCheckpointBlocker ? '输入说明并拍板续批…' : '或输入自定义拍板说明…'}
                        className="min-w-[140px] flex-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12px] text-[var(--text-primary)] focus:border-[var(--accent)]"
                      />
                      <button
                        type="button"
                        disabled={resolving || !customDecision.trim()}
                        onClick={() => handleResolve(customDecision.trim())}
                        style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)' }}
                        className="shrink-0 rounded-full px-3.5 py-1.5 text-[12px] font-medium cursor-pointer disabled:opacity-45"
                      >
                        {resolving ? '提交中…' : '拍板'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="text-[12px] text-[var(--text-secondary)]">等待群主或管理员拍板…</div>
                )}
              </div>
            )}

            {/* Failed Optimistic Retry / Dismiss Controls */}
            {message._failed && message._tempId && (
              <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-rose-500/20 pt-2 text-[12px]">
                <span className="text-rose-600 dark:text-rose-300">{message._errorText || '网络异常，未能送达'}</span>
                <button
                  type="button"
                  onClick={() => onRetryPending?.(message._tempId!)}
                  className="inline-flex items-center gap-1 rounded-full bg-rose-500/12 px-2.5 py-0.5 font-medium text-rose-600 dark:text-rose-300 hover:bg-rose-500/20 cursor-pointer"
                >
                  <RotateCcw className="h-3 w-3" />
                  重试
                </button>
                <button
                  type="button"
                  onClick={() => onDismissPending?.(message._tempId!)}
                  className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <Trash2 className="h-3 w-3" />
                  移除
                </button>
              </div>
            )}
          </div>
        )}

        {/* Standalone Image & File Attachment Cards (Decoupled from Text Bubble!) */}
        {attachments.length > 0 && (
          <div
            data-testid="chat-attachments"
            onContextMenu={handleContextMenu}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEndOrCancel}
            onTouchCancel={handleTouchEndOrCancel}
            onClickCapture={handleClickCapture}
            className={cn(
              'msg-bubble-surface flex max-w-full flex-col gap-2',
              showTextBubble && 'mt-2',
              isMe ? 'items-end' : 'items-start',
            )}
          >
            {imageAttachments.length > 0 && (
              <div
                className={cn(
                  'flex flex-wrap items-start gap-2 max-w-full',
                  isMe ? 'justify-end' : 'justify-start',
                )}
              >
                {imageAttachments.map((att) => {
                  const url = attachmentUrl(groupId, att.id, { remoteHubId });
                  const dlUrl = attachmentUrl(groupId, att.id, { download: true, remoteHubId });
                  return (
                    <div
                      key={att.id}
                      style={{ boxShadow: 'var(--shadow-card)' }}
                      className="group/img relative max-w-full overflow-hidden rounded-[16px] border border-[var(--border-hairline)] bg-[var(--bg-elevated)]"
                    >
                      <button
                        type="button"
                        onClick={() => onOpenLightbox(url)}
                        className="block max-w-full cursor-zoom-in"
                      >
                        <img
                          src={url}
                          alt={att.name}
                          className="max-h-[240px] sm:max-h-[260px] max-w-full sm:max-w-[300px] object-cover block"
                          loading="lazy"
                        />
                      </button>
                      <a
                        href={dlUrl}
                        download={att.name}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="下载原图"
                        onClick={(e) => e.stopPropagation()}
                        className="absolute right-2 bottom-2 flex h-7 w-7 items-center justify-center rounded-full bg-black/48 text-white opacity-0 group-hover/img:opacity-100 transition-opacity hover:bg-black/68 backdrop-blur-sm"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </a>
                    </div>
                  );
                })}
              </div>
            )}

            {fileAttachments.length > 0 && (
              <div
                className={cn(
                  'flex flex-wrap items-start gap-2 max-w-full',
                  isMe ? 'justify-end' : 'justify-start',
                )}
              >
                {fileAttachments.map((att) => {
                  const dlUrl = attachmentUrl(groupId, att.id, { download: true, remoteHubId });
                  return (
                    <a
                      key={att.id}
                      href={dlUrl}
                      download={att.name}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ boxShadow: 'var(--shadow-card)' }}
                      className="inline-flex max-w-full items-center gap-2.5 self-start rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 sm:px-3.5 py-2 sm:py-2.5 text-[12.5px] text-[var(--text-primary)] hover:border-[var(--accent)]/45 transition-colors"
                    >
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px] bg-[var(--accent-soft)] text-[var(--accent)]">
                        <FileText className="h-4 w-4" />
                      </span>
                      <div className="min-w-0">
                        <div className="max-w-[160px] sm:max-w-[200px] truncate font-medium">{att.name}</div>
                        {att.size ? (
                          <div className="text-[11px] text-[var(--text-tertiary)] tabular-nums">{formatBytes(att.size)}</div>
                        ) : null}
                      </div>
                      <Download className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]" />
                    </a>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Clean Footer: Timestamp + Read Receipts only (all actions live in right-click / long-press menu) */}
        <div
          className={cn(
            'mt-1 flex flex-wrap items-center gap-2 px-1 text-[11px] text-[var(--text-tertiary)]',
            isMe ? 'flex-row-reverse' : 'flex-row',
          )}
        >
          <span className="tabular-nums">{formatTime(message.createdAt)}</span>

          {!message._pending && !message._failed && activeMembers.length > 0 && (
            <div ref={receiptWrapRef} className="relative">
              <button
                type="button"
                aria-expanded={showReceipts}
                onClick={() => setShowReceipts((v) => !v)}
                className="text-[11px] text-[var(--accent)]/85 hover:text-[var(--accent)] cursor-pointer tabular-nums"
              >
                {readList.length}人已读 · {unreadList.length}人未读
              </button>
              {showReceipts &&
                receiptPos &&
                createPortal(
                  <div
                    ref={receiptPopoverRef}
                    role="dialog"
                    aria-label="消息已读未读详情"
                    data-testid="read-receipts-popover"
                    style={{
                      position: 'fixed',
                      left: receiptPos.left,
                      ...(receiptPos.top !== undefined ? { top: receiptPos.top } : {}),
                      ...(receiptPos.bottom !== undefined ? { bottom: receiptPos.bottom } : {}),
                      width: receiptPos.width,
                      boxShadow: 'var(--shadow-popover)',
                    }}
                    className="z-[95] max-h-[42vh] overflow-y-auto rounded-[14px] border border-[var(--border-subtle)] bg-white/[0.98] dark:bg-[#1c1e27]/[0.98] apple-glass p-2.5 text-[11.5px] text-[var(--text-primary)]"
                  >
                    <div className="font-semibold text-emerald-600 dark:text-emerald-400">
                      已读 ({readList.length})
                    </div>
                    <div className="mt-0.5 text-[var(--text-secondary)]">
                      {readList.length ? readList.map((m) => m.name).join('、') : '暂无'}
                    </div>
                    <div className="mt-2 font-semibold text-[var(--text-tertiary)]">
                      未读 ({unreadList.length})
                    </div>
                    <div className="mt-0.5 text-[var(--text-secondary)]">
                      {unreadList.length ? unreadList.map((m) => m.name).join('、') : '全员已读'}
                    </div>
                  </div>,
                  document.body,
                )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}, function areChatMessagePropsEqual(prev, next) {
  if (
    prev.isMe !== next.isMe ||
    prev.mentionKind !== next.mentionKind ||
    prev.expanded !== next.expanded ||
    prev.canManageGroup !== next.canManageGroup ||
    prev.groupId !== next.groupId ||
    prev.remoteHubId !== next.remoteHubId
  ) {
    return false;
  }
  const pm = prev.message;
  const nm = next.message;
  if (
    pm.id !== nm.id ||
    pm._pending !== nm._pending ||
    pm._failed !== nm._failed ||
    pm._errorText !== nm._errorText ||
    pm.content !== nm.content ||
    pm.contentFormat !== nm.contentFormat ||
    pm.blockerStatus !== nm.blockerStatus ||
    pm.blockerKind !== nm.blockerKind ||
    pm.heldAt !== nm.heldAt ||
    pm.resolutionNote !== nm.resolutionNote ||
    pm.dispatchWarning !== nm.dispatchWarning ||
    (pm.attachments?.length || 0) !== (nm.attachments?.length || 0)
  ) {
    return false;
  }
  if (
    prev.senderMember?.name !== next.senderMember?.name ||
    prev.senderMember?.status !== next.senderMember?.status ||
    prev.senderMember?.currentTask !== next.senderMember?.currentTask ||
    prev.senderMember?.currentTaskUpdatedAt !== next.senderMember?.currentTaskUpdatedAt ||
    prev.senderMember?.lastSeenAt !== next.senderMember?.lastSeenAt ||
    prev.senderMember?.remark !== next.senderMember?.remark ||
    prev.senderMember?.trackId !== next.senderMember?.trackId ||
    prev.senderMember?.avatar?.value !== next.senderMember?.avatar?.value
  ) {
    return false;
  }
  if (prev.members.length !== next.members.length) return false;
  if (pm.id > 0 && (prev.readReceipts !== next.readReceipts || prev.members !== next.members)) {
    const countRead = (
      members: GroupMember[],
      receipts: Record<string, ReadReceiptEntry> | undefined,
      msg: HubMessage,
    ) => {
      if (!receipts) return 0;
      let c = 0;
      for (const m of members) {
        if (m.status === 'left' || m.memberId === msg.memberId) continue;
        if (Number(receipts[m.memberId]?.lastReadId || 0) >= msg.id) c++;
      }
      return c;
    };
    if (countRead(prev.members, prev.readReceipts, pm) !== countRead(next.members, next.readReceipts, nm)) {
      return false;
    }
  }
  return true;
});
