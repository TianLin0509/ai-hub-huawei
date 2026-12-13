'use strict';
// C26 审查（20261213-c26-330badfd-agy.md）P1-1/P1-2/P1-3/P2-1/P2-2 的离线构造复现：真机验收脚本 03/04 判据不得放空、不得误命中。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const chk = require('./helpers/codeagent-acceptance-checks');

// ---- P1-1：运行方式按 Hub 会话字段 codeagentRunMode 判，不按「终端没命令 + 有启动记录」反猜 ----
test('P1-1 PTY 会话漏传全部启动参数时不得被当成 serve（参数检查不能被跳过）', () => {
  assert.strictEqual(chk.decideServeMode({ typed: 'PS>codeagent', launchLogged: true, runMode: '' }), false);
  assert.strictEqual(chk.decideServeMode({ typed: 'PS>codeagent', launchLogged: true, runMode: 'pty' }), false);
});
test('P1-1 Hub 报 codeagentRunMode=serve 才是 serve', () => {
  assert.strictEqual(chk.decideServeMode({ typed: '', launchLogged: false, runMode: 'serve' }), true);
});

// ---- P1-2：启动画面认不出模型时不得空过；Hub 侧两个回显不算两个独立来源 ----
const hub = { model: 'deepseek-v4.1-flash-1017', source: '启动记录 model' };
test('P1-2 serve 会话画面认不出模型（onScreen 空）必须判红', () => {
  assert.throws(() => chk.checkModels({ serveMode: true, version: '1.2616.01', launched: hub, shown: 'deepseek-v4.1-flash-1017', onScreen: '' }), /画面/);
});
test('P1-2 1.2615 起的画面（显示模型名）认不出模型也判红，PTY 方式同样', () => {
  assert.throws(() => chk.checkModels({ serveMode: false, version: '1.2615.02.05', launched: hub, shown: 'deepseek-v4.1-flash-1017', onScreen: '' }), /画面/);
});
test('P1-2 PTY 方式只靠配置目录 settings.json、没有 Hub 侧来源也没有画面时判红', () => {
  assert.throws(() => chk.checkModels({ serveMode: false, version: '', launched: { model: 'deepseek-v4.1-flash-1017', source: '配置目录 settings.json（沿用）' }, shown: '', onScreen: '' }));
});
test('P1-2 画面模型与 Hub 侧一致时通过，不一致判红', () => {
  assert.strictEqual(chk.checkModels({ serveMode: true, version: '1.2616.01', launched: hub, shown: 'deepseek-v4.1-flash-1017', onScreen: 'DeepSeek-V4.1-Flash-1017' }), 'deepseek-v4.1-flash-1017');
  assert.throws(() => chk.checkModels({ serveMode: true, version: '1.2616.01', launched: hub, shown: 'deepseek-v4.1-flash-1017', onScreen: 'GLM-5.3-CodeAgent-Auto' }), /不一致/);
});

// ---- P2-1：画面模型在保留空白的原始行上取，不吞后续词、不被公告截胡 ----
test('P2-1 版本号后的模型名不粘连后续词', () => {
  assert.strictEqual(chk.screenModel('  信息由AI生成，可能有误，请注意核实   1.2615.02.05  DeepSeek-V4.1-Flash-1017\n  Bypass permissions on'), 'DeepSeek-V4.1-Flash-1017');
  assert.strictEqual(chk.screenModel('  1.2616.01\n  GLM-5.3-CodeAgent-Auto\nTips: use /help'), 'GLM-5.3-CodeAgent-Auto');
});
test('P2-1 顶部公告里提到的模型名不算画面模型', () => {
  assert.strictEqual(chk.screenModel('📢 新上线 GLM-5.3 欢迎试用\n  1.2616.01  DeepSeek-V4.1-Flash-1017\n> '), 'DeepSeek-V4.1-Flash-1017');
});
test('P2-1 底栏状态行的模型名可作画面来源', () => {
  assert.strictEqual(chk.screenModel('> \n  ? for shortcuts | Qwen3.6-Plus  @ work-a'), 'Qwen3.6-Plus');
});

// ---- P2-2：启动记录精确匹配 event=launch 与会话号 ----
test('P2-2 不把 event=launch-settings-released / launch-model 当启动记录', () => {
  const log = [
    '2026-12-13T00:00:00.000Z event=launch session=abcd1234 account=a kind=codeagent requested=(default) model=deepseek-v4.1-flash-1017 settings=-',
    '2026-12-13T00:00:05.000Z event=launch-settings-released session=abcd1234',
    '2026-12-13T00:00:06.000Z event=launch-model session=abcd1234 model=x',
  ].join('\n');
  assert.match(chk.pickLaunchLine(log, 'abcd1234-ffff'), /model=deepseek-v4\.1-flash-1017/);
  assert.strictEqual(chk.pickLaunchLine('2026-12-13T00:00:00.000Z event=launch session=abcd12345 model=y', 'abcd1234'), '');
});

// ---- P1-3：04 只在本轮工作目录对应的桶里找记录，且要求本轮唯一标识 ----
function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'c26-p13-'));
  const configDir = path.join(base, 'cac');
  const projects = path.join(configDir, 'projects');
  const workA = path.join(base, 'hub-acceptance-NEW111', 'work-a');
  fs.mkdirSync(workA, { recursive: true });
  return { base, configDir, projects, workA };
}
const line = text => JSON.stringify({ type: 'user', message: { content: text } }) + '\n';
test('P1-3 旧轮验收桶里同 ID 的记录不得被当成本轮记录', () => {
  const f = fixture();
  const oldUuid = '11111111-2222-3333-4444-555555555555';
  const oldBucket = path.join(f.projects, 'C--Users-x-hub-acceptance-OLD999-work-a');
  fs.mkdirSync(oldBucket, { recursive: true });
  fs.writeFileSync(path.join(oldBucket, oldUuid + '.jsonl'), line('只回复 ACCEPT-1 这几个字符，不要做别的事。'));
  try { assert.strictEqual(chk.findTurnTranscript({ cc: oldUuid, cwd: f.workA, configDir: f.configDir }), null); }
  finally { fs.rmSync(f.base, { recursive: true, force: true }); }
});
test('P1-3 本轮桶里的记录能找到', () => {
  const f = fixture();
  const uuid = 'aaaaaaaa-2222-3333-4444-555555555555';
  const bucket = path.join(f.projects, f.workA.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(bucket, { recursive: true });
  fs.writeFileSync(path.join(bucket, uuid + '.jsonl'), line('x'));
  try { assert.strictEqual(chk.findTurnTranscript({ cc: uuid, cwd: f.workA, configDir: f.configDir }), path.join(bucket, uuid + '.jsonl')); }
  finally { fs.rmSync(f.base, { recursive: true, force: true }); }
});
test('P1-3 记录内容必须带本轮唯一标识，只有固定文案 ACCEPT-1 不算', () => {
  assert.strictEqual(chk.transcriptHasTurn(['只回复 ACCEPT-1 这几个字符，不要做别的事。'], { marker: 'ACCEPT-1', runTag: 'Zx9Q2a' }), false);
  assert.strictEqual(chk.transcriptHasTurn(['只回复 ACCEPT-1 这几个字符，不要做别的事。（验收 Zx9Q2a）'], { marker: 'ACCEPT-1', runTag: 'Zx9Q2a' }), true);
});

// ---- 绿区 r2 实测补充：画面上的「New version available: 1.2616.01.」是更新提示，不是运行版本，也不是模型行 ----
test('更新提示行不当版本行：模型从真正的版本行取', () => {
  assert.strictEqual(chk.screenModel('New version available: 1.2616.01.\n  GLM-5.3-Promo\n  1.2615.02.05  DeepSeek-V4.1-Flash-1017\n> '), 'DeepSeek-V4.1-Flash-1017');
});
test('运行版本按 --version 取，忽略画面上的更新提示', () => {
  assert.strictEqual(chk.runningVersion('1.2615.02.05 (codeAgentCLI)', 'New version available: 1.2616.01.\n 1.2615.02.05 x'), '1.2615.02.05');
  assert.strictEqual(chk.runningVersion('', 'New version available: 1.2616.01.\n 1.2615.02.05 x'), '1.2615.02.05');
  assert.strictEqual(chk.runningVersion('', 'New version available: 1.2616.01.'), '');
});
