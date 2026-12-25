'use strict';

const ALL_MENTION_TOKENS = new Set(['all', 'everyone', '所有人', '全体', '全体成员']);

function hasExplicitAllMention(message) {
  const mentions = Array.isArray(message?.mentions) ? message.mentions : [];
  return mentions.some((m) => ALL_MENTION_TOKENS.has(String(m || '').trim().toLowerCase()));
}

function extractMentions(content, members = []) {
  const text = String(content || '');
  const found = [];
  const memberIds = [];
  const sortedMembers = Array.isArray(members)
    ? [...members]
        .filter((m) => m && typeof m.name === 'string' && m.name.trim())
        .sort((a, b) => String(b.name).length - String(a.name).length)
    : [];
  const ownerMember = sortedMembers.find((m) => m.memberId === 'owner') || null;
  const isBoundaryAfterMention = (ch) => !ch || /^[\s@＠，。！？、,.:;：；()[\]{}<>“”‘’"'`!?~·…/\\|+*=#$%^&]/.test(ch);
  const isEmailLocalChar = (ch) => Boolean(ch) && /[A-Za-z0-9._%+-]/.test(ch);

  let pos = 0;
  while (pos < text.length) {
    const idxAscii = text.indexOf('@', pos);
    const idxFull = text.indexOf('＠', pos);
    let atIdx = -1;
    if (idxAscii >= 0 && idxFull >= 0) atIdx = Math.min(idxAscii, idxFull);
    else atIdx = idxAscii >= 0 ? idxAscii : idxFull;
    if (atIdx < 0) break;

    // Skip email addresses like user@domain.com while still allowing Chinese text immediately before @ (e.g. 谢谢@林)
    if (atIdx > 0 && text[atIdx] === '@' && isEmailLocalChar(text[atIdx - 1])) {
      pos = atIdx + 1;
      continue;
    }

    const afterAt = text.slice(atIdx + 1);
    const afterAtLower = afterAt.toLowerCase();

    // Longest-first exact active member match with strict right boundary (prevents @林的codex-GPT matching @林)
    let matchedMember = null;
    for (const m of sortedMembers) {
      const name = String(m.name);
      if (afterAt.length < name.length) continue;
      if (afterAt.startsWith(name) || afterAtLower.startsWith(name.toLowerCase())) {
        const nextCh = afterAt.charAt(name.length);
        if (isBoundaryAfterMention(nextCh)) {
          matchedMember = m;
          break;
        }
      }
    }

    if (matchedMember) {
      if (!found.includes(matchedMember.name)) found.push(matchedMember.name);
      if (matchedMember.memberId && !memberIds.includes(matchedMember.memberId)) {
        memberIds.push(matchedMember.memberId);
      }
      pos = atIdx + 1 + String(matchedMember.name).length;
      continue;
    }

    // Fallback token extraction for @所有人 / @群主 / @owner / non-member mentions
    const tokenMatch = afterAt.match(/^([^\s@＠，。！？、,.:;：；()[\]{}<>“”‘’"'`]+)/);
    if (!tokenMatch) {
      pos = atIdx + 1;
      continue;
    }
    const token = tokenMatch[1];
    if (!found.includes(token)) found.push(token);
    const tokenLower = token.toLowerCase();
    const byName = sortedMembers.find((m) => m.name === token || String(m.name || '').toLowerCase() === tokenLower);
    if (byName && byName.memberId && !memberIds.includes(byName.memberId)) {
      memberIds.push(byName.memberId);
    } else if (ownerMember && (token === '群主' || tokenLower === 'owner') && !memberIds.includes('owner')) {
      memberIds.push('owner');
    }
    pos = atIdx + 1 + token.length;
  }
  return { mentions: found, mentionMemberIds: memberIds };
}

function hasStandaloneMentionInText(content, targetNameLower, longerNamesLower) {
  const isBoundaryAfterMention = (ch) => !ch || /^[\s@＠，。！？、,.:;：；()[\]{}<>“”‘’"'`!?~·…/\\|+*=#$%^&]/.test(ch);
  let scrubbed = String(content || '').toLowerCase();
  const sortedLonger = [...longerNamesLower].sort((a, b) => b.length - a.length);
  for (const longer of sortedLonger) {
    if (!longer) continue;
    scrubbed = scrubbed.split('@' + longer).join(' ').split('＠' + longer).join(' ');
  }
  let pos = 0;
  while (pos < scrubbed.length) {
    const idxAscii = scrubbed.indexOf('@', pos);
    const idxFull = scrubbed.indexOf('＠', pos);
    const atIdx = idxAscii >= 0 && idxFull >= 0
      ? Math.min(idxAscii, idxFull)
      : (idxAscii >= 0 ? idxAscii : idxFull);
    if (atIdx < 0) break;
    const afterAt = scrubbed.slice(atIdx + 1);
    if (afterAt.startsWith(targetNameLower)) {
      const nextCh = afterAt.charAt(targetNameLower.length);
      if (isBoundaryAfterMention(nextCh)) return true;
    }
    pos = atIdx + 1;
  }
  return false;
}

function sanitizeLegacyPrefixMentions(msg, members = []) {
  if (!msg || msg.type === 'system' || msg.type === 'blocker') return msg;
  if (typeof msg.content !== 'string' || !msg.content) return msg;
  const rawMentions = Array.isArray(msg.mentions) ? msg.mentions : [];
  if (rawMentions.length < 2) return msg;
  const lowerMentions = rawMentions.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
  const hasPrefixPair = lowerMentions.some((shortTok) =>
    lowerMentions.some((longTok) => longTok.length > shortTok.length && longTok.startsWith(shortTok)),
  );
  if (!hasPrefixPair) return msg;

  const extracted = extractMentions(msg.content, members);
  const keepIds = new Set(extracted.mentionMemberIds);
  const replyMemberId = msg.replyTo?.memberId;
  if (replyMemberId && replyMemberId !== 'system' && replyMemberId !== msg.memberId && Array.isArray(msg.mentionMemberIds) && msg.mentionMemberIds.includes(replyMemberId)) {
    keepIds.add(replyMemberId);
  }
  return {
    ...msg,
    mentions: extracted.mentions,
    mentionMemberIds: [...keepIds],
  };
}

function isMessageMentioningMember(msg, member, { isOwner = false } = {}) {
  if (!msg || !member || !member.memberId) return { matched: false, kind: null };
  if (msg.type === 'system' || msg.memberId === member.memberId) return { matched: false, kind: null };
  const names = Array.isArray(msg.mentions) ? msg.mentions : [];
  const normalizedNames = names.map((raw) => String(raw || '').trim().toLowerCase()).filter(Boolean);
  const myNameLower = String(member.name || '').trim().toLowerCase();
  const isOwnerRole = Boolean(isOwner || member.memberId === 'owner');
  const explicitOwnerAlias = isOwnerRole && normalizedNames.some((t) => t === '群主' || t === 'owner');
  const longerPrefixNames = myNameLower
    ? normalizedNames.filter((t) => t.length > myNameLower.length && t.startsWith(myNameLower))
    : [];
  const isLegacyPrefixCollision = Boolean(
    longerPrefixNames.length > 0
    && !explicitOwnerAlias
    && msg.type !== 'blocker'
    && typeof msg.content === 'string'
    && msg.content.length > 0
    && !hasStandaloneMentionInText(msg.content, myNameLower, longerPrefixNames),
  );

  const ids = Array.isArray(msg.mentionMemberIds) ? msg.mentionMemberIds : [];
  if (ids.includes(member.memberId) && !isLegacyPrefixCollision) {
    const isReplyOnly = Boolean(
      msg.replyTo?.memberId === member.memberId
      && !explicitOwnerAlias
      && !(myNameLower && normalizedNames.includes(myNameLower)),
    );
    return { matched: true, kind: isReplyOnly ? 'reply' : 'direct' };
  }
  if (explicitOwnerAlias || (myNameLower && normalizedNames.includes(myNameLower) && !isLegacyPrefixCollision)) {
    return { matched: true, kind: 'direct' };
  }
  if (msg.replyTo?.memberId && msg.replyTo.memberId === member.memberId) {
    return { matched: true, kind: 'reply' };
  }
  if (hasExplicitAllMention(msg)) {
    return { matched: true, kind: 'all' };
  }
  return { matched: false, kind: null };
}

module.exports = {
  hasExplicitAllMention,
  extractMentions,
  hasStandaloneMentionInText,
  sanitizeLegacyPrefixMentions,
  isMessageMentioningMember,
};
