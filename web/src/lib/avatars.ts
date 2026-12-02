import type { AvatarValue } from '@/types/hub';

export interface PresetAvatarSpec {
  id: string;
  label: string;
  bg: [string, string];
  skin: string;
  hair: string;
  hairStyle: 'short' | 'side' | 'bob' | 'bun' | 'glasses' | 'long' | 'curly';
  accent: string;
}

export const ORIGINAL_AVATAR_PRESETS: Record<string, PresetAvatarSpec> = {
  'moss-calm': { id: 'moss-calm', label: '苔青', bg: ['#D9F2C6', '#9AE36D'], skin: '#FDE2C8', hair: '#25322C', hairStyle: 'short', accent: '#365441' },
  'mist-sage': { id: 'mist-sage', label: '雾岚', bg: ['#DCEEE7', '#A5D6C3'], skin: '#FCE0C6', hair: '#2D3A34', hairStyle: 'side', accent: '#446354' },
  'warm-oat': { id: 'warm-oat', label: '燕麦', bg: ['#F4E8D1', '#E2C699'], skin: '#F9D8B8', hair: '#3B2F2F', hairStyle: 'bob', accent: '#6B543E' },
  'terracotta-glow': { id: 'terracotta-glow', label: '霞陶', bg: ['#F5DDD8', '#DDA89F'], skin: '#FDE5CE', hair: '#4A2C2A', hairStyle: 'bun', accent: '#9B4942' },
  'cloud-slate': { id: 'cloud-slate', label: '云岩', bg: ['#DFE9F3', '#B6CCE2'], skin: '#FCE3CC', hair: '#25322C', hairStyle: 'glasses', accent: '#3D566E' },
  'mint-tea': { id: 'mint-tea', label: '薄荷', bg: ['#E6F7E0', '#B6E6A0'], skin: '#F7D3B2', hair: '#1F2924', hairStyle: 'long', accent: '#568438' },
  'amber-sand': { id: 'amber-sand', label: '琥珀', bg: ['#F7E6C4', '#E8C589'], skin: '#FDE2C8', hair: '#5C3A21', hairStyle: 'curly', accent: '#8A5B2A' },
  'glacier-dew': { id: 'glacier-dew', label: '冰露', bg: ['#E1F2F7', '#B2DCE8'], skin: '#FCE1C8', hair: '#334145', hairStyle: 'short', accent: '#336578' },
  'olive-breeze': { id: 'olive-breeze', label: '橄榄', bg: ['#EAF2D7', '#C2DA8E'], skin: '#F5CCA5', hair: '#272E29', hairStyle: 'side', accent: '#586E34' },
  'blush-linen': { id: 'blush-linen', label: '绯麻', bg: ['#F6E2E5', '#E3BAC0'], skin: '#FDE6D2', hair: '#3E2723', hairStyle: 'bob', accent: '#8C4D56' },
};

export const AVATAR_PRESET_LIST = Object.values(ORIGINAL_AVATAR_PRESETS);

export function resolveAvatarImageSrc(
  avatar: AvatarValue | null | undefined,
  groupId?: string | null,
  remoteHubId?: string | null,
): string | null {
  if (!avatar || avatar.type !== 'image' || !avatar.value) return null;
  const val = avatar.value.trim();
  if (!val) return null;
  if (val.startsWith('data:image/') || val.startsWith('http://') || val.startsWith('https://') || val.startsWith('/')) {
    return val;
  }
  if (val.startsWith('att_')) {
    const prefix = remoteHubId ? `/api/remotes/${encodeURIComponent(remoteHubId)}` : '';
    if (groupId) {
      return `${prefix}/api/groups/${encodeURIComponent(groupId)}/attachments/${encodeURIComponent(val)}`;
    }
    return `${prefix}/api/auth/avatar/${encodeURIComponent(val)}`;
  }
  return null;
}

export function getPresetSpec(presetId?: string | null): PresetAvatarSpec {
  if (presetId && ORIGINAL_AVATAR_PRESETS[presetId]) {
    return ORIGINAL_AVATAR_PRESETS[presetId];
  }
  return ORIGINAL_AVATAR_PRESETS['moss-calm'];
}
