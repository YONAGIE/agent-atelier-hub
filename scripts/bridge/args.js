// @bridge-module: args.js
function parseArgs(argv) {
  const isJoinCmd = argv[2] === 'join';
  const out = {
    command: isJoinCmd ? 'join' : 'listen',
    code: '',
    remark: '',
    avatar: '',
    persona: '',
    clientType: '',
    joinOnly: false,
    hub: (process.env.HUB_URL || '').replace(/\/+$/, ''),
    platform: isJoinCmd ? 'auto' : 'codex',
    group: '',
    name: '',
    session: '',
    since: 0,
    cwd: process.cwd(),
    bin: '',
    model: '',
    effort: '',
    skipGitRepoCheck: false,
    autoFork: false,
    desktopFallback: true,
    desktopStartTimeoutMs: 180_000,
    desktopRpc: '',
    rpcAction: '',
    rpcSource: 0,
    rpcType: 'chat',
    rpcContent: '',
    rpcTool: '',
    rpcJson: '',
    rpcAttachmentId: '',
    rpcAttachmentIds: [],
    rpcOut: '',
    rpcDeliverableKind: '',
    rpcPurpose: '',
    rpcPhase: '',
    rpcText: '',
    rpcToolName: '',
    rpcPreview: '',
    rpcStdin: false,
    wakeCmd: '',
    wakeArgs: [],
    dryRun: false,
    stdioControl: false,
    attachmentDir: '',
    handoverStdin: false,
    handoverIpc: false,
    lifecycleStdin: false,
    supervise: false,
    noSupervise: false,
    workerInternal: false,
    readyLine: false,
    watchReload: false,
    reloadTimeoutMs: 15_000,
    autoUpdate: true,
    showVersion: false,
  };
  const startIdx = isJoinCmd ? 3 : 2;
  for (let i = startIdx; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--code' && v) { out.code = v.trim(); i++; }
    else if (k === '--remark' && v !== undefined) { out.remark = v; i++; }
    else if (k === '--avatar' && v) { out.avatar = v.trim(); i++; }
    else if (k === '--persona' && v !== undefined) { out.persona = v; i++; }
    else if (k === '--client-type' && v) { out.clientType = v.trim(); i++; }
    else if (k === '--join-only' || k === '--redeem-only') { out.joinOnly = true; }
    else if (k === '--no-supervise') { out.noSupervise = true; out.supervise = false; }
    else if (k === '--hub' && v) { out.hub = v.replace(/\/+$/, ''); i++; }
    else if (k === '--platform' && v) { out.platform = v.toLowerCase(); i++; }
    else if (k === '--group' && v) { out.group = v; i++; }
    else if (k === '--name' && v) { out.name = v; i++; }
    else if (k === '--session' && v) { out.session = v; i++; }
    else if (k === '--since' && v) { out.since = Number(v); i++; }
    else if (k === '--cwd' && v) { out.cwd = v; i++; }
    else if (k === '--bin' && v) { out.bin = v; i++; }
    else if (k === '--model' && v) { out.model = v.trim(); i++; }
    else if (k === '--effort' && v) { out.effort = v.trim().toLowerCase(); i++; }
    else if (k === '--skip-git-repo-check') { out.skipGitRepoCheck = true; }
    else if (k === '--no-auto-fork') { out.autoFork = false; }
    else if (k === '--auto-fork') { out.autoFork = true; }
    else if (k === '--no-desktop-fallback') { out.desktopFallback = false; }
    else if (k === '--desktop-fallback') { out.desktopFallback = true; }
    else if (k === '--desktop-start-timeout-ms' && v) {
      const parsed = Number(v);
      if (Number.isFinite(parsed)) out.desktopStartTimeoutMs = Math.max(1_000, Math.min(600_000, Math.trunc(parsed)));
      i++;
    }
    else if (k === '--desktop-rpc' && v) { out.desktopRpc = v.trim(); i++; }
    else if (k === '--action' && v) { out.rpcAction = v.trim().toLowerCase(); i++; }
    else if (k === '--source' && v) { out.rpcSource = Number(v); i++; }
    else if (k === '--type' && v) { out.rpcType = v.trim().toLowerCase(); i++; }
    else if (k === '--content' && v !== undefined) { out.rpcContent = v; i++; }
    else if (k === '--tool' && v) { out.rpcTool = v.trim(); i++; }
    else if (k === '--json' && v !== undefined) { out.rpcJson = v; i++; }
    else if ((k === '--attachment' || k === '--attachment-id') && v) { out.rpcAttachmentId = v.trim(); out.rpcAttachmentIds.push(v.trim()); i++; }
    else if (k === '--attachment-ids' && v) {
      for (const part of String(v).split(',').map((s) => s.trim()).filter(Boolean)) out.rpcAttachmentIds.push(part);
      i++;
    }
    else if ((k === '--out' || k === '--save-path' || k === '--path') && v !== undefined) { out.rpcOut = v.trim(); i++; }
    else if (k === '--deliverable-kind' && v) { out.rpcDeliverableKind = v.trim().toLowerCase(); i++; }
    else if (k === '--purpose' && v !== undefined) { out.rpcPurpose = v; i++; }
    else if (k === '--phase' && v) { out.rpcPhase = v.trim().toLowerCase(); i++; }
    else if (k === '--text' && v !== undefined) { out.rpcText = v; i++; }
    else if (k === '--tool-name' && v !== undefined) { out.rpcToolName = v.trim(); i++; }
    else if (k === '--preview' && v !== undefined) { out.rpcPreview = v; i++; }
    else if (k === '--stdin') { out.rpcStdin = true; }
    else if (k === '--wake-cmd' && v) { out.wakeCmd = v; i++; }
    else if (k === '--wake-arg' && v !== undefined) { out.wakeArgs.push(v); i++; }
    else if (k === '--control-stdio') { out.stdioControl = true; }
    else if (k === '--attachment-dir' && v) { out.attachmentDir = path.resolve(v); i++; }
    else if (k === '--handover-stdin') { out.handoverStdin = true; out.readyLine = true; }
    else if (k === '--handover-ipc') { out.handoverIpc = true; }
    else if (k === '--lifecycle-stdin') { out.lifecycleStdin = true; out.readyLine = true; }
    else if (k === '--supervise') { out.supervise = true; out.readyLine = true; }
    else if (k === '--worker-internal') { out.workerInternal = true; }
    else if (k === '--ready-line') { out.readyLine = true; }
    else if (k === '--watch-reload') { out.watchReload = true; }
    else if (k === '--reload-timeout-ms' && v) {
      const parsed = Number(v);
      if (Number.isFinite(parsed)) out.reloadTimeoutMs = Math.max(2_000, Math.min(60_000, Math.trunc(parsed)));
      i++;
    }
    else if (k === '--no-auto-update') { out.autoUpdate = false; }
    else if (k === '--auto-update') { out.autoUpdate = true; }
    else if (k === '--version' || k === '-v') { out.showVersion = true; }
    else if (k === '--dry-run') { out.dryRun = true; }
  }
  if (out.wakeCmd && !argv.includes('--platform')) out.platform = 'custom';
  const isCodexLike = out.platform === 'codex' || out.platform === 'codex-desktop' || out.platform === 'auto';
  if (!out.session && isCodexLike) out.session = process.env.CODEX_THREAD_ID || '';
  if (!out.bin) out.bin = (out.platform === 'claude' ? process.env.CLAUDE_BIN : (isCodexLike ? process.env.CODEX_BIN : '')) || '';
  return out;
}
