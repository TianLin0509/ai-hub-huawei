'use strict';
// 待发送细条的一行摘要（2026-12-07）：别的会话、团队、Hub 送进来的消息只留「谁发的 + 第一句话」，
// 开头写给 AI 看的回复说明不显示；认不出来源的，就是用户自己打的话，原样折成一行。
// 会话互发的开头见 core/hub-cli/service.js tagMessage：「【来自会话 标题（短编号）】这条消息由另一个 Hub 会话经 hub 命令发来，不是…本人。…」
// 必须紧跟这句说明才算会话互发：用户自己打的「【来自会话 …】」不算；标题本身带「（v2）】」时按最后一个编号切分。
const PEER = /^【来自会话 ([^\n]*)（([0-9a-zA-Z-]{1,12})）】这条消息由另一个 Hub 会话经 hub 命令发来，不是[^。\n]{0,12}本人。[^\n]*/;
const oneLine = value => String(value || '').replace(/\s+/g, ' ').trim();

// 会话互发：拆出发送方与正文（标题为空时 from 为空串，由界面补占位）；不是会话互发返回 null。
function splitPeerMessage(text) {
  const value = String(text || '').trimStart();
  const m = value.match(PEER);
  if (!m) return null;
  return { from: m[1].trim(), short: m[2], body: value.slice(m[0].length).replace(/^\s+/, '') };
}

// 返回 { kind, from, summary }：kind 为 own 表示用户自己打的话（from 为空）；summary 为空时界面显示「（空消息）」。
function queuedPromptSummary(text) {
  const value = String(text || '');
  const peer = splitPeerMessage(value);
  if (peer) return { kind: 'peer', from: peer.from, summary: oneLine(peer.body.split('\n').find(line => line.trim()) || '') };
  let identity = {};
  try { identity = require('./team-notice-identity'); } catch {}
  // 团队消息、回复提醒、Hub 通知等沿用会话卡片的同一套识别；斜杠命令是用户自己的操作，按原话显示；
  // 会话互发上面已按完整说明句认过，这里再认成 peer 的只是长得像（用户自己打的），按原话算。
  if (typeof identity.noticeDigest === 'function') {
    const digest = identity.noticeDigest(value);
    if (digest && digest.kind !== 'command' && digest.kind !== 'peer') return { kind: digest.kind, from: oneLine(digest.sender), summary: oneLine(digest.summary) };
  } else if (typeof identity.isTeamMessage === 'function' && identity.isTeamMessage(value)) {
    // 没有 noticeDigest 的版本：团队消息、组队开工、返工叫回都不是用户原话（× 只移除，不放回输入框）。
    const fold = identity.teamNoticeSummary?.(value);
    const sender = identity.teamNoticeSender?.(value);
    return { kind: fold?.kind || 'notice', from: oneLine(sender?.label || (fold?.kind === 'kickoff' ? '负责人' : 'Hub')), summary: oneLine(fold?.summary || '') };
  }
  return { kind: 'own', from: '', summary: oneLine(value) };
}

// 对话卡片里的会话互发与 hub 回报（2026-12-07）：卡片只露「来自 X：第一句」，写给 AI 的回复说明不进正文，原文收进二级折叠。
// hub 回报的开头见 core/hub-cli/service.js：「【hub 回报】你盯着的会话「标题」（短编号）回复了…：」和「…的消息没有送达：原因。需要的话重新 hub session send。」
const HUB_REPORT = /^【hub 回报】/;
const REPLY_HEAD = /^你盯着的会话「([^\n]*)」（[0-9a-zA-Z-]{1,12}）回复了[^\n]*：\s*/;
const firstSentence = body => oneLine(String(body || '').split('\n').find(line => line.trim()) || '');

// 返回 { kind: 'peer'|'hub', from, summary, body }；不是这两类返回 null（用户自己打的话照原样显示）。
function peerCardFold(text) {
  const peer = splitPeerMessage(text);
  if (peer) return { kind: 'peer', from: peer.from || '另一个会话', summary: firstSentence(peer.body), body: peer.body };
  const value = String(text || '').trimStart();
  if (!HUB_REPORT.test(value)) return null;
  const rest = value.replace(HUB_REPORT, '');
  const reply = rest.match(REPLY_HEAD);
  if (reply) { const body = rest.slice(reply[0].length); return { kind: 'hub', from: reply[1].trim() || 'Hub', summary: firstSentence(body), body }; }
  // 没送达等 Hub 通知：去掉短编号和末尾教 AI 重发的那句。
  const body = rest.replace(/（[0-9a-zA-Z-]{1,12}）/g, '').replace(/需要的话重新 hub session send。?\s*$/, '').trim();
  return { kind: 'hub', from: 'Hub', summary: firstSentence(body), body };
}

module.exports = { queuedPromptSummary, splitPeerMessage, peerCardFold };
