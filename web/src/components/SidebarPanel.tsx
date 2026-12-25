import type React from 'react';
import type { AuthMeResponse, GroupSummary } from '@/types/hub';
import { cn } from '@/lib/utils';
import { Sidebar } from '@/components/Sidebar';

export function SidebarPanel({
  authMeta,
  groups,
  activeGroupKey,
  searchQuery,
  isDesktopMd,
  open,
  width,
  mobileView,
  syncHasConflict,
  onSearchChange,
  onSelectGroup,
  onCreateGroup,
  onOpenSettings,
  onStartResize,
}: {
  authMeta: AuthMeResponse;
  groups: GroupSummary[];
  activeGroupKey: string | null;
  searchQuery: string;
  isDesktopMd: boolean;
  open: boolean;
  width: number;
  mobileView: 'list' | 'chat';
  syncHasConflict: boolean;
  onSearchChange: (q: string) => void;
  onSelectGroup: (g: GroupSummary) => Promise<void>;
  onCreateGroup: () => void;
  onOpenSettings: () => void;
  onStartResize: (e: React.PointerEvent<HTMLDivElement>) => void;
}) {
  if (isDesktopMd) {
    return (
      <>
        <div
          style={{ width: open ? width : 0 }}
          className={cn(
            'shrink-0 h-full transition-[width,opacity] duration-200 overflow-hidden',
            !open && 'opacity-0 pointer-events-none',
          )}
        >
          <Sidebar
            authMeta={authMeta}
            groups={groups}
            activeGroupKey={activeGroupKey}
            searchQuery={searchQuery}
            onSearchChange={onSearchChange}
            onSelectGroup={onSelectGroup}
            onCreateGroup={onCreateGroup}
            onOpenSettings={onOpenSettings}
            syncHasConflict={syncHasConflict}
            className="rounded-[22px]"
          />
        </div>
        {open && (
          <div
            id="leftSplitter"
            role="separator"
            aria-orientation="vertical"
            onPointerDown={onStartResize}
            className="flex w-[10px] shrink-0 cursor-col-resize items-center justify-center group"
          >
            <div className="h-10 w-[3px] rounded-full bg-transparent group-hover:bg-[var(--accent)]/45 transition-colors" />
          </div>
        )}
      </>
    );
  }

  return (
    <div
      className={cn(
        'absolute inset-0 z-10 h-full w-full transition-opacity duration-200',
        mobileView === 'chat' ? 'opacity-0 invisible pointer-events-none' : 'opacity-100 visible',
      )}
    >
      <Sidebar
        authMeta={authMeta}
        groups={groups}
        activeGroupKey={activeGroupKey}
        searchQuery={searchQuery}
        onSearchChange={onSearchChange}
        onSelectGroup={onSelectGroup}
        onCreateGroup={onCreateGroup}
        onOpenSettings={onOpenSettings}
        syncHasConflict={syncHasConflict}
        className="rounded-none border-0"
      />
    </div>
  );
}
