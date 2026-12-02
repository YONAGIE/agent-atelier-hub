import React, { useEffect, useMemo, useState } from 'react';
import {
  AtSign,
  Clock,
  Cpu,
  Hash,
  Layers,
  Palette,
  Plus,
  Search,
  Settings,
} from 'lucide-react';
import type { GroupDetail, GroupSummary, PaletteMode } from '@/types/hub';
import { cn } from '@/lib/utils';
import { Modal } from '@/components/ui/Dialog';

interface CommandItem {
  id: string;
  section: string;
  label: string;
  subtitle?: string;
  icon: React.ReactNode;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  groups: GroupSummary[];
  currentGroup: GroupDetail | null;
  canCreateGroup: boolean;
  onSelectGroup: (g: GroupSummary) => void;
  onSelectTrack: (trackId: string) => void;
  onMentionMember: (name: string) => void;
  onPaletteChange: (p: PaletteMode) => void;
  onCreateGroup: () => void;
  onOpenGroupStatus: () => void;
  onOpenTimeline: () => void;
  onOpenBridge: () => void;
  onOpenSettings: () => void;
}

export function CommandPalette({
  open,
  onOpenChange,
  groups,
  currentGroup,
  canCreateGroup,
  onSelectGroup,
  onSelectTrack,
  onMentionMember,
  onPaletteChange,
  onCreateGroup,
  onOpenGroupStatus,
  onOpenTimeline,
  onOpenBridge,
  onOpenSettings,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIdx(0);
    }
  }, [open]);

  const items = useMemo<CommandItem[]>(() => {
    const list: CommandItem[] = [];

    if (currentGroup) {
      list.push({
        id: 'act-status',
        section: '当前协作群',
        label: '查看群状态、主线与必守规则',
        icon: <Layers className="h-4 w-4 text-[var(--accent)]" />,
        run: onOpenGroupStatus,
      });
      list.push({
        id: 'act-timeline',
        section: '当前协作群',
        label: '打开关键进展时间线',
        icon: <Clock className="h-4 w-4 text-[var(--accent)]" />,
        run: onOpenTimeline,
      });
      list.push({
        id: 'act-bridge',
        section: '当前协作群',
        label: '桥接版本与静默热更新面板',
        icon: <Cpu className="h-4 w-4 text-[var(--accent)]" />,
        run: onOpenBridge,
      });

      for (const trk of currentGroup.state?.tracks || []) {
        list.push({
          id: `trk-${trk.id}`,
          section: '切换主线',
          label: `主线：${trk.title}`,
          subtitle: trk.goal,
          icon: <Hash className="h-4 w-4 text-[var(--text-tertiary)]" />,
          run: () => onSelectTrack(trk.id),
        });
      }

      for (const m of (currentGroup.members || []).filter(
        (x) => x.status !== 'left' && x.memberId !== currentGroup.viewer?.memberId,
      )) {
        list.push({
          id: `mem-${m.memberId}`,
          section: '点名成员',
          label: `@${m.name}`,
          subtitle: m.remark || m.status,
          icon: <AtSign className="h-4 w-4 text-[var(--text-tertiary)]" />,
          run: () => onMentionMember(m.name),
        });
      }
    }

    for (const g of groups) {
      list.push({
        id: `grp-${g.remoteHubId || 'local'}-${g.id}`,
        section: '切换协作群',
        label: g.name,
        subtitle: g.remoteHubLabel || g.description,
        icon: <Hash className="h-4 w-4 text-[var(--accent)]" />,
        run: () => onSelectGroup(g),
      });
    }

    if (canCreateGroup) {
      list.push({
        id: 'act-create',
        section: '全局操作',
        label: '新建协作群',
        icon: <Plus className="h-4 w-4 text-[var(--accent)]" />,
        run: onCreateGroup,
      });
    }

    list.push(
      {
        id: 'act-settings',
        section: '全局操作',
        label: '打开偏好设置、头像与存储同步',
        icon: <Settings className="h-4 w-4 text-[var(--text-tertiary)]" />,
        run: onOpenSettings,
      },
      {
        id: 'pal-glass',
        section: '外观主题',
        label: '切换到「液态玻璃」主题',
        icon: <Palette className="h-4 w-4 text-sky-500" />,
        run: () => onPaletteChange('glass'),
      },
      {
        id: 'pal-studio',
        section: '外观主题',
        label: '切换到「纯白 Studio」主题',
        icon: <Palette className="h-4 w-4 text-zinc-400" />,
        run: () => onPaletteChange('studio'),
      },
      {
        id: 'pal-midnight',
        section: '外观主题',
        label: '切换到「深空暗夜」主题',
        icon: <Palette className="h-4 w-4 text-indigo-400" />,
        run: () => onPaletteChange('midnight'),
      },
    );

    return list;
  }, [
    currentGroup,
    groups,
    canCreateGroup,
    onCreateGroup,
    onMentionMember,
    onOpenBridge,
    onOpenGroupStatus,
    onOpenSettings,
    onOpenTimeline,
    onPaletteChange,
    onSelectGroup,
    onSelectTrack,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (i) =>
        i.label.toLowerCase().includes(q) ||
        (i.subtitle || '').toLowerCase().includes(q) ||
        i.section.toLowerCase().includes(q),
    );
  }, [items, query]);

  const execute = (item?: CommandItem) => {
    if (!item) return;
    onOpenChange(false);
    item.run();
  };

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="快捷命令" hideHeader maxWidthClass="max-w-[540px]">
      <div className="flex flex-col">
        <div className="flex items-center gap-2.5 border-b border-[var(--border-hairline)] px-4 py-3.5">
          <Search className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]" />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveIdx((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                execute(filtered[activeIdx]);
              }
            }}
            placeholder="搜索群组、主线、@成员或快捷操作…"
            className="w-full bg-transparent text-[14.5px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)]"
          />
          <kbd className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10.5px] font-mono text-[var(--text-tertiary)]">
            ESC
          </kbd>
        </div>

        <div className="max-h-[360px] overflow-y-auto p-2">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-[13px] text-[var(--text-tertiary)]">没有匹配的命令</div>
          ) : (
            filtered.map((item, idx) => {
              const showHeader = idx === 0 || filtered[idx - 1].section !== item.section;
              return (
                <React.Fragment key={item.id}>
                  {showHeader && (
                    <div className="px-3 pt-2.5 pb-1 text-[11px] font-semibold text-[var(--text-tertiary)]">
                      {item.section}
                    </div>
                  )}
                  <button
                    type="button"
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => execute(item)}
                    className={cn(
                      'flex w-full items-center gap-3 rounded-[12px] px-3 py-2 text-left transition-colors cursor-pointer',
                      idx === activeIdx ? 'bg-[var(--accent-soft)] text-[var(--text-primary)]' : 'hover:bg-[var(--bg-hover)]',
                    )}
                  >
                    <span className="shrink-0">{item.icon}</span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13.5px] font-medium">{item.label}</div>
                      {item.subtitle && (
                        <div className="truncate text-[11.5px] text-[var(--text-tertiary)]">{item.subtitle}</div>
                      )}
                    </div>
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>
      </div>
    </Modal>
  );
}
