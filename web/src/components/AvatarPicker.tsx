import React, { useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import type { AvatarValue } from '@/types/hub';
import { AVATAR_PRESET_LIST } from '@/lib/avatars';
import { cn, compressImageFileToAvatarDataUrl } from '@/lib/utils';
import { HubAvatar, PresetPortraitSvg } from '@/components/ui/Avatar';

interface AvatarPickerProps {
  value: AvatarValue;
  onChange: (next: AvatarValue) => void;
  groupId?: string | null;
  remoteHubId?: string | null;
  onError?: (msg: string) => void;
  compact?: boolean;
}

export function AvatarPicker({
  value,
  onChange,
  groupId,
  remoteHubId,
  onError,
  compact = false,
}: AvatarPickerProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const uploadAccountAvatarFile = async (file: File | null | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      const dataUrl = await compressImageFileToAvatarDataUrl(file, 256);
      onChange({ type: 'image', value: dataUrl });
    } catch (err) {
      onError?.(err instanceof Error ? err.message : '头像处理失败');
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3.5">
        <HubAvatar avatar={value} groupId={groupId} remoteHubId={remoteHubId} size={compact ? 'lg' : 'xl'} />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => uploadAccountAvatarFile(e.target.files?.[0])}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => fileRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors cursor-pointer disabled:opacity-50"
            >
              <Upload className="h-3.5 w-3.5" />
              {busy ? '压缩处理中…' : '上传自定义头像'}
            </button>
            {value.type === 'image' && (
              <button
                type="button"
                onClick={() => onChange({ type: 'preset', value: 'moss-calm' })}
                className="text-[12px] text-[var(--text-tertiary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                改回预设
              </button>
            )}
          </div>
          <p className="text-[11.5px] text-[var(--text-tertiary)]">
            自动裁剪为 256×256 高清圆角头像，多群资料同步。
          </p>
        </div>
      </div>

      <div className={cn('grid gap-2', compact ? 'grid-cols-5' : 'grid-cols-5 sm:grid-cols-10')}>
        {AVATAR_PRESET_LIST.map((preset) => {
          const selected = value.type === 'preset' && value.value === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              title={preset.label}
              onClick={() => onChange({ type: 'preset', value: preset.id })}
              className={cn(
                'group relative aspect-square rounded-[12px] overflow-hidden transition-all cursor-pointer p-0.5',
                selected
                  ? 'ring-2 ring-[var(--accent)] ring-offset-2 ring-offset-[var(--bg-elevated)] scale-[1.04]'
                  : 'opacity-85 hover:opacity-100 hover:scale-[1.03]',
              )}
            >
              <PresetPortraitSvg presetId={preset.id} className="rounded-[10px]" />
            </button>
          );
        })}
      </div>
    </div>
  );
}
