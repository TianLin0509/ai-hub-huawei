'use strict';
// 年度徽章部门开关（2026-12-20）：部门只读一次通讯录、职级不读、账号不进页面结果、查不到不影响生成。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { departments, pick, grade } = require('../core/company-assistant/annual-badges-dept');
const { createBadgesHandler } = require('../main/ipc/annual-badges');
const { fixture } = require('./fixtures/annual-badges');
// 固定到 2026 年：样本和被测代码都按 Date.now() 取时间，年度徽章 1 月统计上一年、2 月起统计当年，用真实时钟会跨年失效。
const realNow = Date.now, SHIFT = Date.UTC(2026, 10, 1) - realNow();
Date.now = () => realNow() + SHIFT;

test('pick keeps the department, shortens paths and never shows a level', () => {
  // 真机形状：主部门全路径以「>」分隔
  assert.equal(pick({ basicLevelDeptNameCn: '', deptInfoList: [
    { isMainDept: 0, deptAllNameCn: '兼职部门>虚拟组', deptNameCn: '虚拟组' },
    { isMainDept: 1, deptAllNameCn: '某产品线 > 某研究部 >  算法开发部 > 调度组', deptNameCn: '调度组', deptLevel: '5' }] }), '算法开发部 · 调度组');
  assert.equal(pick({ deptInfoList: [{ isMainDept: 1, deptAllNameCn: '', deptNameCn: '调度组' }] }), '调度组');
  assert.equal(pick({ deptName: '无线网络产品线/算法部/调度组' }), '算法部 · 调度组');
  assert.equal(pick({ departmentName: '平台开发部' }), '平台开发部');
    // 12-21 起部门文本照原样显示（不再因夹着级别写法整条不要）；级别只从专门字段取
  assert.equal(pick({ deptName: '算法部 18级' }), '算法部 18级');
  assert.equal(pick({ deptName: '调度组 P7' }), '调度组 P7');
  assert.equal(pick({ level: '18', grade: 'P7', jobLevel: '18A' }), '');
  assert.doesNotMatch(pick({ deptName: '<img src=x>部' }), /[<>]/);
});

test('departments: one read-only batch, matched by account, silent on failure', async () => {
  const calls = [];
  const run = async (args, opts) => {
    calls.push({ args, opts });
    return { code: 0, stdout: JSON.stringify({ code: '0', users: [
      { w3Account: 'peer1', chineseName: '甲', deptName: 'A部/B组', level: '18' },
      { w3Account: 'peer2', chineseName: '乙', departmentName: 'C部' },
      { w3Account: 'stranger', deptName: 'X部' },
    ] }) };
  };
  const map = await departments(run, ['peer1', 'peer2', 'peer3', 'peer1']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['contact', 'detail', 'peer1', 'peer2', 'peer3']);
  assert.equal(calls[0].opts.timeoutMs, 8000);
  assert.deepEqual([...map], [['peer1', { dept: 'A部 · B组', level: '' }], ['peer2', { dept: 'C部', level: '' }]]);
  assert.equal((await departments(async () => { throw Error('offline'); }, ['peer1'])).size, 0);
  assert.equal((await departments(async () => ({ code: 1, stdout: 'Error: Response missing required fields (sign/nonce/timestamp).' }), ['peer1'])).size, 0);
  assert.equal((await departments(async () => ({ code: 0, stdout: '{"code":"47111"}' }), ['peer1'])).size, 0);
  let called = false;
  assert.equal((await departments(async () => { called = true; }, [])).size, 0);
  assert.equal(called, false);
});

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'annual-badges-dept-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fixture(dir, Date.now());
}

test('IPC: showDept fills people[].dept, off sends no contact query, accounts never reach the page', async t => {
  const { service } = setup(t);
  const asked = [];
  service.welink = async args => {
    asked.push(args);
    const ids = args.slice(2);
    return { code: 0, stdout: JSON.stringify({ code: '0', users: ids.map((id, i) => ({ w3Account: id, deptName: '总部/第' + (i + 1) + '组', grade: '19', postsRank: 'X', defineInfoList: [{ configKeyId: '186596453695479808', KeyFiledValue: '123456' }, { configKeyId: 'APPOINT_GRADE', KeyFiledValue: i === 0 ? '16-17' : i === 1 ? ' ' : '16' }] })) }) };
  };
  const invoke = createBadgesHandler(service, () => true);
  const on = await invoke({ action: 'open' });
  const r = await invoke({ ...on, action: 'generate', showDept: true });
  assert.equal(r.ok, true, r.error);
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].slice(0, 2), ['contact', 'detail']);
  assert.equal(asked[0].length - 2, r.result.people.length);
  assert.ok(r.result.people.every(p => /^总部 · 第\d+组$/.test(p.dept)));
  assert.equal(r.result.deptAsked, true);
  const text = JSON.stringify(r.result);
  assert.doesNotMatch(text, /"acct"|"grade"|19级|123456|"X"/);
  // 级别只取 APPOINT_GRADE；空白的那位没有级别
  assert.deepEqual(r.result.people.slice(0, 3).map(p => p.level), ['16-17', undefined, '16']);
  for (const id of asked[0].slice(2)) assert.ok(!text.includes('"' + id + '"'), 'account leaked: ' + id);

  const off = await invoke({ action: 'open' });
  const r2 = await invoke({ ...off, action: 'generate', showDept: false });
  assert.equal(r2.ok, true);
  assert.equal(asked.length, 1);
  assert.ok(r2.result.people.every(p => !('dept' in p) && !('level' in p)));
  assert.equal(r2.result.deptAsked, undefined);

  // 通讯录不通：照常出结果，只是没有部门
  service.welink = async () => { throw Error('Response missing required fields (sign/nonce/timestamp)'); };
  const down = await invoke({ action: 'open' });
  const r3 = await invoke({ ...down, action: 'generate', showDept: true });
  assert.equal(r3.ok, true);
  assert.equal(r3.result.people.length, r.result.people.length);
  assert.ok(r3.result.people.every(p => !p.dept));
});

// ---- 12-21 定 C：部门和级别都显示 ----
test('grade：只认 APPOINT_GRADE 的纯数字写法（16、16-17），其余当没有', () => {
  const u = v => ({ defineInfoList: [{ configKeyId: 'APPOINT_GRADE', KeyFiledValue: v }] });
  assert.equal(grade(u('16')), '16');
  assert.equal(grade(u(' 16 - 17 ')), '16-17');
  for (const v of ['', ' ', '16A', 'P7', '十六', '<b>16</b>', '123', null]) assert.equal(grade(u(v)), '', String(v));
  assert.equal(grade({ postsRank: '16', defineInfoList: [{ configKeyId: 'OTHER', KeyFiledValue: '16' }] }), '');
  assert.equal(grade({}), '');
});

test('级别不交给模型：开了部门与级别开关，送模型的材料里也没有级别', async t => {
  const { service } = setup(t);
  service.welink = async args => ({ code: 0, stdout: JSON.stringify({ code: '0', users: args.slice(2).map(id => ({ w3Account: id, deptName: '甲部/乙组', defineInfoList: [{ configKeyId: 'APPOINT_GRADE', KeyFiledValue: '27-28' }] })) }) });
  const sent = [];
  const chat = async opts => { sent.push(JSON.stringify(opts.messages)); return { content: '{}', usage: { total_tokens: 1 } }; };
  const invoke = createBadgesHandler(service, () => true, undefined, chat);
  const on = await invoke({ action: 'open' });
  const r = await invoke({ ...on, action: 'generate', showDept: true, codeAgent: true });
  assert.equal(r.ok, true, r.error);
  assert.ok(sent.length > 0);
  assert.ok(r.result.people.some(p => p.level === '27-28'));
  for (const m of sent) assert.doesNotMatch(m, /27-28|甲部|乙组/);
});
