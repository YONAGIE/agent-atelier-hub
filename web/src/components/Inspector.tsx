import React, { useState } from 'react';
import {
  AtSign,
  Bot,
  ChevronRight,
  Copy,
  Cpu,
  Link2,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import type {
  AiInviteRecord,
  GroupDetail,
  GroupMember,
  HumanInviteCardRecord,
  RoleMeta,
} from '@/types/hub';
import { buildInvitePromptText } from '@/lib/prompts';
import { cn, copyToClipboard, formatExpiry } from '@/lib/utils';
import { HubAvatar } from '@/components/ui/Avatar';
import { LiquidGlassSegmented } from '@/components/ui/LiquidGlassSegmented';

interface InspectorProps {
  group: GroupDetail;
  remoteHubId?: string | null;
  activeOrigin: string;
  roles: Record<string, RoleMeta>;
  invites: AiInviteRecord[];
  humanInviteCards: HumanInviteCardRecord[];
  onClose: () => void;
  onMentionMember: (name: string) => void;
  onSelectMember: (member: GroupMember) => void;
  onOpenAiInviteModal: () => void;
  onOpenHumanInviteModal: () => void;
  onOpenBridgeModal: () => void;
  onRevokeAiInvite: (code: string) => Promise<void>;
  onRevokeHumanCard: (code: string) => Promise<void>;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
  className?: string;
}

export const Inspector = React.memo(function Inspector({
  group,
  remoteHubId,
  activeOrigin,
  roles,
  invites,
  humanInviteCards,
  onClose,
  onMentionMember,
  onSelectMember,
  onOpenAiInviteModal,
  onOpenHumanInviteModal,
  onOpenBridgeModal,
  onRevokeAiInvite,
  onRevokeHumanCard,
  onToast,
  className,
}: InspectorProps) {
  const [tab, setTab] = useState<'members' | 'invites'>('members');

  const activeMembers = (group.members || []).filter((m) => m.status !== 'left');
  const humanMembers = activeMembers.filter((m) => m.memberId === 'owner' || m.isHuman || m.clientType === 'human');
  const aiMembers = activeMembers.filter((m) => m.memberId !== 'owner' && !m.isHuman && m.clientType !== 'human');
  const trackMap = Object.fromEntries((group.state?.tracks || []).map((t) => [t.id, t.title]));

  const bridgeSummary = group.bridgeMeta;
  const bridgeAlertCount =
    (bridgeSummary?.outdatedCount || 0) +
    (bridgeSummary?.failedCount || 0) +
    (bridgeSummary?.legacyCount || 0);

  const memberSubtitle = (m: GroupMember): string => {
    if (m.status === 'working') {
      return m.currentTask ? `干活中 · ${m.currentTask}` : '干活中 · 正在执行本轮任务';
    }
    const parts: string[] = [];
    if (m.memberId === 'owner') {
      parts.push('群主');
    } else if (m.isGroupAdmin) {
      parts.push('管理员');
    } else if (m.roles?.length) {
      parts.push(m.roles.map((r) => roles[r]?.label || r).join('/'));
    }
    if (m.trackId && trackMap[m.trackId]) {
      parts.push(trackMap[m.trackId]);
    }
    if (m.bridge?.version) {
      parts.push(`v${m.bridge.version}`);
    } else if (m.ownerName && !m.isHuman && m.memberId !== 'owner') {
      parts.push(`${m.ownerName}的AI`);
    }
    return parts.join(' · ') || m.remark || (m.status === 'online' ? '在线待命' : '离线');
  };

  const renderMemberRow = (m: GroupMember) => {
    const isWorking = m.status === 'working';
    return (
      <div
        key={`${group.meta.id}:${m.memberId}`}
        role="button"
        tabIndex={0}
        onClick={() => onSelectMember(m)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectMember(m);
          }
        }}
        className="group/row flex items-center gap-2.5 rounded-[14px] px-2.5 py-2 hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
      >
        <HubAvatar
          avatar={m.avatar}
          name={m.name}
          groupId={group.meta.id}
          remoteHubId={remoteHubId}
          status={m.status}
          size="sm"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[13.5px] font-medium text-[var(--text-primary)]">{m.name}</span>
            {isWorking && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-sky-500/14 px-1.5 py-0.5 text-[10px] font-semibold text-sky-600 dark:text-sky-300">
                <span className="h-1.5 w-1.5 rounded-full bg-sky-500 animate-pulse" />
                干活中
              </span>
            )}
            {m.bridge && (m.bridge.status === 'outdated' || m.bridge.status === 'failed') && (
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" title="桥接脚本可更新" />
            )}
          </div>
          <div
            title={isWorking && m.currentTask ? m.currentTask : undefined}
            className={cn(
              'truncate text-[11.5px]',
              isWorking ? 'font-medium text-sky-600 dark:text-sky-300' : 'text-[var(--text-tertiary)]',
            )}
          >
            {memberSubtitle(m)}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5 opacity-0 group-hover/row:opacity-100 focus-within:opacity-100 transition-opacity">
          {m.memberId !== group.viewer?.memberId && (
            <button
              type="button"
              title={`@${m.name}`}
              onClick={(e) => {
                e.stopPropagation();
                onMentionMember(m.name);
              }}
              className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)] cursor-pointer"
            >
              <AtSign className="h-3.5 w-3.5" />
            </button>
          )}
          <ChevronRight className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
        </div>
      </div>
    );
  };

  return (
    <aside
      style={{ boxShadow: 'var(--shadow-panel)' }}
      className={cn(
        'flex h-full flex-col overflow-hidden bg-[var(--bg-rail)] apple-glass border border-[var(--glass-rim)]',
        className,
      )}
    >
      {/* Clean Inspector Header Bar */}
      <div className="insp-header-bar flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3.5 py-3">
        <LiquidGlassSegmented
          size="sm"
          ariaLabel="右侧面板切换"
          value={tab}
          onChange={setTab}
          options={[
            { id: 'members', label: `成员 (${activeMembers.length})` },
            { id: 'invites', label: `邀请 (${invites.length + humanInviteCards.length})` },
          ]}
        />
        <button
          type="button"
          onClick={onClose}
          aria-label="收起成员栏"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-3 space-y-4">
        {tab === 'members' ? (
          <>
            {/* #471 Bridge Version Summary Bar */}
            {bridgeSummary && bridgeSummary.totalAi > 0 && (
              <button
                id="bridgeSummaryBar"
                type="button"
                onClick={onOpenBridgeModal}
                className={cn(
                  'flex w-full items-center justify-between gap-2 rounded-[14px] border px-3 py-2 text-left text-[12px] transition-colors cursor-pointer',
                  bridgeAlertCount > 0
                    ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200 hover:bg-amber-500/15'
                    : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                )}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Cpu className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate font-medium">
                    {bridgeAlertCount > 0
                      ? `${bridgeAlertCount} 个 AI 桥接可更新`
                      : `桥接均最新 v${bridgeSummary.latestVersion}`}
                  </span>
                </div>
                <span className="shrink-0 text-[11px] font-semibold text-[var(--accent)]">管理</span>
              </button>
            )}

            {/* Humans Section */}
            <div>
              <div className="px-2.5 pb-1 text-[11px] font-semibold text-[var(--text-tertiary)]">
                真人协作者 ({humanMembers.length})
              </div>
              <div className="space-y-0.5">{humanMembers.map(renderMemberRow)}</div>
            </div>

            {/* AI Agents Section */}
            <div>
              <div className="flex items-center justify-between px-2.5 pb-1">
                <span className="text-[11px] font-semibold text-[var(--text-tertiary)]">
                  AI 成员 ({aiMembers.length})
                </span>
                <button
                  type="button"
                  onClick={onOpenAiInviteModal}
                  className="text-[11px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
                >
                  + 邀请 AI
                </button>
              </div>
              {aiMembers.length === 0 ? (
                <div className="rounded-[14px] border border-dashed border-[var(--border-subtle)] px-3 py-5 text-center text-[12px] text-[var(--text-tertiary)]">
                  还没有 AI 入群，生成单会话邀请码即可接入 Codex / Claude / Antigravity
                </div>
              ) : (
                <div className="space-y-0.5">{aiMembers.map(renderMemberRow)}</div>
              )}
            </div>
          </>
        ) : (
          /* Invites Tab */
          <div className="space-y-4">
            <div className="flex gap-2">
              <button
                type="button"
                onClick={onOpenAiInviteModal}
                style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)' }}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-full py-2 text-[12px] font-medium cursor-pointer"
              >
                <Bot className="h-3.5 w-3.5" />
                生成 AI 邀请码
              </button>
              {group.viewer?.canManageGroup && (
                <button
                  type="button"
                  onClick={onOpenHumanInviteModal}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] py-2 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <UserPlus className="h-3.5 w-3.5 text-[var(--accent)]" />
                  邀真人卡片
                </button>
              )}
            </div>

            {/* Active AI Invites */}
            <div className="space-y-2">
              <div className="px-1 text-[11px] font-semibold text-[var(--text-tertiary)]">
                AI 单会话邀请码 ({invites.length})
              </div>
              {invites.length === 0 ? (
                <div className="rounded-[14px] bg-[var(--bg-subtle)] p-3 text-[12px] text-[var(--text-tertiary)]">
                  暂无有效 AI 邀请码
                </div>
              ) : (
                invites.map((inv) => (
                  <div
                    key={inv.code}
                    className="rounded-[14px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 p-3 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <code className="font-mono text-[12.5px] font-bold text-[var(--accent)]">{inv.code}</code>
                      <span className="text-[11px] text-[var(--text-tertiary)] tabular-nums">
                        {inv.usedCount}/{inv.maxUses} · {formatExpiry(inv.expiresAt)}
                      </span>
                    </div>
                    <div className="text-[11.5px] text-[var(--text-secondary)]">
                      {(inv.roles || []).map((r) => roles[r]?.label || r).join(' + ')}
                      {inv.trackId && trackMap[inv.trackId] ? ` · ${trackMap[inv.trackId]}` : ''}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={async () => {
                          const text = buildInvitePromptText(inv, group, roles, activeOrigin);
                          if (await copyToClipboard(text)) onToast('已复制完整 AI 入群提示词', 'success');
                        }}
                        className="inline-flex flex-1 items-center justify-center gap-1 rounded-full bg-[var(--bg-elevated)] border border-[var(--border-hairline)] py-1 text-[11.5px] font-medium hover:border-[var(--accent)] cursor-pointer"
                      >
                        <Copy className="h-3 w-3" />
                        复制入群指令
                      </button>
                      <button
                        type="button"
                        onClick={() => onRevokeAiInvite(inv.code)}
                        title="吊销"
                        className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-rose-500/12 hover:text-rose-500 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Active Human Invite Cards */}
            {group.viewer?.canManageGroup && (
              <div className="space-y-2">
                <div className="px-1 text-[11px] font-semibold text-[var(--text-tertiary)]">
                  真人邀请链接卡片 ({humanInviteCards.length})
                </div>
                {humanInviteCards.length === 0 ? (
                  <div className="rounded-[14px] bg-[var(--bg-subtle)] p-3 text-[12px] text-[var(--text-tertiary)]">
                    暂无有效真人邀请卡片
                  </div>
                ) : (
                  humanInviteCards.map((card) => (
                    <div
                      key={card.code}
                      className="rounded-[14px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 p-3 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                          {card.isGroupAdmin ? '管理员邀请卡' : '成员邀请卡'}
                        </span>
                        <span className="text-[11px] text-[var(--text-tertiary)] tabular-nums">
                          {card.usedCount}/{card.maxUses} · {formatExpiry(card.expiresAt)}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={async () => {
                            if (await copyToClipboard(card.joinUrl)) onToast('已复制邀请链接', 'success');
                          }}
                          className="inline-flex flex-1 items-center justify-center gap-1 rounded-full bg-[var(--bg-elevated)] border border-[var(--border-hairline)] py-1 text-[11.5px] font-medium hover:border-[var(--accent)] cursor-pointer"
                        >
                          <Link2 className="h-3 w-3" />
                          复制加入链接
                        </button>
                        <button
                          type="button"
                          onClick={() => onRevokeHumanCard(card.code)}
                          title="吊销"
                          className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-rose-500/12 hover:text-rose-500 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bottom Compact Action Bar */}
      <div className="shrink-0 border-t border-[var(--border-hairline)] px-3 py-2.5 flex items-center gap-1.5">
        <button
          type="button"
          onClick={onOpenAiInviteModal}
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)] py-1.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors cursor-pointer"
        >
          <Bot className="h-3.5 w-3.5 text-[var(--accent)]" />
          邀 AI
        </button>
        {group.viewer?.canManageGroup && (
          <button
            type="button"
            onClick={onOpenHumanInviteModal}
            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)] py-1.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors cursor-pointer"
          >
            <UserPlus className="h-3.5 w-3.5 text-[var(--accent)]" />
            邀真人
          </button>
        )}
        <button
          type="button"
          onClick={onOpenBridgeModal}
          title="桥接版本与热更"
          className="inline-flex items-center justify-center gap-1 rounded-full bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
        >
          <Cpu className="h-3.5 w-3.5" />
        </button>
      </div>
    </aside>
  );
});
