'use strict';
// D2（2026-12-09）按版本的对话成功率：每台机器每天记「发出几条、拿到回复几条、各类失败几次」，
// 复用 11-26 已批的诊断计数字段 dg（固定词:固定词 → 次数），不新增字段、不记内容；
// 收件机按版本汇总、可和上一版对比；一键反馈附本机最近 24 小时的失败类别计数。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'd2-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const KEY_RE = /^[a-z][a-z-]{0,15}:[a-z][a-z-]{0,19}$/;

test('失败类别：固定词，和今晚各线的报错分类对齐；正常回复不算失败', () => {
  const { categorize, WORDS } = require('../core/turn-outcome');
  const cases = [
    ['API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)', 'err-refused'],
    ['API Error: 503 upstream connect error', 'err-unreachable'],
    ['API Error: 首次签名初始化没完成：约 8 秒后 CodeAgent 就退出了', 'err-signer'],
    ['API Error: API 网关：DeepSeek 等了 30 秒还没开始回答，网关可能正在排队。', 'err-gw-queue'],
    ['API Error: 401 {"error":"unauthorized"}', 'err-auth'],
    ['Error: 模型 "glm-x" 不存在或配置有误，请检查模型配置', 'err-no-model'],
    ["You've hit your 5-hour limit · resets 3:10am", 'err-quota'],
    ['API Error: 429 Too Many Requests', 'err-rate'],
    ['Prompt is too long', 'err-context'],
  ];
  for (const [text, want] of cases) assert.equal(categorize(text), want, text);
  assert.equal(categorize('本轮执行失败（没有拿到具体原因）', { failed: true }), 'err-other');
  assert.equal(categorize('OWN_ANS_85'), null);
  assert.equal(categorize('我来解释一下 API Error: 401 是什么意思。'), null, '回答里讨论报错不算失败');
  for (const w of Object.keys(WORDS)) assert.match('turn:' + w, KEY_RE, w);
  assert.ok(Object.keys(WORDS).length + 2 <= 20, '给「后台」自检留出位置（dg 最多 24 个键）');
});

test('计数挂在已有事件上：发出 / 回复 / 失败各 +1；同一轮先报失败又收尾只算一次', () => {
  const { createTurnOutcomeRecorder } = require('../core/turn-outcome');
  const got = [];
  let clock = 1000;
  const r = createTurnOutcomeRecorder({ record: (a, b) => got.push(`${a}:${b}`), now: () => clock });
  r.submitted('s1');
  r.complete('s1', '答案');
  r.submitted('s1');
  r.error('s1', 'API Error: Connection refused (ECONNREFUSED)');
  clock += 1000;
  r.complete('s1', 'API Error: Connection refused (ECONNREFUSED)');
  r.submitted('s2');
  r.complete('s2', 'API Error: 401 unauthorized');
  assert.deepEqual(got, ['turn:sent', 'turn:ok', 'turn:sent', 'turn:err-refused', 'turn:sent', 'turn:err-auth']);
});

test('本机计数：当天值照旧随心跳发（只有 d 和 c）；另按小时留 25 小时，供一键反馈算最近 24 小时', t => {
  const dir = tmp(t);
  const { createDiagCounter } = require('../main/community-service')._private;
  let clock = new Date(2026, 11, 9, 22, 30).getTime();
  const file = path.join(dir, 'community', 'diag-counts.json');
  const c = createDiagCounter(file, () => clock);
  c.record('turn', 'sent'); c.record('turn', 'err-refused');
  clock = new Date(2026, 11, 10, 9, 0).getTime();
  c.record('turn', 'sent'); c.record('turn', 'ok');
  assert.deepEqual(c.current(), { d: '2026-12-10', c: { 'turn:sent': 1, 'turn:ok': 1 } }, '心跳只带当天');
  const { recentCounts, feedbackSummary } = require('../core/turn-outcome');
  assert.deepEqual(recentCounts({ dataDir: dir, now: clock }), { 'turn:sent': 2, 'turn:err-refused': 1, 'turn:ok': 1 });
  clock = new Date(2026, 11, 10, 23, 0).getTime();
  assert.deepEqual(recentCounts({ dataDir: dir, now: clock }), { 'turn:sent': 1, 'turn:ok': 1 }, '超过 24 小时的不算');
  const line = feedbackSummary({ dataDir: dir, now: new Date(2026, 11, 10, 9, 30).getTime() });
  assert.match(line, /发出 2 条/);
  assert.match(line, /回复 1 条/);
  assert.match(line, /连接被拒 1/);
  assert.doesNotMatch(line, /[0-9a-f]{8}-/, '不带会话编号');
});

test('一键反馈精简版附上最近 24 小时的失败类别（只有词和次数）', t => {
  const dir = tmp(t);
  fs.mkdirSync(path.join(dir, 'community'), { recursive: true });
  const hour = new Date(Date.now()); const pad = n => String(n).padStart(2, '0');
  const hk = `${hour.getFullYear()}-${pad(hour.getMonth() + 1)}-${pad(hour.getDate())} ${pad(hour.getHours())}`;
  fs.writeFileSync(path.join(dir, 'community', 'diag-counts.json'), JSON.stringify({ d: hk.slice(0, 10), c: {}, h: { [hk]: { 'turn:sent': 3, 'turn:ok': 2, 'turn:err-gw-queue': 1 } } }));
  const logs = path.join(dir, 'logs'); fs.mkdirSync(logs);
  const { slimFeedback } = require('../core/hub-feedback-slim');
  const out = slimFeedback({ info: { version: '5.6.300' }, description: 'x', logsDir: logs, dataDir: dir });
  assert.match(JSON.stringify(out), /最近 24 小时对话/);
  assert.match(JSON.stringify(out), /网关排队 1/);
});

test('审查 P1-1：CLI 崩退回终端、CodeAgent 屏幕报错也算失败', () => {
  const { categorize } = require('../core/turn-outcome');
  assert.equal(categorize('CLI 已退出到系统终端，本轮没有完成。', { failed: true }), 'err-backend');
  assert.equal(categorize('SessionRequestError: 模型 "glm-x" 不存在或配置有误', { failed: true }), 'err-no-model');
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const near = (marker, n = 1600) => { const i = src.indexOf(marker); assert.ok(i > 0, marker); return src.slice(i, i + n); };
  assert.match(near("cli-exit-watch').createCliExitWatch"), /turnOutcome\(\)\.error\(/, 'CLI 崩退通道记失败');
  assert.match(near("codeagent-screen-error').createScreenErrorWatch", 3000), /turnOutcome\(\)\.error\(/, 'CodeAgent 屏幕报错通道记失败');
});

test('审查 P1-2：按版本汇总的起始日按本地日期算（北京时间凌晨不把昨天算进「最近 1 天」）', () => {
  const { summarizeByVersion } = require('../core/turn-outcome');
  const now = new Date(2026, 11, 10, 3, 0).getTime(); // 本地 12-10 03:00（UTC 还是 12-09）
  const state = { dgv: { '2026-12-09': { '5.6.1': { c: { 'turn:ok': 5 }, h: { a: 1 } } }, '2026-12-10': { '5.6.1': { c: { 'turn:ok': 1 }, h: { a: 1 } } } } };
  assert.equal(summarizeByVersion(state, { days: 1, now }).versions[0].ok, 1);
});

test('审查 P2-1：「后台」自检键最多占 9 个，满了也不挤掉对话键；本机小时桶照记', t => {
  const dir = tmp(t);
  const { createDiagCounter } = require('../main/community-service')._private;
  const clock = new Date(2026, 11, 10, 9, 0).getTime();
  const c = createDiagCounter(path.join(dir, 'community', 'diag-counts.json'), () => clock);
  const causes = 'abcdefghijklmnopqrst'.split('');
  for (const x of causes) c.record('backstage', 'cause-' + x);
  const back = Object.keys(c.current().c).filter(k => k.startsWith('backstage:'));
  assert.equal(back.length, 9);
  for (const w of ['sent', 'ok', 'err-refused', 'err-auth', 'err-other']) assert.equal(c.record('turn', w), true, w);
  assert.equal(c.current().c['turn:err-other'], 1);
});
