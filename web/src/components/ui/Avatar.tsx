import React, { useEffect, useId, useRef, useState } from 'react';
import type { AvatarValue, GroupMember } from '@/types/hub';
import { getPresetSpec, resolveAvatarImageSrc } from '@/lib/avatars';
import { cn } from '@/lib/utils';

export function PresetPortraitSvg({ presetId, className }: { presetId?: string | null; className?: string }) {
  const spec = getPresetSpec(presetId);
  const uid = useId().replace(/:/g, '');
  const gradId = `av_${uid}`;
  const { bg, skin, hair, accent, hairStyle } = spec;

  return (
    <svg viewBox="0 0 64 64" className={cn('h-full w-full block', className)} aria-hidden="true">
      <defs>
        <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={bg[0]} />
          <stop offset="100%" stopColor={bg[1]} />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="16" fill={`url(#${gradId})`} />
      {/* Back hair */}
      {hairStyle === 'long' && (
        <path d="M14 28 C13 13, 22 9, 32 9 C42 9, 51 13, 50 28 L52 54 L12 54 Z" fill={hair} />
      )}
      {hairStyle === 'bob' && (
        <path
          d="M14 30 C14 14, 22 10, 32 10 C42 10, 50 14, 50 30 C50 41, 47 46, 43 47 L21 47 C17 46, 14 41, 14 30 Z"
          fill={hair}
        />
      )}
      {hairStyle === 'bun' && (
        <>
          <circle cx="32" cy="11" r="8" fill={hair} />
          <path d="M16 29 C16 15, 23 12, 32 12 C41 12, 48 15, 48 29 L46 37 L18 37 Z" fill={hair} />
        </>
      )}
      {hairStyle === 'curly' && (
        <>
          <circle cx="17" cy="24" r="7" fill={hair} />
          <circle cx="47" cy="24" r="7" fill={hair} />
          <circle cx="22" cy="15" r="7" fill={hair} />
          <circle cx="42" cy="15" r="7" fill={hair} />
          <circle cx="32" cy="13" r="8" fill={hair} />
        </>
      )}
      {/* Shoulders */}
      <path d="M12 64 C14 51, 22 47, 32 47 C42 47, 50 51, 52 64 Z" fill={accent} />
      <rect x="27" y="42" width="10" height="8" rx="4" fill={skin} />
      {/* Face */}
      <circle cx="32" cy="30" r="14" fill={skin} />
      {/* Eyes */}
      <circle cx="26.5" cy="30.5" r="1.7" fill="#1F2937" />
      <circle cx="37.5" cy="30.5" r="1.7" fill="#1F2937" />
      {/* Blush */}
      <ellipse cx="22.5" cy="34" rx="2.4" ry="1.3" fill="#F4A5A5" opacity="0.55" />
      <ellipse cx="41.5" cy="34" rx="2.4" ry="1.3" fill="#F4A5A5" opacity="0.55" />
      {/* Smile */}
      <path d="M28.5 36.2 Q32 39.2 35.5 36.2" fill="none" stroke="#6B4433" strokeWidth="1.6" strokeLinecap="round" />
      {/* Front hair */}
      {hairStyle === 'side' ? (
        <path
          d="M16 30 C16 15, 25 11, 33 11 C42 11, 48 16, 48 30 C44 21, 35 19, 25 23 C20 25, 18 27, 16 30 Z"
          fill={hair}
        />
      ) : (
        <path
          d="M16 30 C16 15, 25 11, 32 11 C40 11, 48 16, 48 30 C45 23, 39 21, 32 21 C25 21, 19 23, 16 30 Z"
          fill={hair}
        />
      )}
      {/* Glasses */}
      {hairStyle === 'glasses' && (
        <g stroke="#2C3E50" strokeWidth="1.5" fill="none">
          <circle cx="26.5" cy="30.5" r="4.3" />
          <circle cx="37.5" cy="30.5" r="4.3" />
          <line x1="30.8" y1="30.5" x2="33.2" y2="30.5" />
        </g>
      )}
    </svg>
  );
}

interface HubAvatarProps {
  avatar?: AvatarValue | null;
  name?: string;
  groupId?: string | null;
  remoteHubId?: string | null;
  status?: GroupMember['status'] | null;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  onClick?: (e: React.MouseEvent<HTMLElement>) => void;
}

const SIZE_MAP = {
  xs: 'h-6 w-6 rounded-lg',
  sm: 'h-8 w-8 rounded-[10px]',
  md: 'h-9 w-9 rounded-[11px]',
  lg: 'h-11 w-11 rounded-[14px]',
  xl: 'h-16 w-16 rounded-[18px]',
};

const DOT_COLOR: Record<string, string> = {
  online: 'bg-emerald-500',
  working: 'bg-sky-500',
  offline: 'bg-zinc-400',
  left: 'bg-zinc-300',
};

export function HubAvatar({
  avatar,
  name,
  groupId,
  remoteHubId,
  status,
  size = 'md',
  className,
  onClick,
}: HubAvatarProps) {
  const [imgFailed, setImgFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const retryTimerRef = useRef<number | null>(null);
  const baseSrc = resolveAvatarImageSrc(avatar, groupId, remoteHubId);
  const presetId = avatar?.type === 'preset' ? avatar.value : 'moss-calm';

  useEffect(() => {
    setImgFailed(false);
    setRetryCount(0);
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    return () => {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [baseSrc]);

  const src =
    baseSrc && retryCount > 0 && !baseSrc.startsWith('data:')
      ? `${baseSrc}${baseSrc.includes('?') ? '&' : '?'}_r=${retryCount}`
      : baseSrc;

  const handleImgError = () => {
    if (baseSrc && !baseSrc.startsWith('data:') && retryCount < 2) {
      const nextRetry = retryCount + 1;
      const delayMs = nextRetry === 1 ? 700 : 1800;
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = null;
        setRetryCount(nextRetry);
      }, delayMs);
      return;
    }
    setImgFailed(true);
  };

  const content = (
    <span className={cn('relative inline-flex shrink-0 select-none', className)}>
      <span
        className={cn(
          'relative inline-flex overflow-hidden shadow-xs ring-1 ring-black/[0.06] dark:ring-white/[0.10] bg-[var(--bg-subtle)]',
          SIZE_MAP[size],
        )}
      >
        {src && !imgFailed ? (
          <img
            src={src}
            alt={name || '头像'}
            className="h-full w-full object-cover"
            onError={handleImgError}
          />
        ) : (
          <PresetPortraitSvg presetId={presetId} />
        )}
      </span>
      {status && status !== 'left' && (
        <span
          className={cn(
            'absolute -bottom-0.5 -right-0.5 block rounded-full ring-2 ring-white dark:ring-[#181A22]',
            size === 'xs' ? 'h-2 w-2' : 'h-2.5 w-2.5',
            DOT_COLOR[status] || 'bg-zinc-400',
            status === 'working' && 'animate-pulse',
          )}
        />
      )}
    </span>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className="inline-flex shrink-0 cursor-pointer rounded-xl focus-visible:outline-2 focus-visible:outline-[var(--accent)] transition-transform active:scale-95"
        aria-label={name ? `查看 ${name} 的状态` : '查看成员状态'}
      >
        {content}
      </button>
    );
  }
  return content;
}
