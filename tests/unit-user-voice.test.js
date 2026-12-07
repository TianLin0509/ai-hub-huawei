'use strict';
// 《用户心声》稿件生成（core/user-voice.js）：分支名、文件路径、标题、正文互链 Issue、隐私命中。
const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../core/user-voice.js');

test('分支与文件名：voices/<日期>-<短码>，docs/voices/<YYYYMM>/<日期>-<短码>.md', () => {
  assert.equal(V.branchName('20261207', 'ab12cd'), 'voices/20261207-ab12cd');
  assert.equal(V.filePath('20261207', 'ab12cd'), 'docs/voices/202612/20261207-ab12cd.md');
  assert.equal(V.dayStamp(new Date(2026, 0, 5, 12)), '20260105');
  const code = V.shortCode(() => 0.5);
  assert.match(code, /^[a-z2-9]{6}$/);
  assert.notEqual(V.shortCode(), V.shortCode(), '默认随机');
});

test('标题：【用户心声】+ 首句，≤60 字，不重复前缀', () => {
  assert.equal(V.voiceTitle('分身最好用。其他'), '【用户心声】分身最好用');
  assert.equal(V.voiceTitle('【调研·寄语】谢谢团队'), '【用户心声】谢谢团队');
  const long = V.voiceTitle('长'.repeat(100));
  assert.equal(Array.from(long).length, 60);
  assert.ok(long.endsWith('…'));
});

test('正文：来源、题目、署名、日期、互链 Issue；用户文字整段进引用块，不夹带别的东西', () => {
  const v = V.buildVoice({ text: '# 不是标题\n第二行', author: 'zhangsan', source: 'survey', question: '你最想对AI HUB团队说的话', questionNo: 5, issue: { iid: 305, url: 'https://example.invalid/issues/305' }, day: '20261207', code: 'abcdef' });
  assert.equal(v.branch, 'voices/20261207-abcdef');
  assert.equal(v.path, 'docs/voices/202612/20261207-abcdef.md');
  assert.match(v.content, /^# 【用户心声】# 不是标题\n/);
  assert.match(v.content, /- 来源：AI HUB 用户调研 · 第 5 题\n- 题目：你最想对AI HUB团队说的话\n- 署名：zhangsan\n- 日期：2026-12-07\n- 对应 Issue：#305（https:\/\/example\.invalid\/issues\/305）/);
  assert.match(v.content, /\n> # 不是标题\n> 第二行\n$/);
  assert.match(v.description, /对应 Issue：#305/);
  assert.match(v.description, /维护者审核后合并/);
  const fb = V.buildVoice({ text: '希望能导出', day: '20261207', code: 'x' });
  assert.match(fb.content, /- 来源：一键反馈\n/);
  assert.doesNotMatch(fb.content, /对应 Issue/);
  assert.doesNotMatch(V.voiceMarkdown({ text: 'a', issue: { iid: 1, url: 'javascript:x' } }), /javascript/);
});

test('隐私命中：工号、手机号、邮箱、内网地址、密钥都标出，普通文字不误报', () => {
  assert.deepEqual(V.voiceRisks('我的工号 z00123456'), ['员工工号']);
  assert.ok(V.voiceRisks('打我 138-1234-5678').includes('手机号'));
  // 样例在运行时拼出来，免得本测试文件自己被公开版泄露扫描命中
  assert.ok(V.voiceRisks('邮箱 a.b' + '@' + 'example.com').includes('邮箱'));
  assert.ok(V.voiceRisks('访问 10.1.2.3 就行').includes('内网地址'));
  assert.ok(V.voiceRisks('key ' + ['sk', 'abcdefghijklmnopqrstuvwxyz123456'].join('-')).length > 0);
  assert.deepEqual(V.voiceRisks('希望启动更快一些，十秒以内最好'), []);
  assert.deepEqual(V.voiceRisks('单号 2026120713812345678x'), [], '长数字串里的 11 位不算手机号');
  assert.deepEqual(V.buildVoice({ text: '工号 z00123456' }).risks, ['员工工号']);
});

test('勾选文字是产品负责人定的原文', () => {
  assert.equal(V.OPT_LABEL, '以合并方式收进《用户心声》');
});

test('审查 P2-3：说清命中的类别和原文片段；v20261207 这类版本号不算工号；手机号按原文匹配', () => {
  const hits = V.voiceRiskHits('工号 z00123456');
  assert.deepEqual(hits.map(h => ({ ...h })), [{ name: '员工工号', sample: 'z00123456' }]);
  assert.equal(V.describeHits(hits), '员工工号「z00123456」');
  assert.deepEqual(V.voiceRisks('5.6.253 之后的 v20261207 版本有问题'), [], '版本号不误拦');
  assert.deepEqual(V.voiceRisks('V20261207 构建'), []);
  assert.deepEqual(V.voiceRiskHits('电话 138 1234 5678').map(h => h.sample), ['138 1234 5678']);
  assert.deepEqual(V.voiceRisks('1 3 8 1 2 3 4 5 6 7 8 9 是序号'), [], '不先去空白再拼 11 位');
});

test('Antigravity 复审：手机号不跨日期/版本号误拦、带 +86 与紧跟日期不漏拦；外包工号；令牌字段不误拦中文、补常见密钥前缀', () => {
  for (const t of ['从 v5.6.183 2026-12-07 开始用 AI HUB', '从 5.6.138 20261207 升级', '参考第 183\n2026-12-07', 'a12345678b']) assert.deepEqual(V.voiceRisks(t), [], t);
  for (const t of ['+86 13812345678', '+86-138-1234-5678', '2026-12-07 13812345678']) assert.ok(V.voiceRisks(t).includes('手机号'), t);
  assert.ok(V.voiceRisks('外包同事 lwx1234567').includes('员工工号'));
  const { leakCheck } = require('../core/hub-feedback-slim');
  assert.deepEqual(leakCheck('token: 消耗太大了'), [], '中文说明不当令牌');
  assert.deepEqual(leakCheck('token=abcdef123456'), ['口令或令牌字段']);
  const k = (...p) => p.join(''); // 运行时拼，免得本文件被公开版泄露扫描命中
  for (const t of [k('AIza', 'SyA1234567890abcdefghijklmnopqrstuv'), k('glpat', '-abcdefghijklmnop12'), k('AKIA', 'ABCDEFGHIJKLMNOP')]) assert.deepEqual(leakCheck(t), ['API 密钥'], t.slice(0, 6));
  assert.deepEqual(leakCheck(k('-----BEGIN RSA ', 'PRIVATE KEY-----')), ['私钥']);
});

test('AG 复审 r2：一键反馈的工号脱敏与公开级自查共用一个正则——外包工号自动脱敏不硬拦，版本号/大写日期不误替换', () => {
  const { buildPublicIssue, publicLeakCheck } = require('../core/hub-feedback-issue');
  const body = t => buildPublicIssue({ title: 't', description: t, category: 'bug' });
  for (const id of ['z00123456', 'lwx1234567']) {
    const i = body(`同事 ${id} 遇到启动报错`);
    assert.match(i.body, /同事 <工号> 遇到启动报错/, id);
    assert.deepEqual([...i.risks], [], id);
    assert.ok(publicLeakCheck(id).includes('员工工号'), id);
  }
  for (const t of ['升级到 v20261207 之后打不开窗口', '错误码 a12345678b', '编号 WX202612 的单子']) {
    assert.ok(body(t).body.includes(t), t);
    assert.deepEqual(publicLeakCheck(t), [], t);
  }
});
