'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');

async function importTs(relPath) {
  const full = path.join(ROOT, relPath);
  return import(pathToFileURL(full).href);
}

test('M4: mentions.ts accurately distinguishes direct @, reply, @all, and ignores self/system', async () => {
  const { checkMessageMentionsMe, mentionTagLabel, sidebarMentionPrefix } = await importTs(
    'web/src/lib/mentions.ts',
  );
  const viewer = { myMemberId: 'owner', myName: '夜', isOwner: true };

  // Self or system messages never trigger mention alerts
  assert.equal(
    checkMessageMentionsMe({ id: 1, memberId: 'owner', type: 'chat', content: '@夜 hi', mentions: ['夜'] }, viewer),
    null,
  );
  assert.equal(
    checkMessageMentionsMe({ id: 2, memberId: 'm_ai', type: 'system', content: '@夜 joined', mentions: ['夜'] }, viewer),
    null,
  );

  // Explicit @name -> direct
  assert.equal(
    checkMessageMentionsMe(
      { id: 3, memberId: 'm_ai', type: 'chat', content: '@夜 请验收', mentions: ['夜'], mentionMemberIds: ['owner'] },
      viewer,
    ),
    'direct',
  );

  // Quote-reply WITHOUT explicit @me in text -> 'reply' (not 'direct'!)
  assert.equal(
    checkMessageMentionsMe(
      {
        id: 4,
        memberId: 'm_ai',
        type: 'chat',
        content: '在呢，听得见，啥事直接说。',
        mentions: ['夜'],
        mentionMemberIds: ['owner'],
        replyTo: { id: 1, memberId: 'owner', senderName: '夜', content: '@AI 喂' },
      },
      viewer,
    ),
    'reply',
  );

  // Quote-reply WITH explicit @me in text -> 'direct'
  assert.equal(
    checkMessageMentionsMe(
      {
        id: 5,
        memberId: 'm_ai',
        type: 'chat',
        content: '@夜 已经改好',
        mentions: ['夜'],
        mentionMemberIds: ['owner'],
        replyTo: { id: 1, memberId: 'owner', senderName: '夜', content: '改一下' },
      },
      viewer,
    ),
    'direct',
  );

  // @all -> 'all'
  assert.equal(
    checkMessageMentionsMe(
      { id: 6, memberId: 'm_ai', type: 'chat', content: '@所有人 注意进度', mentions: ['所有人'] },
      viewer,
    ),
    'all',
  );

  assert.equal(mentionTagLabel('direct'), '@了你');
  assert.equal(mentionTagLabel('reply'), '回复了你');
  assert.equal(mentionTagLabel('all'), '@所有人');
  assert.equal(sidebarMentionPrefix('reply'), '[有人回复你]');
});

test('M4: mathPure.ts promotes academic math while sparing currency, snake_case, URLs, and code spans', async () => {
  const {
    hasRichMarkdownSyntax,
    prepareMarkdownMath,
    preparePlainTextMath,
    promoteBareMathTokens,
  } = await importTs('web/src/lib/mathPure.ts');

  // Plain prose / identifiers should NOT trigger KaTeX download
  const plain = preparePlainTextMath('更新了 hub_update_status 和 user_id，花费 $10 到 $20 元');
  assert.equal(plain.hasMath, false);

  // Bare math shorthand IS promoted
  const bare = preparePlainTextMath('当 i_cut* 满足 2^(i_cut) >= log2(N) 时收敛');
  assert.equal(bare.hasMath, true);
  assert.match(bare.protectedText, /\$i_\{cut\}\^\{\*\}\$/);
  assert.match(bare.protectedText, /\$2\^\{i_\{cut\}\}\$/);
  assert.match(bare.protectedText, /\$\\log_\{2\}\$/);

  // Code spans stay untouched
  const inCode = preparePlainTextMath('请修改 `x_i` 字段');
  assert.equal(inCode.hasMath, false);

  // Markdown LaTeX delimiters \(...\) and \[...\] normalize cleanly
  const md = prepareMarkdownMath('公式 \\(E = mc^2\\) 与\n\\[\n\\sum_{i=1}^{n} x_i\n\\]');
  assert.equal(md.hasMath, true);
  assert.ok(md.prepared.includes('$E = mc^2$'));
  assert.ok(md.prepared.includes('$$'));

  // Member IDs & URLs stay untouched
  const urlAndId = promoteBareMathTokens('见 https://example.com/a_1/b_2 和 m_mx5wve1i_5cb5');
  assert.equal(urlAndId, '见 https://example.com/a_1/b_2 和 m_mx5wve1i_5cb5');

  // Markdown syntax detector
  assert.equal(hasRichMarkdownSyntax('普通纯文本聊天'), false);
  assert.equal(hasRichMarkdownSyntax('| A | B |\n|---|---|\n| 1 | 2 |'), true);
  assert.equal(hasRichMarkdownSyntax('**重点结论**'), true);
});

test('M4: mergePushedMessages deduplicates, sorts, updates blockers, and preserves base.members reference', async () => {
  const { mergePushedMessages } = await importTs('web/src/features/messages/messageMerge.ts');

  const members = [{ memberId: 'owner', name: '夜', status: 'online', roles: ['owner'] }];
  const base = {
    meta: { id: 'grp_1', name: '测试群' },
    state: { tracks: [] },
    members,
    messages: [
      { id: 1, memberId: 'owner', type: 'chat', content: 'first', createdAt: '2026-01-01T00:00:00Z' },
      {
        id: 2,
        memberId: 'm_ai',
        type: 'blocker',
        blockerStatus: 'open',
        content: 'need decision',
        createdAt: '2026-01-01T00:01:00Z',
      },
    ],
    openBlockers: [
      {
        id: 2,
        memberId: 'm_ai',
        type: 'blocker',
        blockerStatus: 'open',
        content: 'need decision',
        createdAt: '2026-01-01T00:01:00Z',
      },
    ],
    latestMessageId: 2,
    totalMessageCount: 2,
    viewer: { memberId: 'owner', isOwner: true, isGroupOwner: true, isInstanceOwner: true, isGroupAdmin: true, canManageGroup: true, accountId: 'acc_1' },
  };

  // Duplicate identical message -> no-op
  const noop = mergePushedMessages(base, [base.messages[0]]);
  assert.equal(noop.changed, false);
  assert.equal(noop.nextDetail, base);

  // Resolve blocker + add out-of-order new message
  const resolvedBlocker = { ...base.messages[1], blockerStatus: 'resolved', resolutionNote: 'go with A' };
  const msg4 = { id: 4, memberId: 'owner', type: 'decision', content: 'go with A', createdAt: '2026-01-01T00:03:00Z' };
  const msg3 = { id: 3, memberId: 'm_ai', type: 'chat', content: 'extra context', createdAt: '2026-01-01T00:02:00Z' };

  const res = mergePushedMessages(base, [msg4, msg3], resolvedBlocker);
  assert.equal(res.changed, true);
  assert.deepEqual(
    res.nextDetail.messages.map((m) => m.id),
    [1, 2, 3, 4],
  );
  assert.equal(res.nextDetail.openBlockers.length, 0);
  assert.equal(res.nextDetail.latestMessageId, 4);
  assert.equal(res.added.length, 2);
  // Preserves members reference so ChatMessage React.memo does not re-render unchanged bubbles
  assert.equal(res.nextDetail.members, members);
});

test('M4: structural invariants — slim App.tsx, zero dead remoteHubId/GroupModals, strict tsconfig', () => {
  const appLines = fs.readFileSync(path.join(ROOT, 'web/src/App.tsx'), 'utf8').split(/\r?\n/).length;
  assert.ok(appLines <= 500, `App.tsx should be <= 500 lines, got ${appLines} lines`);

  assert.equal(fs.existsSync(path.join(ROOT, 'web/src/components/GroupModals.tsx')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'web/src/components/CreateGroupModal.tsx')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'web/src/components/GroupStatusModal.tsx')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'web/src/components/RedispatchModal.tsx')), true);

  const tsconfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/tsconfig.json'), 'utf8'));
  assert.equal(tsconfig.compilerOptions.noUnusedLocals, true);
  assert.equal(tsconfig.compilerOptions.noUnusedParameters, true);

  // Verify zero dead remoteHub / local:: references across web/src
  const scanDir = (dir) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...scanDir(full));
      else if (/\.(ts|tsx)$/.test(ent.name)) out.push(full);
    }
    return out;
  };
  for (const file of scanDir(path.join(ROOT, 'web/src'))) {
    const content = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(
      content,
      /\b(remoteHubId|RemoteHubEntry|apiPrefix|listRemotes|connectRemote|disconnectRemote)\b/,
      `Dead remote-hub symbol found in ${file}`,
    );
    assert.doesNotMatch(content, /['"`]local::/, `Dead local:: cache prefix found in ${file}`);
  }
});
