'use strict';
// 会议用例的终端 CodeAgent 替身：在 company-fake-home 或调用方自备的假 serve 之外，补上公开版会议真正走的两条路——
// 终端会话（纪要）和独立的 --print 进程（会中提问），并把终端收到的原始输入逐段记下来当证据。
//   new      新版 CLI（真机 1.2615.02.05）：--help 列出 --settings，启动参数直接带模型，不开 /model 菜单。
//   menu     旧版 CLI：没有 --settings，菜单能选。
//   no-menu  旧版 CLI：没有 --settings，菜单打不开，Hub 要能回退并照常把消息发出去。
//   legacy   12-23 以前冒烟用的替身：丢掉粘贴、不回答、不认 --print。只用来证明判据会失败，不当通过依据。
const fs = require('node:fs'), path = require('node:path');
const MODES = ['new', 'menu', 'no-menu', 'legacy'];
const j = JSON.stringify;
const readLines = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x)); } catch { return []; } };

// serve：处理 serve 和其余命令的脚本（模型清单照真机由 serve 报）。replies：{ minutes(可带 {n} = 第几份材料), answer }，都可带 {code} = 每次回答现生成的核对码，记在 seen() 里。
function makeMeetingCli(root, { mode = 'new', serve, replies, model = 'GLM-5.2-WX-Auto' }) {
  if (!MODES.includes(mode)) throw Error('CLI 替身只认 ' + MODES.join(' / '));
  const raw = path.join(root, 'terminal-input.jsonl'), seen = path.join(root, 'cli-seen.jsonl'), reply = path.join(root, 'cli-reply.js');
  fs.writeFileSync(reply, `'use strict';
const fs = require('fs'), r = ${j(replies)};
module.exports = (text, via = 'terminal') => {
  const code = require('crypto').randomBytes(4).toString('hex');
  fs.appendFileSync(${j(seen)}, JSON.stringify({ at: Date.now(), code, via, session: process.env.CLAUDE_HUB_SESSION_ID || '', text }) + '\\n');
  if (via === 'print') return r.answer.replaceAll('{code}', code);
  const token = (text.match(/\\[会议回执:[0-9a-f-]+\\]/) || [])[0] || '';
  if (!token) return '收到';
  return (/更新纪要/.test(text) ? r.minutes.replaceAll('{n}', (text.match(/input-(\\d+)-/) || [])[1] || '1').replaceAll('{code}', code) : '已就绪') + '\\n' + token;
};`);
  const main = path.join(root, 'meeting-cli.js'), pool = path.join(__dirname, '..', 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js');
  fs.writeFileSync(main, `'use strict';
const a = process.argv.slice(2);
if (a[0] === 'serve') require(${j(serve)});
else if (${mode !== 'legacy'} && a.includes('--print')) {
  let s = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', x => { s += x; }); process.stdin.on('end', () => {
    const text = require(${j(reply)})(s, 'print'), id = require('crypto').randomUUID(), line = x => process.stdout.write(JSON.stringify(x) + '\\n');
    if (a[a.indexOf('--output-format') + 1] !== 'stream-json') return process.stdout.write(text);
    line({ type: 'system', subtype: 'init', session_id: id, model: 'replay' });
    line({ type: 'assistant', session_id: id, message: { role: 'assistant', content: [{ type: 'text', text }] } });
    line({ type: 'result', subtype: 'success', is_error: false, session_id: id, result: text });
  });
} else {
  const sid = process.env.CLAUDE_HUB_SESSION_ID;
  if (sid) process.stdin.on('data', x => { if (x.length) require('fs').appendFileSync(${j(raw)}, JSON.stringify({ at: Date.now(), session: sid, s: x.toString('utf8') }) + '\\n'); });
  // 只吞掉 /model，菜单永远不开；别的消息照收照答。
  if (${mode === 'no-menu'}) { const on = process.stdin.on; process.stdin.on = function (e, f) { return on.call(this, e, e === 'data' ? x => f(Buffer.from(x.toString('utf8').replace('/model', ''))) : f); }; }
  require(${j(pool)});
}`);
  const command = path.join(root, 'meeting-cli.cmd'), modelFile = path.join(root, 'meeting-cli-model.txt');
  fs.writeFileSync(command, `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "${main}" %*\r\n`);
  fs.writeFileSync(modelFile, model);
  const env = { AI_HUB_CODEAGENT_COMMAND: command };
  if (mode === 'new') env.CODEAGENT_POOL_FAKE_HELP_SETTINGS = '1';
  if (mode === 'menu') env.CODEAGENT_POOL_FAKE_MENU_SELECT = '1';
  if (mode !== 'legacy') Object.assign(env, { CODEAGENT_POOL_FAKE_ANSWER_MODEL_FILE: modelFile, CODEAGENT_POOL_FAKE_REPLY_MODULE: reply });
  return { env, seen: () => readLines(seen), input: () => readLines(raw) };
}
module.exports = { MODES, makeMeetingCli };
