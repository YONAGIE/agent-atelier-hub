import type { HubMessage } from '@/types/hub';

export type MentionHitKind = 'direct' | 'reply' | 'all';

const ALL_MENTION_TOKENS = new Set(['all', '所有人', '全体', '全体成员']);

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasExplicitAtInContent(content: string | undefined, token: string): boolean {
  if (!content || !token) return false;
  const escaped = escapeRegExp(token);
  const re = new RegExp(`@${escaped}(?=$|[\\s,，。！？!?：:;；)）\\]】>、])`, 'i');
  return re.test(content);
}

export function checkMessageMentionsMe(
  msg: HubMessage | null | undefined,
  viewer: { myMemberId?: string | null; myName?: string | null; isOwner?: boolean },
): MentionHitKind | null {
  const myId = viewer.myMemberId || null;
  if (!msg || !myId) return null;
  if (msg.type === 'system' || msg.memberId === myId) return null;

  const isOwnerRole = Boolean(viewer.isOwner || myId === 'owner');
  const myNameTrimmed = String(viewer.myName || '').trim();
  const myNameLower = myNameTrimmed.toLowerCase();
  const names = Array.isArray(msg.mentions) ? msg.mentions : [];
  const ids = Array.isArray(msg.mentionMemberIds) ? msg.mentionMemberIds : [];
  const isReplyToMe = Boolean(msg.replyTo?.memberId && msg.replyTo.memberId === myId);

  const explicitlyNamedMe = names.some((raw) => {
    const token = String(raw || '').trim().toLowerCase();
    if (!token) return false;
    if (myNameLower && token === myNameLower) return true;
    if (isOwnerRole && (token === '群主' || token === 'owner')) return true;
    return false;
  });

  // Backend automatically appends the quoted author into `mentions` / `mentionMemberIds`
  // when replying via `replyToId`. Unless the message body actually contains `@me` / `@群主`
  // (or it's a blocker card), treat quote-replies as `'reply'` (`回复了你`) instead of `'direct'` (`@了你`).
  const explicitlyAtInText =
    msg.type === 'blocker' ||
    hasExplicitAtInContent(msg.content, myNameTrimmed) ||
    (isOwnerRole &&
      (hasExplicitAtInContent(msg.content, '群主') || hasExplicitAtInContent(msg.content, 'owner')));

  if (isReplyToMe && !explicitlyAtInText) {
    return 'reply';
  }
  if (explicitlyNamedMe) return 'direct';
  if (ids.includes(myId)) {
    if (isReplyToMe) return 'reply';
    return 'direct';
  }
  if (isReplyToMe) return 'reply';
  if (names.some((raw) => ALL_MENTION_TOKENS.has(String(raw || '').trim().toLowerCase()))) {
    return 'all';
  }
  return null;
}

export function mentionTagLabel(kind: MentionHitKind | null | undefined): string {
  if (kind === 'all') return '@所有人';
  if (kind === 'reply') return '回复了你';
  return '@了你';
}

export function sidebarMentionPrefix(kind: MentionHitKind | null | undefined): string {
  if (kind === 'all') return '[@所有人]';
  if (kind === 'reply') return '[有人回复你]';
  return '[有人@我]';
}

let lastChimeAt = 0;
let sharedAudioCtx: AudioContext | null = null;

/**
 * Plays a gentle, non-intrusive two-note chime using Web Audio API.
 * Safe in headless/muted/uninteracted browsers (silently no-ops if blocked).
 */
export function playMentionChime(): void {
  const now = Date.now();
  if (now - lastChimeAt < 1500) return;
  lastChimeAt = now;
  try {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    if (!sharedAudioCtx) sharedAudioCtx = new Ctor();
    const ctx = sharedAudioCtx;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    const t0 = ctx.currentTime;
    const playTone = (freq: number, start: number, dur: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.055, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + dur + 0.02);
    };
    playTone(587.33, t0, 0.14); // D5
    playTone(880.0, t0 + 0.09, 0.22); // A5
  } catch {
    // Ignore autoplay or AudioContext restrictions
  }
}

export function getBrowserNotificationStatus(): 'unsupported' | 'default' | 'granted' | 'denied' {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  return window.Notification.permission;
}

export function sendBrowserMentionNotification(opts: {
  title: string;
  body: string;
  tag?: string;
  onClick?: () => void;
}): void {
  try {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    if (window.Notification.permission !== 'granted') return;
    const n = new window.Notification(opts.title, {
      body: opts.body,
      tag: opts.tag,
    });
    n.onclick = () => {
      try {
        window.focus();
      } catch {}
      opts.onClick?.();
      n.close();
    };
  } catch {
    // Ignore notification restrictions
  }
}
