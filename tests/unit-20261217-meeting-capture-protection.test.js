'use strict';
// 2026-12-17 用户现场：云会议窗口 CloudMeeting 被会议软件设了防录屏（GetWindowDisplayAffinity 读回 0x11 = WDA_EXCLUDEFROMCAPTURE），
// 会议页把它当「推荐」默认选中，缩略图空白、开始时报「画面暂时读不到…已释放并重试过一次」，用户不知道为什么、也没有可走的路。
// 12-17 确认：是会议发起人开了加密（防截屏），属公司安全控制，Hub 不得以任何方式绕过、不做兜底抓画面。
// 修法（12-17 定 B）：取列表时并行认出开了防录屏的窗口并打标（不标推荐、卡片标「防录屏」，默认选择不变）；
// 会议窗口开了防录屏（加密会议）就一律不录（画面和声音都不录，选屏幕也不录），只提示「这场会议开了加密，HUB-H 不录制；请会后使用会议自带纪要」，不亮「释放并重试」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const cp = require('../core/company-assistant/capture-protection');
const pick = require('../renderer/meeting-source-pick');

// 用户当时的列表形状（窗口名、编号格式与 desktopCapturer 一致；句柄取自现场只读查询）。
const fieldList = [
  { id: 'screen:0:0', name: '屏幕 1' }, { id: 'screen:1:0', name: '屏幕 2' }, { id: 'screen:2:0', name: '屏幕 3' },
  { id: 'window:136146:0', name: 'CloudMeeting' }, { id: 'window:197836:0', name: 'WeLinkPC' },
];

function fakeSpawn(behavior) {
  const calls = [];
  const spawnFn = (file, args, opts) => {
    calls.push({ file, args, opts });
    const child = new EventEmitter();
    child.exitCode = null; child.kill = () => { child.killed = true; };
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    setImmediate(() => behavior(child));
    return child;
  };
  return { spawnFn, calls };
}

test('回归：开了防录屏的 CloudMeeting 不再标「推荐」（旧代码照样推荐，开始后只报「暂时读不到…释放并重试」）；默认选择不变', () => {
  const marked = cp.markProtected(fieldList, new Map([['136146', 0x11]]));
  const ranked = pick.rankSources(marked);
  assert.equal(ranked[0].name, 'CloudMeeting');
  assert.equal(ranked[0].protected, true);
  assert.equal(ranked[0].recommended, false);
  assert.equal(pick.initialSource(ranked, ''), 'window:136146:0', '不改默认、不自动换来源');
});

test('没有防录屏时行为不变：CloudMeeting 推荐并默认选中；手动选过的保留', () => {
  const ranked = pick.rankSources(cp.markProtected(fieldList, new Map()));
  assert.equal(ranked[0].recommended, true);
  assert.equal(pick.initialSource(ranked, ''), 'window:136146:0');
  assert.equal(pick.initialSource(ranked, 'screen:1:0'), 'screen:1:0');
  assert.deepEqual(Object.keys(pick).sort(), ['initialSource', 'meetingRank', 'rankSources'], '没有新增自动换来源的接口');
});

test('句柄解析与打标：只认 window:<句柄>:，屏幕不打标，不改原数组', () => {
  assert.equal(cp.hwndOf('window:136146:0'), '136146');
  assert.equal(cp.hwndOf('screen:0:0'), '');
  assert.equal(cp.hwndOf(undefined), '');
  const out = cp.markProtected(fieldList, new Map([['136146', 17], ['0', 17]]));
  assert.equal(out.filter(s => s.protected).length, 1);
  assert.equal(fieldList[3].protected, undefined);
  assert.deepEqual(cp.markProtected(null, new Map()), []);
});

test('输出解析：只取标记行；affinity 为 0 不算；没有标记行算读失败', () => {
  assert.deepEqual([...cp.parseOutput('noise\r\nHUBPROTECT 136146=17 99=1 5=0\r\n')], [['136146', 17], ['99', 1]]);
  assert.equal(cp.parseOutput('HUBPROTECT').size, 0);
  assert.equal(cp.parseOutput('garbage'), null);
});

test('读取：隐藏 PowerShell（-WindowStyle Hidden + windowsHide），成功、失败、超时、非 Windows 都不抛', async () => {
  const ok = fakeSpawn(c => { c.stdout.emit('data', 'HUBPROTECT 136146=17\n'); c.emit('close', 0); });
  const r1 = await cp.readProtectedWindows({ platform: 'win32', spawnFn: ok.spawnFn });
  assert.equal(r1.map.get('136146'), 17); assert.equal(r1.error, '');
  assert.equal(ok.calls[0].file, 'powershell.exe');
  assert.ok(ok.calls[0].args.includes('-WindowStyle') && ok.calls[0].args.includes('Hidden'));
  assert.equal(ok.calls[0].opts.windowsHide, true);
  const partial = fakeSpawn(c => { c.stdout.emit('data', 'HUBPROTECT 136146=17\n'); c.emit('close', 1); });
  assert.equal((await cp.readProtectedWindows({ platform: 'win32', spawnFn: partial.spawnFn })).map.size, 0, '异常退出不采信部分输出');
  const bad = fakeSpawn(c => { c.stdout.emit('data', 'Add-Type 失败'); c.emit('close', 1); });
  const r2 = await cp.readProtectedWindows({ platform: 'win32', spawnFn: bad.spawnFn });
  assert.equal(r2.map.size, 0); assert.match(r2.error, /没有给出结果/);
  const hang = fakeSpawn(() => {});
  const r3 = await cp.readProtectedWindows({ platform: 'win32', spawnFn: hang.spawnFn, timeoutMs: 30 });
  assert.equal(r3.map.size, 0); assert.match(r3.error, /秒没有结果/);
  const r4 = await cp.readProtectedWindows({ platform: 'win32', spawnFn: () => { throw new Error('ENOENT'); } });
  assert.equal(r4.map.size, 0); assert.match(r4.error, /ENOENT/);
  let spawned = 0;
  const r5 = await cp.readProtectedWindows({ platform: 'darwin', spawnFn: () => { spawned++; } });
  assert.equal(r5.map.size, 0); assert.equal(spawned, 0);
});

test('逐窗复核：一个进程查完；只有系统明确读回才给结果；窗口不在、读失败、异常退出、超时都算核不出来', async () => {
  const run = async (behavior, extra = {}) => cp.readWindowsAffinity(['136146', '200'], { platform: 'win32', spawnFn: fakeSpawn(behavior).spawnFn, ...extra });
  const ok = await run(c => { c.stdout.emit('data', 'HUBONE 136146 17\nHUBONE 200 0\n'); c.emit('close', 0); });
  assert.deepEqual(ok.get('136146'), { affinity: 17 }); assert.deepEqual(ok.get('200'), { affinity: 0 });
  const mixed = await run(c => { c.stdout.emit('data', 'HUBONE 136146 fail\nHUBONE 200 gone\n'); c.emit('close', 0); });
  assert.match(mixed.get('136146').error, /没读出/); assert.match(mixed.get('200').error, /不在了/);
  const missing = await run(c => { c.stdout.emit('data', 'HUBONE 136146 17\n'); c.emit('close', 0); });
  assert.match(missing.get('200').error, /没有给出/, '没回结果的窗口算核不出来，不算没保护');
  assert.match((await run(c => { c.stdout.emit('data', 'HUBONE 136146 0\n'); c.emit('close', 1); })).get('136146').error, /进程退出/);
  assert.match((await run(() => {}, { timeoutMs: 30 })).get('200').error, /秒没有结果/);
  const calls = fakeSpawn(c => c.emit('close', 0));
  await cp.readWindowsAffinity(['1; Remove-Item x', '42'], { platform: 'win32', spawnFn: calls.spawnFn });
  const script = Buffer.from(calls.calls[0].args.at(-1), 'base64').toString('utf16le');
  assert.match(script, /@\(42\)/); assert.doesNotMatch(script, /Remove-Item/, '只接受数字，拼不进命令');
  assert.ok(calls.calls[0].args.includes('Hidden') && calls.calls[0].opts.windowsHide === true);
  assert.equal((await cp.readWindowsAffinity([])).size, 0);
});

test('枚举全部窗口时带标题：列表里还没有的新会议窗口开了防录屏也认得出；别的程序开了不算加密会议', () => {
  const b64 = t => Buffer.from(t, 'utf8').toString('base64');
  const map = cp.parseOutput(`HUBPROTECT 9001=17=${b64('CloudMeeting - 周例会')} 9002=1=${b64('某个看图软件')} 9003=0=${b64('云会议')}`);
  assert.equal(map.get('9001'), 17); assert.equal(map.get('9002'), 1); assert.equal(map.has('9003'), false, '保护值 0 不算');
  assert.equal(map.titles.get('9001'), 'CloudMeeting - 周例会');
  assert.equal(cp.hasProtectedMeeting(map), true);
  assert.equal(cp.hasProtectedMeeting(cp.parseOutput(`HUBPROTECT 9002=1=${b64('某个看图软件')}`)), false);
  assert.equal(cp.hasProtectedMeeting(cp.parseOutput('HUBPROTECT 9001=17')), false, '没有标题时不臆断');
  assert.equal(cp.hasProtectedMeeting(null), false);
  const failed = cp.parseOutput(`HUBPROTECT 9004=F=${b64('CloudMeeting')} 9005=F=${b64('记事本')}`);
  assert.equal(failed.has('9004'), false); assert.ok(failed.failed.has('9004') && failed.failed.has('9005'));
  assert.equal(cp.hasProtectedMeeting(failed), null, '会议窗口没读出保护值：说不准，不当成没有（审查 B2-P1-2）');
  assert.equal(cp.hasProtectedMeeting(cp.parseOutput(`HUBPROTECT 9005=F=${b64('记事本')}`)), false, '非会议窗口读不出不影响');
  assert.equal(cp.hasProtectedMeeting(cp.parseOutput(`HUBPROTECT 9004=F=${b64('CloudMeeting')} 9001=17=${b64('云会议')}`)), true);
});

test('刷新时识别没做成：同一窗口沿用上次的防录屏标记（审查 B-P1-2）；开始前必查全部窗口（B-P1-1）；续录/释放并重试先判加密（B-P1-3）', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-meeting-page.js'), 'utf8');
  assert.match(page, /const unsure = new Set\(r\.protectionKnown === false \? \(r\.sources \|\| \[\]\)\.map\(s => s\.id\) : \(r\.unknownIds \|\| \[\]\)\);/);
  assert.match(page, /sourceList = rankSources\(\(r\.sources \|\| \[\]\)\.map\(s => unsure\.has\(s\.id\) && before\.get\(s\.id\) \? \{ \.\.\.s, protected: true \} : s\)\);/, '整体失败或单窗没读出：沿用上次标记（审查 B2-P1-2）');
  assert.match(page, /if \(now\?\.encrypted === true\) encryptedSeen = true; else if \(now\?\.encrypted === false\) encryptedSeen = false;\s*if \(encryptedSeen \|\| encryptedMeeting\(\)\) throw protectedError\(\);/, '核出过加密会议，下次核不出来仍挡（审查 B2-P1-1）');
  const gateFn = page.slice(page.indexOf('async function protectionGate('), page.indexOf('// 「释放并重试」'));
  assert.doesNotMatch(gateFn, /if \(!ids\.length\) return;/, '选屏幕、列表里没有会议窗口也要查');
  const cont = page.slice(page.indexOf('async function continueInterrupted('), page.indexOf('async function openDevices('));
  assert.ok(cont.indexOf("await protectionGate('')") > 0 && cont.indexOf("await protectionGate('')") < cont.indexOf('现在找不到了'), '续录先判加密，再说原窗口找不到');
  const retry = page.slice(page.indexOf('async function releaseAndRetry('), page.indexOf('async function autoStopIfDue('));
  assert.ok(retry.indexOf("await protectionGate('')") > 0 && retry.indexOf("await protectionGate('')") < retry.indexOf('现在找不到了'), '释放并重试先判加密');
  const ipc = fs.readFileSync(path.join(__dirname, '..', 'core', 'company-assistant', 'meeting-ipc.js'), 'utf8');
  assert.match(ipc, /protectionKnown: !error/);
  assert.match(ipc, /encrypted: all\.error \? null : cp\.hasProtectedMeeting\(all\.map\)/);
});

test('会议页接线（B）：会议窗口开了防录屏就一律不录、只给一句话；不亮释放并重试；无「改用整个屏幕」；不抠窗口不改显示设置', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-meeting-page.js'), 'utf8');
  assert.match(page, /const PROTECTED_TEXT = '这场会议开了加密，HUB-H 不录制；请会后使用会议自带纪要';/);
  const open = page.slice(page.indexOf('async function openDevices('), page.indexOf('const PROTECTED_TEXT'));
  assert.ok(open.indexOf('await protectionGate(selected);') >= 0 && open.indexOf('await protectionGate(selected);') < open.indexOf('await next.open(selected, audio)'), '打开设备前先过加密检查（开始和继续录制都走这里）');
  assert.match(open, /message\('共享画面打不开，正在查看是哪类程序占着…'\)/, '无保护的占用路径提示与原来一致');
  assert.match(open, /timer2 = setTimeout\(\(\) => r\(null\), 1000\)/, '查完占用程序后最多再等 1 秒');
  assert.ok(open.lastIndexOf('throw protectedError(') < open.indexOf("el('release-retry').hidden = false"), '认出防录屏时在亮「释放并重试」之前就结束');
  const gateFn = page.slice(page.indexOf('async function protectionGate('), page.indexOf('// 「释放并重试」'));
  assert.match(gateFn, /sourceList\.filter\(isMeetingWindow\)/, '会议窗口都核，不只核所选来源（选屏幕也挡）');
  assert.match(gateFn, /if \(typeof v !== 'boolean' \|\| !src \|\| !!src\.protected === v\) continue; \/\/ 核不出来：保留原标记/, '核不出来时已标的仍挡住');
  assert.match(gateFn, /if \(encryptedSeen \|\| encryptedMeeting\(\)\) throw protectedError\(\);/, '列表里没有的新加密会议也挡（审查 B-P1-1）');
  assert.match(gateFn, /setTimeout\(\(\) => r\(null\), 3000\)/, '复核最多等 3 秒');
  const startOp = page.slice(page.indexOf("if (op === 'start' || op === 'start-without-asr') {"), page.indexOf("if (op === 'start' && !state?.asr?.ready)"));
  assert.match(startOp, /await protectionGate\(selected\)/, '在「只录不转写」确认之前就挡住');
  assert.match(page, /if \(!capture\?\.running\) \{ if \(encryptedMeeting\(\)\) \{ el\('release-retry'\)\.hidden = true; message\(PROTECTED_TEXT\); \}/, '刷新后会议开了加密：说一句、收起「释放并重试」，不自动换来源');
  assert.doesNotMatch(page, /use-screen|useScreen|改用整个屏幕/, '不提供改录整屏');
  const tpl = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-meeting-template.js'), 'utf8');
  assert.doesNotMatch(tpl, /use-screen/);
  const ipc = fs.readFileSync(path.join(__dirname, '..', 'core', 'company-assistant', 'meeting-ipc.js'), 'utf8');
  const sources = ipc.slice(ipc.indexOf("'meeting-sources'"), ipc.indexOf("'meeting-protection-check'"));
  assert.ok(sources.indexOf('readProtectedWindows()') < sources.indexOf('desktopSources().read('), '和取列表并行，不拉长刷新');
  assert.match(sources, /setTimeout\(\(\) => r\(\{ map: new Map\(\), error: '列表取好 0\.5 秒后识别还没结果，本次不标' \}\), 500\)/, '列表取好后最多再等 0.5 秒');
  assert.match(ipc, /\[id, x && !x\.error \? x\.affinity !== 0 : null\]/, '核不出来回 null，不回 false');
  const mod = fs.readFileSync(path.join(__dirname, '..', 'core', 'company-assistant', 'capture-protection.js'), 'utf8');
  assert.doesNotMatch(mod, /SetWindowDisplayAffinity\(/, '生产代码只读保护状态，从不设置或改动');
});

test('真机：能认出设了 WDA_EXCLUDEFROMCAPTURE 的真实窗口', { skip: process.platform !== 'win32' }, async () => {
  const { spawn } = require('node:child_process');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(__dirname, 'helpers', 'protected-window.ps1'), '-Seconds', '30'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const hwnd = await new Promise((resolve, reject) => {
      let out = ''; const t = setTimeout(() => reject(new Error('测试窗口 20 秒没起来')), 20000);
      child.stdout.on('data', d => { out += d; const m = /HWND (\d+) AFFINITY (\d+)/.exec(out); if (m) { clearTimeout(t); resolve(m); } });
      child.on('close', code => { clearTimeout(t); reject(new Error('测试窗口进程退出 ' + code)); });
    });
    assert.equal(hwnd[2], '17', '系统读回 0x11');
    const r = await cp.readProtectedWindows();
    assert.equal(r.error, '');
    assert.equal(r.map.get(hwnd[1]), 17);
  } finally { try { child.kill(); } catch { /* 已退出 */ } }
});
