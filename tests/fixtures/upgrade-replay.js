'use strict';
// 仅在升级验收显式启用。按真实 CLI 收到的输入记账，和客户端显示、会话历史分开核对。
const fs = require('node:fs'), path = require('node:path');
const { randomUUID } = require('node:crypto');
function replay(root) {
  if (!root || !path.isAbsolute(root)) throw Error('missing isolated replay directory');
  const key = id => {
    if (!/^[\w-]+$/.test(id)) throw Error('invalid replay id');
    return path.join(root, id + '.json');
  };
  function remember(info) { fs.writeFileSync(key(info.id), JSON.stringify(info)); }
  function lookup(id) {
    if (!fs.existsSync(key(id))) return null;
    return JSON.parse(fs.readFileSync(key(id), 'utf8'));
  }
  function receipts() {
    const file = path.join(root, 'calls.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  }
  function resume(id, transport) {
    if (!id || !fs.existsSync(path.join(root, 'upgrade'))) return id;
    // 群聊维持原号，作为对照。只在真实的 GET /session/:id 或 --resume 时分配新号。
    if (!receipts().some(r => r.id === id && r.transport === transport && ['CARD','TERM'].includes(r.lane))) return id;
    const mapping = key('resume-' + id);
    if (!fs.existsSync(mapping)) {
      const next = transport === 'serve' ? 'ses_main_' + randomUUID().slice(0, 8) : randomUUID();
      fs.writeFileSync(mapping, JSON.stringify({ next }), { flag: 'wx' });
    }
    return JSON.parse(fs.readFileSync(mapping, 'utf8')).next;
  }
  function receive(text, id, requested, transport, file) {
    // 续跑由真实客户端发起。关联原对话，绝不把重发原问题当作一次成功的接续。
    if (transport === 'serve' && text.includes('【Hub 续跑') && fs.existsSync(path.join(root, 'upgrade'))) {
      const first = receipts().find(r => r.lane === 'LIVE' && r.phase === 'BEFORE');
      if (!first) return null;
      const answer = id === first.id ? 'REPLY_LIVE_AFTER' : 'WRONG_CONVERSATION';
      fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify({
        lane: 'LIVE', phase: 'AFTER', id, requested, transport, file, answer
      }) + '\n');
      return answer;
    }
    // 群聊可能附带历史引用，取最后一个本轮标记。
    const match = [...text.matchAll(/ASK_(CARD|TERM|GROUP|LIVE)_(BEFORE|AFTER)\b/g)].at(-1);
    if (!match) return null;
    const [, lane, phase] = match;
    const answer = lane === 'LIVE' ? 'PARTIAL_LIVE_BEFORE' : 'REPLY_' + lane + '_' + phase;
    fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify({ lane, phase, id, requested, transport, file, answer }) + '\n');
    return answer;
  }
  function inherit(id, file) {
    if (fs.existsSync(file)) return;
    const prior = receipts().find(r => r.phase === 'BEFORE' && fs.existsSync(key('resume-' + r.id))
      && lookup('resume-' + r.id).next === id);
    if (prior) fs.copyFileSync(prior.file, file, fs.constants.COPYFILE_EXCL);
  }
  return { remember, lookup, receipts, resume, receive, inherit };
}
module.exports = replay;
