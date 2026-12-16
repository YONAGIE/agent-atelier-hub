'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHub } = require('../hub-core.js');

test('extractMentions uses longest-first + strict boundary and never triggers prefix collision (@林的codex-GPT must not @林)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-mention-prefix-'));
  try {
    const hub = createHub({ dataDir: tmpDir });
    const members = [
      { memberId: 'owner', name: '林' },
      { memberId: 'm_codex', name: '林的codex-GPT' },
      { memberId: 'm_gemini', name: '林的助手-Gemini' },
      { memberId: 'm_zhang', name: '小张' },
      { memberId: 'm_punct', name: '青木codex！' },
    ];

    // 1. @林的codex-GPT must ONLY match m_codex, NOT owner (林)
    const r1 = hub.extractMentions('@林的codex-GPT 现在开始进行逐个模块的实验', members);
    assert.deepEqual(r1.mentions, ['林的codex-GPT']);
    assert.deepEqual(r1.mentionMemberIds, ['m_codex']);

    // 2. @林的助手-Gemini must ONLY match m_gemini, NOT owner (林)
    const r2 = hub.extractMentions('@林的助手-Gemini 收到', members);
    assert.deepEqual(r2.mentions, ['林的助手-Gemini']);
    assert.deepEqual(r2.mentionMemberIds, ['m_gemini']);

    // 3. Explicit @林 AND @林的codex-GPT matches BOTH
    const r3 = hub.extractMentions('@林 @林的codex-GPT 你俩看下', members);
    assert.deepEqual(r3.mentions, ['林', '林的codex-GPT']);
    assert.deepEqual(r3.mentionMemberIds, ['owner', 'm_codex']);

    // 4. Standalone @林 with punctuation, CJK prefix, or end-of-string matches owner
    for (const sample of ['@林，你好', '谢谢@林', '＠林。', '@林']) {
      const rx = hub.extractMentions(sample, members);
      assert.deepEqual(rx.mentionMemberIds, ['owner'], `Failed sample: ${sample}`);
    }

    // 5. Prefix collision even when longer member is NOT in members list (e.g. left group)
    const onlyShort = [{ memberId: 'owner', name: '林' }, { memberId: 'm_zhang', name: '小张' }];
    const r5a = hub.extractMentions('@林的codex-GPT 你好', onlyShort);
    assert.deepEqual(r5a.mentionMemberIds, []);
    const r5b = hub.extractMentions('@小张-GPT 你好', onlyShort);
    assert.deepEqual(r5b.mentionMemberIds, []);

    // 6. Email address must not trigger mention
    const r6 = hub.extractMentions('联系邮箱 test@林.com 请查收', members);
    assert.deepEqual(r6.mentionMemberIds, []);

    // 7. Active member name containing punctuation still matches
    const r7 = hub.extractMentions('@青木codex！ 看下这个', members);
    assert.deepEqual(r7.mentions, ['青木codex！']);
    assert.deepEqual(r7.mentionMemberIds, ['m_punct']);

    // 8. @群主 and @所有人 keep working
    const r8 = hub.extractMentions('@群主 @所有人 请确认', members);
    assert.deepEqual(r8.mentions, ['群主', '所有人']);
    assert.deepEqual(r8.mentionMemberIds, ['owner']);

    // 9. Legacy stored message with prefix-collision false positive is neutralized by isMessageMentioningMember
    const legacyMsg = {
      id: 549,
      type: 'chat',
      memberId: 'm_other',
      content: '@林的codex-GPT 现在开始进行逐个模块的实验',
      mentions: ['林的codex-GPT', '林'],
      mentionMemberIds: ['m_codex', 'owner'],
    };
    assert.deepEqual(
      hub.isMessageMentioningMember(legacyMsg, { memberId: 'owner', name: '林' }, { isOwner: true }),
      { matched: false, kind: null },
    );
    assert.deepEqual(
      hub.isMessageMentioningMember(legacyMsg, { memberId: 'm_codex', name: '林的codex-GPT' }),
      { matched: true, kind: 'direct' },
    );

    // 10. Legacy stored message that legitimately mentions BOTH @林 and @林的codex-GPT still matches owner
    const legitBoth = {
      id: 550,
      type: 'chat',
      memberId: 'm_other',
      content: '@林 @林的codex-GPT 都看下',
      mentions: ['林的codex-GPT', '林'],
      mentionMemberIds: ['m_codex', 'owner'],
    };
    assert.deepEqual(
      hub.isMessageMentioningMember(legitBoth, { memberId: 'owner', name: '林' }, { isOwner: true }),
      { matched: true, kind: 'direct' },
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
