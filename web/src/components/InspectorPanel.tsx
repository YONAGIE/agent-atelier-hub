import type React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import type {
  AiInviteRecord,
  GroupDetail,
  GroupMember,
  HumanInviteCardRecord,
  RoleMeta,
} from '@/types/hub';
import { APPLE_EASE, cn } from '@/lib/utils';
import { Inspector } from '@/components/Inspector';
import type { PushToastFn } from '@/features/mentions/useMentionAlerts';

export function InspectorPanel({
  group,
  isDesktopLg,
  open,
  width,
  activeOrigin,
  roles,
  invites,
  humanInviteCards,
  onClose,
  onStartResize,
  onMentionMember,
  onSelectMember,
  onOpenAiInvite,
  onOpenHumanInvite,
  onOpenBridge,
  onRevokeAiInvite,
  onRevokeHumanCard,
  onToast,
}: {
  group: GroupDetail | null;
  isDesktopLg: boolean;
  open: boolean;
  width: number;
  activeOrigin: string;
  roles: Record<string, RoleMeta>;
  invites: AiInviteRecord[];
  humanInviteCards: HumanInviteCardRecord[];
  onClose: () => void;
  onStartResize: (e: React.PointerEvent<HTMLDivElement>) => void;
  onMentionMember: (name: string) => void;
  onSelectMember: (m: GroupMember) => void;
  onOpenAiInvite: () => void;
  onOpenHumanInvite: () => void;
  onOpenBridge: () => void;
  onRevokeAiInvite: (code: string) => Promise<void>;
  onRevokeHumanCard: (code: string) => Promise<void>;
  onToast: PushToastFn;
}) {
  if (!group) return null;

  if (isDesktopLg) {
    return (
      <>
        {open && (
          <div
            id="rightSplitter"
            role="separator"
            aria-orientation="vertical"
            onPointerDown={onStartResize}
            className="flex w-[10px] shrink-0 cursor-col-resize items-center justify-center group"
          >
            <div className="h-10 w-[3px] rounded-full bg-transparent group-hover:bg-[var(--accent)]/45 transition-colors" />
          </div>
        )}
        <div
          style={{ width: open ? width : 0 }}
          className={cn(
            'shrink-0 h-full transition-[width,opacity] duration-200 overflow-hidden',
            !open && 'opacity-0 pointer-events-none',
          )}
        >
          <Inspector
            group={group}
            activeOrigin={activeOrigin}
            roles={roles}
            invites={invites}
            humanInviteCards={humanInviteCards}
            onClose={onClose}
            onMentionMember={onMentionMember}
            onSelectMember={onSelectMember}
            onOpenAiInviteModal={onOpenAiInvite}
            onOpenHumanInviteModal={onOpenHumanInvite}
            onOpenBridgeModal={onOpenBridge}
            onRevokeAiInvite={onRevokeAiInvite}
            onRevokeHumanCard={onRevokeHumanCard}
            onToast={onToast}
            className="rounded-[22px]"
          />
        </div>
      </>
    );
  }

  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-40 flex justify-end">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="fixed inset-0 bg-black/30 backdrop-blur-[2px]"
          />
          <motion.div
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ duration: 0.24, ease: APPLE_EASE }}
            className="relative z-10 h-full w-[86vw] max-w-[330px]"
          >
            <Inspector
              group={group}
              activeOrigin={activeOrigin}
              roles={roles}
              invites={invites}
              humanInviteCards={humanInviteCards}
              onClose={onClose}
              onMentionMember={(n) => {
                onClose();
                onMentionMember(n);
              }}
              onSelectMember={(m) => {
                onClose();
                onSelectMember(m);
              }}
              onOpenAiInviteModal={() => {
                onClose();
                onOpenAiInvite();
              }}
              onOpenHumanInviteModal={() => {
                onClose();
                onOpenHumanInvite();
              }}
              onOpenBridgeModal={() => {
                onClose();
                onOpenBridge();
              }}
              onRevokeAiInvite={onRevokeAiInvite}
              onRevokeHumanCard={onRevokeHumanCard}
              onToast={onToast}
              className="rounded-l-[22px] rounded-r-none"
            />
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
