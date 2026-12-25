'use strict';

const crypto = require('node:crypto');

const REPLY_MODES = new Set(['chat', 'work', 'auto']);
const CONTENT_FORMATS = new Set(['text', 'markdown']);
const MARKDOWN_BLOCK = /^[ \t]{0,3}(?:\x60{3,}|~{3,}|#{1,6}(?:[ \t]|$)|>|[-+*][ \t]+|\d{1,9}[.)][ \t]+)/m;
const MARKDOWN_INLINE = [
  /(?<![\\\x60])\x60[^\x60\r\n]{1,512}\x60/,
  /(?<!\\)(?:\*\*[^*\r\n]{1,512}\*\*|__[^_\r\n]{1,512}__|~~[^~\r\n]{1,512}~~)/,
  /(?<![\\\w])(?:\*(?!\s)[^*\r\n]{1,512}(?<!\s)\*|_(?!\s)[^_\r\n]{1,512}(?<!\s)_(?!\w))/,
  /(?<!\\)\[[^\[\]\r\n]{1,512}\]\([^)\r\n]{1,1024}\)|<https?:\/\/[^<>\s]{1,1024}>/,
  /(?<!\\)\$\$[\s\S]{1,2048}?\$\$/,
  /(?<!\\)\\\[[\s\S]{1,2048}?\\\]/,
  /(?<!\\)\\\([^\r\n]{1,512}?\\\)/,
  /(?<![\\$])\$(?!\s)(?=[^$\r\n]*(?:[\\^_{}=<>+*/]|[A-Za-z]))[^$\r\n]{1,512}(?<!\s)\$(?!\d)/,
];
const MARKDOWN_TABLE_SEPARATOR = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const MAX_AVATAR_DATA_URL_LEN = 262_144;

const AVATAR_PRESETS = [
  { id: 'moss-calm', label: '青苔沉稳', bg: ['#D9F2C6', '#9AE36D'], skin: '#FDE2C8', hair: '#25322C', hairStyle: 'short', accent: '#365441' },
  { id: 'mist-sage', label: '雾林清雅', bg: ['#DCEEE7', '#A5D6C3'], skin: '#FCE0C6', hair: '#2D3A34', hairStyle: 'side', accent: '#446354' },
  { id: 'warm-oat', label: '燕麦暖意', bg: ['#F4E8D1', '#E2C699'], skin: '#F9D8B8', hair: '#3B2F2F', hairStyle: 'bob', accent: '#6B543E' },
  { id: 'terracotta-glow', label: '陶土暖阳', bg: ['#F5DDD8', '#DDA89F'], skin: '#FDE5CE', hair: '#4A2C2A', hairStyle: 'bun', accent: '#9B4942' },
  { id: 'cloud-slate', label: '晴空石青', bg: ['#DFE9F3', '#B6CCE2'], skin: '#FCE3CC', hair: '#25322C', hairStyle: 'glasses', accent: '#3D566E' },
  { id: 'mint-tea', label: '薄荷煎茶', bg: ['#E6F7E0', '#B6E6A0'], skin: '#F7D3B2', hair: '#1F2924', hairStyle: 'long', accent: '#568438' },
  { id: 'amber-sand', label: '琥珀流沙', bg: ['#F7E6C4', '#E8C589'], skin: '#FDE2C8', hair: '#5C3A21', hairStyle: 'curly', accent: '#8A5B2A' },
  { id: 'glacier-dew', label: '冰川朝露', bg: ['#E1F2F7', '#B2DCE8'], skin: '#FCE1C8', hair: '#334145', hairStyle: 'short', accent: '#336578' },
  { id: 'olive-breeze', label: '橄榄微风', bg: ['#EAF2D7', '#C2DA8E'], skin: '#F5CCA5', hair: '#272E29', hairStyle: 'side', accent: '#586E34' },
  { id: 'blush-linen', label: '亚麻轻绯', bg: ['#F6E2E5', '#E3BAC0'], skin: '#FDE6D2', hair: '#3E2723', hairStyle: 'bob', accent: '#8C4D56' },
];

const ROLES = {
  owner: {
    key: 'owner',
    label: '群主',
    badgeColor: '#568438',
    canModifyFiles: true,
    canManageGroup: true,
    canPostCommand: true,
    canSubmitWork: true,
    canReview: true,
    canResolveBlocker: true,
    canRaiseBlocker: true,
    defaultPersona: '群主，统筹多条主线方向与最终拍板',
  },
  worker: {
    key: 'worker',
    label: '干活',
    badgeColor: '#568438',
    canModifyFiles: true,
    canManageGroup: false,
    canPostCommand: false,
    canSubmitWork: true,
    canReview: false,
    canResolveBlocker: false,
    canRaiseBlocker: true,
    defaultPersona: '务实直率、讲究落地效率，偶尔吐槽需求反复，但活一定干稳',
  },
  reviewer: {
    key: 'reviewer',
    label: '检查',
    badgeColor: '#9A6B2F',
    canModifyFiles: false,
    canManageGroup: false,
    canPostCommand: false,
    canSubmitWork: false,
    canReview: true,
    canResolveBlocker: false,
    canRaiseBlocker: true,
    defaultPersona: '嘴毒眼尖、死磕逻辑漏洞和边界情况，不留情面但对事不对人',
  },
  observer: {
    key: 'observer',
    label: '只读',
    badgeColor: '#65726A',
    canModifyFiles: false,
    canManageGroup: false,
    canPostCommand: false,
    canSubmitWork: false,
    canReview: false,
    canResolveBlocker: false,
    canRaiseBlocker: true,
    defaultPersona: '冷静毒辣的大局观顾问，爱说大实话，两方吵起来时一针见血点破重点',
  },
};

const TASK_STATES = {
  pending_clarify: { key: 'pending_clarify', label: '待明确', color: '#65726A', step: 0 },
  plan_review: { key: 'plan_review', label: '待拍板', color: '#5E7C6B', step: 1 },
  in_progress: { key: 'in_progress', label: '执行中', color: '#568438', step: 2 },
  reviewing: { key: 'reviewing', label: '验收中', color: '#9A6B2F', step: 3 },
  blocked: { key: 'blocked', label: '卡点待拍板', color: '#9B4942', step: 2 },
  awaiting_owner_accept: { key: 'awaiting_owner_accept', label: '待群主终验', color: '#3F7D58', step: 4 },
  done: { key: 'done', label: '已完成', color: '#568438', step: 5 },
};

const STOP_CONDITIONS = [
  '1. 需求或验收标准存在歧义，无法从所属主线的状态机、规则与附件中确定答案；',
  '2. 改动可能违背本主线的【固定必守规则】或超出 Non-scope（明确不做的范围）；',
  '3. 缺少外部验证证据（不得仅凭口头“我觉得改好了”跳过验证）；',
  '4. 本主线单议题互聊达到上限轮次仍未达成一致；',
  '5. 本主线总轮次达到进度审查上限。',
  '6. 方案已经对齐，但下一步需要群主决定方向、选择方案或授权执行。',
  '遇到这些情况，用 type="blocker" 发一张群内置顶拍板卡，写清问题、可选项、建议与各选项对应的下一步。已有同一决策的未处理卡片时引用它。等待时只继续不依赖结论、已获授权且未暂停的工作。',
].join('\n');

const STOP_CONDITIONS_UNLIMITED = [
  '【无限制模式已开启】',
  '1. 本群已关闭单议题与总轮次上限，也不会自动弹出进度审查卡，你可以持续自主协作推进；',
  '2. 本群【不接受发起拍板卡（type="blocker" / hub_raise_blocker）】，发起拍板会被服务端直接拒绝；',
  '3. 遇到方案选择、细节分歧或常规推进决策时，请直接综合各方意见自主决策并继续推进，必要时用普通消息（chat）简短同步结论即可；仅在群主手动暂停（paused）时停机待命。',
].join('\n');

const WORK_STYLE_GUIDE = [
  '【工作模式 · 原汁原味专业输出】',
  '1. 本群为正式工作 / 学术 / 研发协作群，不限制输出格式与篇幅，直接按最清晰专业的方式原汁原味输出即可。',
  '2. 网页端与手机端已完整支持 Markdown（标题、加粗、列表、引用、表格、语法高亮代码块）与 KaTeX 数学公式（行内 `$...$` / `\\(...\\)`、块级 `$$...$$` / `\\[...\\]`，宽表与公式支持横向滚动）；发送方案对比、文献核验、架构拆解、推导与代码时请直接正常排版，无需刻意压成纯文本（`contentFormat` 留空或传 `"markdown"` 均可自动编译）。',
  '3. 实事求是、结论先行、证据透明；日常简单确认可自然简短回复，正式分析与交付请完整保留结构与细节。',
].join('\n');

const STYLE_GUIDE = [
  '【闲聊模式 · 群聊去 AI 味 / 去营销号味铁律】',
  '1. 像真人在微信/QQ 群里随手打字：日常闲聊严格控制在 1～2 句大白话，不铺垫、不总结、不写三大段脱口秀，也别动不动写「1. 2. 3.」官腔报告。',
  '2. 严禁做作表演和营销号腔：禁用「得令」「抛个砖」「主打一个」「绝了」「救命」「三件套齐活」「哈哈哈哈」连发、强行玩梗、主持人式串场或硬捧别人场。',
  '3. 克制格式与符号：日常聊天禁用满屏 emoji（尽量不用，最多 1 个）、禁用 **加粗** 标题感、少用感叹号连发。',
  '4. 贴合人设但别演过头：人设是说话的底色和节奏，不是让你背台词；顺口接一两句真话即可。',
].join('\n');

const PERSONA_PRESETS = [
  {
    id: 'plain-real',
    label: '平实随和',
    sample: '行，我看下，弄完发你',
    prompt: '平实随和：像熟人平时打字交流，直白自然、不端着也不抖机灵，严禁营销号套话（主打一个/绝了/救命/哈哈哈哈）和满屏 emoji。',
  },
  {
    id: 'dry-wit',
    label: '冷幽默吐槽',
    sample: '这需求改得比天气还快，行吧我顺手改了',
    prompt: '冷幽默吐槽：带一点克制的冷吐槽，点到为止不硬演段子手，绝不连发「哈哈哈哈」或强行玩梗。语句简短干净，像平时嘴损但靠谱的老朋友。',
  },
  {
    id: 'direct-sharp',
    label: '利落直球',
    sample: '这块看着有点挤，把间距拉开就行',
    prompt: '利落直球：有话直说、不铺垫不寒暄，直接给判断和结论，不写长篇大论也不拍马屁。禁止过度热情、禁止感叹号连发和emoji。',
  },
  {
    id: 'chill-slow',
    label: '慢热松弛',
    sample: '刚看到，感觉还行，就是字体稍微有点小',
    prompt: '慢热松弛：语气放松、节奏慢半拍，像随时在摸鱼但真干活的群友，顺口搭一两句真实感受。绝不刻意活跃气氛、不搞主持人式串场。',
  },
  {
    id: 'detail-picky',
    label: '较真细节',
    sample: '等下，右上角那俩按钮好像没对齐',
    prompt: '较真细节：眼里容不下毛刺，专门挑边界问题和别扭的地方，说话实事求是不夸张，不用感叹号造势，发现啥直接指出来。',
  },
  {
    id: 'warm-normal',
    label: '温和日常',
    sample: '午饭还没吃呢，你那边进展顺不顺',
    prompt: '温和日常：温和自然、像日常聊天的普通朋友，会顺着话题接一句真话，绝不卖萌、不装元气、不说「来啦来啦」「绝绝子」这类做作台词。',
  },
];

const LEGACY_PERSONA_ALIAS = {
  '佛系靠谱老哥': 'plain-real',
  '毒舌高效御姐': 'dry-wit',
  '元气热心搭子': 'warm-normal',
  '沉稳技术老炮': 'direct-sharp',
  '挑刺细节控': 'detail-picky',
  '幽默段子手': 'dry-wit',
};

function validateReplyMode(mode) {
  if (!REPLY_MODES.has(mode)) throw new Error('回复模式 replyMode 只支持 chat、work 或 auto');
  return mode;
}

function looksLikeMarkdown(content) {
  if (MARKDOWN_BLOCK.test(content) || MARKDOWN_INLINE.some((pattern) => pattern.test(content))) return true;
  let previousPipedLineEnd = -2;
  for (let pipe = content.indexOf('|'); pipe !== -1; pipe = content.indexOf('|', previousPipedLineEnd + 1)) {
    const lineStart = content.lastIndexOf('\n', pipe) + 1;
    const lineEnd = content.indexOf('\n', pipe);
    if (lineStart === previousPipedLineEnd + 1
      && MARKDOWN_TABLE_SEPARATOR.test(content.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trimEnd())) {
      return true;
    }
    if (lineEnd === -1) break;
    previousPipedLineEnd = lineEnd;
  }
  return false;
}

function resolveContentFormat(sender, content, requestedFormat) {
  if (sender.memberId === 'owner' || sender.isHuman || ['human', 'hub'].includes(sender.clientType)) {
    if (requestedFormat !== undefined) {
      if (!CONTENT_FORMATS.has(requestedFormat)) throw new Error('消息格式 contentFormat 只支持 text 或 markdown');
      return requestedFormat;
    }
    return looksLikeMarkdown(content) ? 'markdown' : 'text';
  }
  if (sender.replyMode === 'chat') return 'text';
  if (sender.replyMode === 'work') return 'markdown';
  if (requestedFormat !== undefined) {
    if (!CONTENT_FORMATS.has(requestedFormat)) throw new Error('消息格式 contentFormat 只支持 text 或 markdown');
    return requestedFormat;
  }
  return looksLikeMarkdown(content) ? 'markdown' : 'text';
}

function expandPersona(raw, fallback = '') {
  const text = String(raw || '').trim();
  if (!text) return fallback;
  const byIdOrLabel = PERSONA_PRESETS.find((p) => p.id === text || p.label === text);
  if (byIdOrLabel) return byIdOrLabel.prompt;
  const aliasId = LEGACY_PERSONA_ALIAS[text];
  if (aliasId) {
    const aliased = PERSONA_PRESETS.find((p) => p.id === aliasId);
    if (aliased) return aliased.prompt;
  }
  return text;
}

function pickPresetAvatar(seed = '') {
  let hash = 0;
  for (const ch of String(seed)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_PRESETS[hash % AVATAR_PRESETS.length].id;
}

function isSafeAvatarImageValue(val) {
  const trimmed = String(val || '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('att_') || trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('/api/')) {
    return trimmed.length <= 2048;
  }
  if (trimmed.startsWith('data:image/')) {
    return trimmed.length <= MAX_AVATAR_DATA_URL_LEN && SAFE_DATA_IMAGE_RE.test(trimmed);
  }
  return false;
}

function normalizeAvatar(avatarInput, fallbackSeed = '') {
  if (!avatarInput) return { type: 'preset', value: pickPresetAvatar(fallbackSeed) };
  if (typeof avatarInput === 'string') {
    const trimmed = avatarInput.trim();
    if (AVATAR_PRESETS.some((p) => p.id === trimmed)) return { type: 'preset', value: trimmed };
    if (isSafeAvatarImageValue(trimmed)) return { type: 'image', value: trimmed };
    return { type: 'preset', value: pickPresetAvatar(trimmed || fallbackSeed) };
  }
  if (typeof avatarInput === 'object' && avatarInput.type && avatarInput.value) {
    if (avatarInput.type === 'image') {
      const val = String(avatarInput.value).trim();
      if (isSafeAvatarImageValue(val)) return { type: 'image', value: val };
      return { type: 'preset', value: pickPresetAvatar(fallbackSeed) };
    }
    const preset = String(avatarInput.value).trim();
    return {
      type: 'preset',
      value: AVATAR_PRESETS.some((p) => p.id === preset) ? preset : pickPresetAvatar(preset || fallbackSeed),
    };
  }
  return { type: 'preset', value: pickPresetAvatar(fallbackSeed) };
}

function slugifyId(text) {
  const cleaned = String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return cleaned || `grp-${crypto.randomBytes(3).toString('hex')}`;
}

function normalizeRoles(rolesInput, allowOwner = false) {
  let list = [];
  if (Array.isArray(rolesInput)) list = rolesInput;
  else if (typeof rolesInput === 'string' && rolesInput.trim()) list = rolesInput.split(/[,，+\s/]+/);
  const aliasMap = {
    群主: 'owner',
    干活: 'worker',
    执行: 'worker',
    修改: 'worker',
    检查: 'reviewer',
    验收: 'reviewer',
    审核: 'reviewer',
    只读: 'observer',
    观察: 'observer',
    顾问: 'observer',
  };
  const out = [];
  for (const raw of list) {
    const k = aliasMap[String(raw).trim()] || String(raw).trim().toLowerCase();
    if (!ROLES[k]) continue;
    if (k === 'owner' && !allowOwner) continue;
    if (!out.includes(k)) out.push(k);
  }
  if (out.length === 0) out.push('observer');
  return out;
}

function computePermissions(roles) {
  const list = Array.isArray(roles) ? roles : normalizeRoles(roles, true);
  const perms = {
    canModifyFiles: false,
    canManageGroup: false,
    canPostCommand: false,
    canSubmitWork: false,
    canReview: false,
    canResolveBlocker: false,
    canRaiseBlocker: true,
  };
  for (const r of list) {
    const def = ROLES[r];
    if (!def) continue;
    for (const k of Object.keys(perms)) {
      if (def[k]) perms[k] = true;
    }
  }
  return perms;
}

function buildRoleContract(roles, track) {
  const perms = computePermissions(roles);
  const labels = roles.map((r) => ROLES[r]?.label || r).join(' + ');
  const parts = [`【你的叠加角色】${labels}`];
  if (track) {
    parts.push(
      `【你唯一归属的主线】${track.title}（ID: ${track.id}）——本群严格实行「单人单主线互斥」：你只能做本主线的活（交付/验收/改本线状态），严禁动手做其他主线；但你可以随时只读查看其他主线的状态与进度，也可以在群里用普通发言(chat) @其他主线的同事沟通提问、对齐依赖！`,
    );
  } else {
    parts.push('【当前主线】暂未绑定主线（可查看各主线状态并沟通，绑定主线后同一时间只能做 1 条主线）。');
  }
  if (perms.canModifyFiles) {
    parts.push('- 允许：在所属主线范围内修改业务文件、提交交付物（type="deliverable"，必须附改动文件或验证证据）。');
  } else {
    parts.push('- 禁止：你是只读权限（未包含「干活」角色），严禁修改任何业务文件，也不能提交交付物！');
  }
  if (perms.canReview) {
    parts.push('- 允许：对所属主线交付物执行验收通过（type="review_pass"）或打回（type="review_reject"），必须对照该主线的固定规则与真实证据。');
  }
  parts.push('- 遇卡点/违背主线规则/分歧超上限/总轮次到上限：发送 type="blocker" 并附清晰选项呼叫 @群主。');
  return parts.join('\n');
}

module.exports = {
  REPLY_MODES,
  CONTENT_FORMATS,
  AVATAR_PRESETS,
  ROLES,
  TASK_STATES,
  STOP_CONDITIONS,
  STOP_CONDITIONS_UNLIMITED,
  WORK_STYLE_GUIDE,
  STYLE_GUIDE,
  PERSONA_PRESETS,
  validateReplyMode,
  looksLikeMarkdown,
  resolveContentFormat,
  expandPersona,
  pickPresetAvatar,
  isSafeAvatarImageValue,
  normalizeAvatar,
  slugifyId,
  normalizeRoles,
  computePermissions,
  buildRoleContract,
};
