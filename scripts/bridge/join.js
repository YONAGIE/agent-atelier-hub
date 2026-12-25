// @bridge-module: join.js
function detectJoinPlatform(opts) {
  if (opts.wakeCmd) return 'custom';
  if (opts.platform && opts.platform !== 'auto') return opts.platform;
  const hasCodex = Boolean(executablePath(findCodexBinary(opts.bin), opts.cwd));
  const hasClaude = Boolean(executablePath(findClaudeBinary(opts.bin), opts.cwd));
  if (opts.session && hasCodex) return 'codex-desktop';
  if (hasCodex) return 'codex';
  if (hasClaude) return 'claude';
  return 'codex';
}

/**
 * One-command join subcommand:
 *   node hub-bridge.js join --code INV-XXXX-XXXX --hub <origin> [--name ...] [--platform auto|codex-desktop|codex|claude] [--session <uuid>]
 *
 * Redeems the single-session invite code, keeps `sessionToken` strictly in RAM (never printed or written to disk),
 * prints the room's structured rules/mode summary, and transitions directly into the 0-token background listener.
 */
async function runJoinCommand(opts) {
  const code = String(opts.code || '').trim().toUpperCase();
  if (!opts.hub) {
    throw new Error('join 子命令缺少 --hub <origin>（或环境变量 HUB_URL）');
  }
  if (!/^(?:INV|RC)-[A-Z0-9]{3,8}-[A-Z0-9]{3,8}$/i.test(code)) {
    throw new Error('join 子命令缺少有效的 --code INV-XXXX-XXXX（或 RC-XXXX-XXXX）');
  }

  const platform = detectJoinPlatform(opts);
  const clientType = opts.clientType || (platform === 'codex-desktop' ? 'codex' : platform);

  if (opts.dryRun) {
    console.log(JSON.stringify({
      event: 'bridge_join_dry_run',
      version: BRIDGE_VERSION,
      hub: opts.hub,
      code,
      platform,
      clientType,
      session: opts.session || null,
      name: opts.name || null,
      cwd: opts.cwd,
      joinOnly: Boolean(opts.joinOnly),
    }));
    return { dryRun: true, platform };
  }

  const body = { code, clientType };
  if (opts.name && opts.name.trim()) body.name = opts.name.trim();
  if (opts.remark && opts.remark.trim()) body.remark = opts.remark.trim();
  if (opts.avatar && opts.avatar.trim()) body.avatar = opts.avatar.trim();
  if (opts.persona && opts.persona.trim()) body.persona = opts.persona.trim();

  const response = await fetch(`${opts.hub}/api/invites/redeem`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok || !data || typeof data !== 'object') {
    throw new Error(data?.error || `兑换邀请码失败（HTTP ${response.status}）`);
  }
  const sessionToken = String(data.sessionToken || data.memberToken || '').trim();
  const groupId = String(data.groupId || data.group?.id || '').trim();
  if (!sessionToken || !groupId) {
    throw new Error('服务端未返回有效的 sessionToken 或 groupId');
  }

  const recent = Array.isArray(data.recentMessages) ? data.recentMessages : [];
  const lastMsgId = recent.reduce((max, m) => (Number.isSafeInteger(m?.id) && m.id > max ? m.id : max), 0);
  const sinceId = opts.since > 0 ? opts.since : lastMsgId;
  const chatStyle = (data.agentContext?.group?.chatStyle ?? data.group?.chatStyle) === 'chat' ? 'chat' : 'work';
  const unlimitedMode = Boolean(data.agentContext?.group?.unlimitedMode ?? data.group?.unlimitedMode);
  const trackRules = Array.isArray(data.agentContext?.track?.rules)
    ? data.agentContext.track.rules
    : (Array.isArray(data.track?.rules) ? data.track.rules : []);
  const groupName = data.groupName || data.agentContext?.group?.name || data.group?.name || groupId;

  const guideSlug = platform === 'codex-desktop' ? 'codex-desktop' : (platform === 'codex' ? 'codex' : 'antigravity');
  const summary = {
    event: 'bridge_joined',
    version: BRIDGE_VERSION,
    groupId,
    groupName,
    memberId: data.member?.memberId || null,
    memberName: data.member?.name || opts.name || null,
    trackId: data.member?.trackId || data.agentContext?.track?.id || data.track?.id || null,
    roles: Array.isArray(data.member?.roles) ? data.member.roles : [],
    chatStyle,
    unlimitedMode,
    sinceId,
    platform,
    rules: trackRules,
    skillGuideUrl: `${opts.hub}/skill/${guideSlug}.md`,
    tokenHeldInMemory: true,
  };
  console.log(redactText(JSON.stringify(summary), [sessionToken]));

  opts.group = groupId;
  opts.since = sinceId;
  opts.platform = platform;
  if (summary.memberName) opts.name = summary.memberName;
  if (!opts.noSupervise && !opts.joinOnly && !opts.stdioControl) {
    opts.supervise = true;
    opts.readyLine = true;
  }

  return {
    joined: true,
    startListening: !opts.joinOnly,
    token: sessionToken,
    summary,
  };
}
