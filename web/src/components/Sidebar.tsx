import React from 'react';
import {
  AlertTriangle,
  Globe,
  LogOut,
  PauseCircle,
  Plus,
  Search,
  Settings,
  Sparkles,
} from 'lucide-react';
import type { AuthMeResponse, GroupSummary, PaletteMode } from '@/types/hub';
import { cn, formatTime } from '@/lib/utils';
import { sidebarMentionPrefix } from '@/lib/mentions';
import { HubAvatar } from '@/components/ui/Avatar';
import { LiquidGlassSegmented } from '@/components/ui/LiquidGlassSegmented';
import { Tooltip } from '@/components/ui/Tooltip';

interface SidebarProps {
  authMeta: AuthMeResponse;
  groups: GroupSummary[];
  activeGroupKey: string | null;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  onSelectGroup: (group: GroupSummary) => void;
  onCreateGroup: () => void;
  palette: PaletteMode;
  onPaletteChange: (p: PaletteMode) => void;
  onOpenSettings: () => void;
  onLogout: () => void;
  syncHasConflict?: boolean;
  className?: string;
}

export function groupCompositeKey(g: Pick<GroupSummary, 'id' | 'remoteHubId'>): string {
  return g.remoteHubId ? `${g.remoteHubId}::${g.id}` : g.id;
}

function formatGroupPreview(g: GroupSummary): string {
  const lm = g.lastMessage;
  if (lm) {
    const raw = String(lm.content || '')
      .replace(/```[\s\S]*?```/g, '[代码]')
      .replace(/[#>*_`]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const body = raw || (lm.attachments && lm.attachments.length > 0 ? `[附件] ${lm.attachments[0]?.name || ''}` : '');
    if (body) {
      if (lm.type === 'system') return body;
      return lm.senderName ? `${lm.senderName}: ${body}` : body;
    }
  }
  return g.lastMessagePreview || g.description || g.goal || '暂无消息，点击进入协作';
}

export const Sidebar = React.memo(function Sidebar({
  authMeta,
  groups,
  activeGroupKey,
  searchQuery,
  onSearchChange,
  onSelectGroup,
  onCreateGroup,
  palette,
  onPaletteChange,
  onOpenSettings,
  onLogout,
  syncHasConflict = false,
  className,
}: SidebarProps) {
  const q = searchQuery.trim().toLowerCase();
  const filtered = q
    ? groups.filter(
        (g) =>
          g.name.toLowerCase().includes(q) ||
          (g.description || '').toLowerCase().includes(q) ||
          (g.remoteHubLabel || '').toLowerCase().includes(q),
      )
    : groups;

  const localGroups = filtered.filter((g) => !g.remoteHubId);
  const remoteGroups = filtered.filter((g) => Boolean(g.remoteHubId));

  const renderGroupRow = (g: GroupSummary) => {
    const key = groupCompositeKey(g);
    const active = key === activeGroupKey;
    const hasUnreadMention = !active && (g.unreadMentionCount || 0) > 0;
    return (
      <button
        key={key}
        type="button"
        onClick={() => onSelectGroup(g)}
        className={cn(
          'group relative w-full rounded-[15px] px-3 py-2.5 text-left transition-all duration-150 cursor-pointer',
          active
            ? 'bg-[var(--bg-elevated)] shadow-[var(--shadow-card)] ring-1 ring-[var(--border-hairline)]'
            : hasUnreadMention
              ? 'bg-rose-500/[0.06] hover:bg-rose-500/[0.1] ring-1 ring-rose-500/20'
              : 'hover:bg-[var(--bg-hover)]',
        )}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span
                className={cn(
                  'truncate text-[13.5px] tracking-[-0.012em]',
                  active ? 'font-semibold text-[var(--text-primary)]' : 'font-medium text-[var(--text-primary)]',
                )}
              >
                {g.name}
              </span>
              <span
                className={cn(
                  'shrink-0 whitespace-nowrap rounded-full px-1.5 py-[1px] text-[10px] font-medium leading-tight',
                  g.chatStyle === 'chat'
                    ? 'bg-amber-500/14 text-amber-700 dark:text-amber-300'
                    : 'bg-sky-500/12 text-sky-700 dark:text-sky-300',
                )}
              >
                {g.chatStyle === 'chat' ? '闲聊' : '工作'}
              </span>
              {g.unlimitedMode && (
                <span className="shrink-0 whitespace-nowrap rounded-full bg-violet-500/14 px-1.5 py-[1px] text-[10px] font-medium leading-tight text-violet-700 dark:text-violet-300">
                  ∞
                </span>
              )}
              {g.paused && (
                <PauseCircle className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-label="已暂停" />
              )}
              {(g.openBlockerCount || 0) > 0 && (
                <span
                  className="inline-block h-2 w-2 shrink-0 rounded-full bg-rose-500"
                  title={`${g.openBlockerCount} 个卡点待拍板`}
                />
              )}
            </div>
            <p className="mt-0.5 truncate text-[12px] text-[var(--text-secondary)]">
              {hasUnreadMention && (
                <span className="mr-1 font-semibold text-rose-600 dark:text-rose-400">
                  {sidebarMentionPrefix(g.latestUnreadMention?.kind)}
                </span>
              )}
              {formatGroupPreview(g)}
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <span className="text-[11px] text-[var(--text-tertiary)] tabular-nums">
              {formatTime(g.lastMessage?.createdAt || g.lastMessageAt || g.updatedAt)}
            </span>
            <div className="flex items-center gap-1.5">
              {(g.onlineCount || 0) > 0 && (
                <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--text-tertiary)] tabular-nums">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  {g.onlineCount}
                </span>
              )}
              {(g.unreadCount || 0) > 0 && !active && (
                <span
                  className={cn(
                    'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1.5 text-[10.5px] font-semibold text-white tabular-nums',
                    hasUnreadMention ? 'bg-rose-500 ring-2 ring-rose-500/25' : 'bg-[var(--accent)]',
                  )}
                >
                  {g.unreadCount! > 99 ? '99+' : g.unreadCount}
                </span>
              )}
            </div>
          </div>
        </div>
      </button>
    );
  };

  const displayName = authMeta.account?.profile?.name || (authMeta.isOwner ? '群主' : '协作成员');
  const displaySub = authMeta.account?.username
    ? `@${authMeta.account.username}`
    : authMeta.isOwner
      ? '实例主人'
      : '协作成员';

  return (
    <aside
      style={{ boxShadow: 'var(--shadow-panel)' }}
      className={cn(
        'flex h-full flex-col overflow-hidden bg-[var(--bg-rail)] apple-glass border border-[var(--glass-rim)]',
        className,
      )}
    >
      {/* Top Brand + New Group */}
      <div className="mobile-safe-top flex shrink-0 items-center justify-between gap-2 px-4 pt-4 pb-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            style={{ background: 'var(--cta-bg)', boxShadow: 'var(--cta-shadow)' }}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] text-white"
          >
            <Sparkles className="h-4 w-4" strokeWidth={2.1} />
          </div>
          <div className="min-w-0">
            <div className="truncate text-[14.5px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
              Atelier Hub
            </div>
          </div>
        </div>

        {authMeta.canCreateGroup && (
          <Tooltip content="新建协作群">
            <button
              type="button"
              onClick={onCreateGroup}
              aria-label="新建协作群"
              className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors active:scale-95 cursor-pointer"
            >
              <Plus className="h-4 w-4" strokeWidth={2} />
            </button>
          </Tooltip>
        )}
      </div>

      {/* Search */}
      <div className="shrink-0 px-3 pb-2.5">
        <div className="relative flex items-center rounded-[13px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] focus-within:border-[var(--accent)] focus-within:bg-[var(--bg-elevated)] transition-colors">
          <Search className="ml-3 h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="搜索协作群…"
            className="w-full bg-transparent px-2.5 py-1.5 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)]"
          />
        </div>
      </div>

      {/* Group List */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3 space-y-1">
        {filtered.length === 0 ? (
          <div className="px-3 py-10 text-center">
            <p className="text-[13px] text-[var(--text-secondary)]">
              {q ? '没有匹配的协作群' : '还没有协作群'}
            </p>
            {!q && authMeta.canCreateGroup && (
              <button
                type="button"
                onClick={onCreateGroup}
                className="mt-3 inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--accent)] hover:opacity-90 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />
                创建第一个群
              </button>
            )}
          </div>
        ) : (
          <>
            {localGroups.map(renderGroupRow)}
            {remoteGroups.length > 0 && (
              <div className="pt-3">
                <div className="flex items-center gap-1.5 px-2.5 pb-1.5 text-[11px] font-medium text-[var(--text-tertiary)]">
                  <Globe className="h-3 w-3" />
                  <span>远程协作台</span>
                </div>
                <div className="space-y-1">
                  {remoteGroups.map((rg) => (
                    <div key={groupCompositeKey(rg)}>
                      {renderGroupRow(rg)}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Bottom Dock: Draggable Liquid Glass Palette + User Profile */}
      <div className="mobile-safe-bottom shrink-0 border-t border-[var(--border-hairline)] px-3 pt-2.5 pb-3 space-y-2.5">
        <LiquidGlassSegmented
          fullWidth
          size="sm"
          ariaLabel="外观主题切换"
          value={palette}
          onChange={onPaletteChange}
          options={[
            { id: 'glass', label: '液态', dotClass: 'bg-sky-400' },
            { id: 'studio', label: '纯白', dotClass: 'bg-zinc-300' },
            { id: 'midnight', label: '深空', dotClass: 'bg-slate-800 ring-1 ring-white/40' },
          ]}
        />

        <div className="flex items-center gap-2 rounded-[14px] px-2 py-1.5 hover:bg-[var(--bg-hover)] transition-colors">
          <button
            type="button"
            onClick={onOpenSettings}
            className="flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer"
          >
            <HubAvatar
              avatar={authMeta.account?.profile?.avatar}
              name={displayName}
              size="sm"
              status="online"
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                  {displayName}
                </span>
                {syncHasConflict && (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-label="同步冲突待处理" />
                )}
              </div>
              <div className="truncate text-[11px] text-[var(--text-tertiary)]">{displaySub}</div>
            </div>
          </button>

          <Tooltip content="偏好设置与同步">
            <button
              type="button"
              onClick={onOpenSettings}
              aria-label="设置"
              className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            >
              <Settings className="h-3.5 w-3.5" />
            </button>
          </Tooltip>

          <Tooltip content="退出登录">
            <button
              type="button"
              onClick={onLogout}
              aria-label="退出登录"
              className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-rose-500/12 hover:text-rose-500 transition-colors cursor-pointer"
            >
              <LogOut className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>
      </div>
    </aside>
  );
});
