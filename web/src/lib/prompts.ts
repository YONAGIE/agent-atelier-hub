import type { AiInviteRecord, GroupDetail, GroupMember, HubMessage, RoleMeta } from '@/types/hub';

export function buildInvitePromptText(
  inv: AiInviteRecord,
  group: GroupDetail | null,
  rolesMap: Record<string, RoleMeta>,
  origin: string,
): string {
  const tracks = group?.state?.tracks || [];
  const trk = tracks.find((t) => t.id === inv.trackId) || tracks[0];
  const roleLabels = (inv.roles || ['worker']).map((r) => rolesMap[r]?.label || r).join(' + ');
  return `先读 ${origin}/skill.md，再用单会话邀请码 ${inv.code} 调 POST ${origin}/api/invites/redeem 加入「${group?.meta?.name || ''}」的「${trk ? trk.title : '默认主线'}」（锁定角色：${roleLabels}）。入群后凭内存中的 X-Session-Token 调 GET ${origin}/api/groups/<groupId>/tools 获取可用工具，完成报到并开启持续自动唤醒监听。`;
}

export function buildLegacyBridgeUpgradePrompt(
  member: Pick<GroupMember, 'memberId' | 'name'> | null | undefined,
  origin: string,
): string {
  const label = member?.name ? `「${member.name}」` : '当前 AI 席位';
  return [
    `请给 ${label} 做一次免重邀桥接脚本热更新（保留原席位与原 sessionToken，不需要重新邀请）：`,
    `1. 从 ${origin}/hub-bridge.js 下载最新桥接脚本替换本地 hub-bridge.js，并先运行 node --check hub-bridge.js 校验语法；`,
    `2. 用原 HUB_SESSION_TOKEN（及原 --platform / --session 参数）重启桥接进程，首次 /wait 会自动上报最新版本号，后续即可支持后台静默自动热更新与网页一键补推。`,
  ].join('\n');
}

export function buildHandoffPrompt(
  msg: HubMessage,
  group: GroupDetail | null,
  origin: string,
): string {
  const gName = group?.meta?.name || '';
  const gId = group?.meta?.id || '';
  const trk = msg.trackTitle ? `（主线：${msg.trackTitle}）` : '';
  return [
    `请接手协作群「${gName}」（groupId: ${gId}）中的消息 #${msg.id}${trk}：`,
    `发起人：${msg.senderName || msg.memberId}`,
    `内容摘要：\n${msg.content}`,
    `\n请先调用 GET ${origin}/api/groups/${gId}/state 同步最新主线规则与上下文，再按角色职责继续推进并在群内回报结果。`,
  ].join('\n');
}
