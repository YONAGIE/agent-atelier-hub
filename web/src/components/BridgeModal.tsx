import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Cpu,
  DownloadCloud,
  RefreshCw,
} from 'lucide-react';
import type { BridgePanelData, GroupDetail } from '@/types/hub';
import { api } from '@/api/client';
import { buildLegacyBridgeUpgradePrompt } from '@/lib/prompts';
import { cn, copyToClipboard } from '@/lib/utils';
import { Modal } from '@/components/ui/Dialog';
import { HubAvatar } from '@/components/ui/Avatar';

interface BridgeModalProps {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  group: GroupDetail | null;
  remoteHubId?: string | null;
  activeOrigin: string;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  up_to_date: { label: '最新', cls: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-300' },
  outdated: { label: '可更新', cls: 'bg-amber-500/14 text-amber-700 dark:text-amber-300' },
  updating: { label: '热更中…', cls: 'bg-sky-500/14 text-sky-600 dark:text-sky-300' },
  queued: { label: '已排队补推', cls: 'bg-sky-500/14 text-sky-600 dark:text-sky-300' },
  failed: { label: '更新失败', cls: 'bg-rose-500/14 text-rose-600 dark:text-rose-300' },
  legacy: { label: '旧版/直连', cls: 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]' },
  unknown: { label: '待上报', cls: 'bg-[var(--bg-subtle)] text-[var(--text-tertiary)]' },
};

export function BridgeModal({
  open,
  onOpenChange,
  group,
  remoteHubId,
  activeOrigin,
  onToast,
}: BridgeModalProps) {
  const [data, setData] = useState<BridgePanelData | null>(null);
  const [loading, setLoading] = useState(false);
  const [pushingId, setPushingId] = useState<string | null>(null);

  const loadBridgeVersions = useCallback(async () => {
    if (!group) return;
    setLoading(true);
    try {
      const res = await api.getBridgePanel(group.meta.id, remoteHubId);
      setData(res);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '加载桥接状态失败', 'error');
    } finally {
      setLoading(false);
    }
  }, [group, remoteHubId, onToast]);

  useEffect(() => {
    if (open && group) {
      loadBridgeVersions();
    }
  }, [open, group, loadBridgeVersions]);

  const pushBulkBridgeUpdates = async (mode: 'outdated_or_failed' | 'all') => {
    if (!group) return;
    setPushingId('__bulk__');
    try {
      const res = await api.pushBulkBridgeUpdates(group.meta.id, { mode, force: true }, remoteHubId);
      const count = res.pushed?.length || 0;
      const legacy = res.skippedLegacy?.length || 0;
      onToast(
        count > 0
          ? `已向 ${count} 个 AI 节点下发免重邀静默热更新${legacy ? `（${legacy} 个旧版需复制升级指令）` : ''}`
          : legacy > 0
            ? `无可远程补推节点（${legacy} 个为旧版桥接，请复制升级指令）`
            : '所有可推送节点均已为最新版本',
        count > 0 ? 'success' : 'info',
      );
      await loadBridgeVersions();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '批量补推失败', 'error');
    } finally {
      setPushingId(null);
    }
  };

  const pushSingleBridgeUpdate = async (memberId: string, name: string) => {
    if (!group) return;
    setPushingId(memberId);
    try {
      const res = await api.pushSingleBridgeUpdate(group.meta.id, memberId, { force: true }, remoteHubId);
      if (res.legacy) {
        onToast(res.message || '旧版桥接请复制升级指令', 'info');
      } else {
        onToast(`已向「${name}」下发桥接热更新 v${res.latestVersion}`, 'success');
      }
      await loadBridgeVersions();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '下发补推失败', 'error');
    } finally {
      setPushingId(null);
    }
  };

  const copyLegacyBridgeUpgrade = async (member: { memberId: string; name: string }) => {
    const prompt = buildLegacyBridgeUpgradePrompt(member, activeOrigin);
    if (await copyToClipboard(prompt)) {
      onToast(`已复制「${member.name}」的免重邀升级指令`, 'success');
    }
  };

  const memberAvatarMap = Object.fromEntries((group?.members || []).map((m) => [m.memberId, m.avatar]));

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="桥接版本与免重邀静默热更新"
      description="新版 hub-bridge.js 在空闲间隙自动静默校验并热更新，不中断当前任务；也可在此手动补推。"
      maxWidthClass="max-w-[660px]"
    >
      <div className="p-5 space-y-4">
        {/* Top Summary Strip */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/65 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <Cpu className="h-5 w-5 text-[var(--accent)]" />
            <div>
              <div className="text-[13.5px] font-semibold">
                服务端最新桥接：<code className="font-mono text-[var(--accent)]">v{data?.latestVersion || '2.4.0'}</code>
              </div>
              {data?.summary && (
                <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)] tabular-nums">
                  共 {data.summary.totalAi} 个 AI · 最新 {data.summary.upToDateCount} · 可更新 {data.summary.outdatedCount} · 异常 {data.summary.failedCount} · 旧版 {data.summary.legacyCount}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={loading}
              onClick={loadBridgeVersions}
              className="flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] cursor-pointer"
              title="刷新"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
            </button>
            <button
              type="button"
              disabled={pushingId !== null || !data?.members?.length}
              onClick={() => pushBulkBridgeUpdates('outdated_or_failed')}
              style={{ background: 'var(--cta-bg)', color: 'var(--cta-text)' }}
              className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12px] font-medium cursor-pointer disabled:opacity-45"
            >
              <DownloadCloud className="h-3.5 w-3.5" />
              {pushingId === '__bulk__' ? '下发中…' : '一键补推落后/异常节点'}
            </button>
          </div>
        </div>

        {/* AI Nodes List */}
        {loading && !data ? (
          <div className="py-10 text-center text-[13px] text-[var(--text-tertiary)]">正在查询桥接版本…</div>
        ) : !data?.members?.length ? (
          <div className="rounded-[16px] bg-[var(--bg-subtle)] py-10 text-center text-[13px] text-[var(--text-tertiary)]">
            当前群组尚无 AI 成员
          </div>
        ) : (
          <div className="space-y-2">
            {data.members.map((m) => {
              const b = m.bridge;
              const badge = STATUS_BADGE[b?.status || 'unknown'] || STATUS_BADGE.unknown;
              return (
                <div
                  key={m.memberId}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/45 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <HubAvatar
                      avatar={memberAvatarMap[m.memberId]}
                      name={m.name}
                      groupId={group?.meta.id}
                      remoteHubId={remoteHubId}
                      status={m.status}
                      size="sm"
                    />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">{m.name}</span>
                        <span className={cn('rounded-full px-2 py-0.5 text-[10.5px] font-semibold', badge.cls)}>
                          {badge.label}
                        </span>
                        {b?.version && (
                          <code className="font-mono text-[11px] text-[var(--text-secondary)]">v{b.version}</code>
                        )}
                      </div>
                      <div className="mt-0.5 text-[11.5px] text-[var(--text-tertiary)]">
                        {b?.lastError ? (
                          <span className="inline-flex items-center gap-1 text-rose-500">
                            <AlertTriangle className="h-3 w-3" />
                            {b.lastError}
                          </span>
                        ) : b?.status === 'up_to_date' ? (
                          <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2 className="h-3 w-3" />
                            已同步至最新桥接协议
                          </span>
                        ) : m.ownerName ? (
                          `归属：${m.ownerName}`
                        ) : (
                          '支持空闲热更新与原席位无缝交接'
                        )}
                      </div>
                    </div>
                  </div>

                  {m.canPush && (
                    <div className="shrink-0">
                      {b?.canRemotePush ? (
                        <button
                          type="button"
                          disabled={pushingId !== null}
                          onClick={() => pushSingleBridgeUpdate(m.memberId, m.name)}
                          className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-[12px] font-medium hover:border-[var(--accent)] hover:text-[var(--accent)] cursor-pointer disabled:opacity-50"
                        >
                          <DownloadCloud className="h-3.5 w-3.5" />
                          {pushingId === m.memberId ? '推送中…' : '补推热更'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => copyLegacyBridgeUpgrade(m)}
                          className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-[12px] font-medium hover:border-[var(--accent)] cursor-pointer"
                        >
                          <Copy className="h-3.5 w-3.5" />
                          复制升级指令
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
