'use strict';
// 本机 Outlook 全历史邮件只读检索（core/outlook-mail/，2026-12-10，用户 12-09 拍板 A+B）：
// 怠速零开销、100% 只读（脚本静态扫描 + 模型工具断言）、真机避坑口径、零配置发现、授权与冷却、出处卡、草稿只弹窗不发送、会话挂载规则。
// 测试环境没有真实 Outlook：COM 适配层用 tests/fixtures/fake-outlook.js 注入。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createFakeOutlook } = require('./fixtures/fake-outlook');

const ROOT = path.join(__dirname, '..');
const OM = path.join(ROOT, 'core', 'outlook-mail');
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'olm-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const makeGate = (t, extra = {}) => require('../core/outlook-mail/gate').createOutlookMailGate({ dataDir: tmp(t), env: { CLAUDE_HUB_OUTLOOK_MAIL: '1' }, ...extra });
const makeService = (t, { fake = createFakeOutlook(), confirm = async () => true, consent = true, now = Date.now, denyCooldownMs } = {}) => {
  const gate = makeGate(t);
  if (consent) gate.saveSettings({ consent: true });
  const svc = gate.service({ adapter: fake, confirm, now, ...(denyCooldownMs != null ? { denyCooldownMs } : {}) });
  return { gate, svc, fake };
};

test('怠速零开销：子进程里只加载门面与会话挂载判断，0 定时器、0 子进程、检索服务和 PowerShell 适配层都不进 require.cache', () => {
  const src = `
    const cp = require('node:child_process'); const counts = { interval: 0, timeout: 0, spawn: 0 };
    const oi = global.setInterval, ot = global.setTimeout;
    global.setInterval = (...a) => { counts.interval++; return oi(...a); };
    global.setTimeout = (...a) => { counts.timeout++; return ot(...a); };
    for (const k of ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync']) { const o = cp[k]; cp[k] = (...a) => { counts.spawn++; return o(...a); }; }
    const g1 = require(${JSON.stringify(path.join(OM, 'gate.js'))}).createOutlookMailGate({ dataDir: ${JSON.stringify(os.tmpdir())}, env: {}, platform: 'win32', existsSync: () => false });
    const g2 = require(${JSON.stringify(path.join(OM, 'gate.js'))}).createOutlookMailGate({ dataDir: ${JSON.stringify(os.tmpdir())}, env: { ProgramFiles: 'C:/PF' }, platform: 'win32', existsSync: p => /OUTLOOK\\.EXE$/.test(p) });
    for (let i = 0; i < 100; i++) { g1.available(); g1.enabled(); g2.available(); }
    require(${JSON.stringify(path.join(OM, 'tool-defs.js'))});
    const loaded = f => Object.keys(require.cache).some(k => k.endsWith(f));
    process.stdout.write(JSON.stringify({ counts, a1: g1.available(), a2: g2.available(), loaded: ['service.js', 'com-adapter.js', 'ps-scripts.js', 'md-to-outlook.js'].filter(loaded), svcLoaded: g1.loaded() || g2.loaded() }));`;
  const r = spawnSync(process.execPath, ['-e', src], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.counts, { interval: 0, timeout: 0, spawn: 0 });
  assert.equal(out.a1, false, '没装经典 Outlook：不可用');
  assert.equal(out.a2, true, '只凭安装路径判断可用');
  assert.deepEqual(out.loaded, []);
  assert.equal(out.svcLoaded, false);
});

test('怠速零开销：源码里没有 setInterval / fs.watch / 常驻进程；门面只依赖 node:fs 与 node:path', () => {
  for (const f of fs.readdirSync(OM)) {
    const src = fs.readFileSync(path.join(OM, f), 'utf8');
    assert.doesNotMatch(src, /setInterval\s*\(|\bfs\.watch(File)?\s*\(/, f);
    assert.doesNotMatch(src, /detached\s*:\s*true|DETACHED_PROCESS|pythonw/, f);
  }
  const gate = fs.readFileSync(path.join(OM, 'gate.js'), 'utf8');
  const top = [...gate.matchAll(/^const .*?require\('([^']+)'\)/gm)].map(m => m[1]);
  assert.deepEqual(top.sort(), ['node:fs', 'node:path']);
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.match(main, /require\('\.\/core\/outlook-mail\/gate'\)/);
  assert.doesNotMatch(main, /require\('\.\/core\/outlook-mail\/(service|com-adapter|ps-scripts)'\)/, 'main.js 不直接加载检索服务');
});

test('100% 只读：PowerShell 脚本里没有移动、复制、删除、保存、发送、回复、转发、改已读；不用 @SQL / LIKE；用无参 GetTable 与 SenderName', () => {
  const { SCRIPTS } = require('../core/outlook-mail/ps-scripts');
  const all = Object.values(SCRIPTS).join('\n');
  for (const bad of [/\.Send\s*\(/i, /\.Move\s*\(/i, /\.Copy\s*\(/i, /\.Delete\s*\(/i, /\.Save\s*\(/i, /\.SaveAs\s*\(/i, /\.Reply(All)?\s*\(/i, /\.Forward\s*\(/i,
    /UnRead/i, /@SQL/i, /ci_phrasematch/i, /\bLIKE\b/, /RemoveStore/i, /\.Restrict\s*\(/i, /\.Find\s*\(/i]) assert.doesNotMatch(all, bad, String(bad));
  assert.match(SCRIPTS.search, /\.GetTable\(\)/, '无参 GetTable()');
  assert.match(SCRIPTS.search, /'SenderName'/);
  assert.match(SCRIPTS.search, /\$r\.Item\(1\)/, 'Row.Item 下标从 1 开始');
  assert.match(SCRIPTS.search, /打不开（可能加密或损坏），已跳过/);
  assert.match(SCRIPTS.mount, /Test-Path -LiteralPath \$p -PathType Leaf/, '挂载前必须确认文件存在（AddStore 遇到不存在的路径会新建空 PST）');
  // 写入/变更动作（附件另存、草稿弹窗、挂载 PST）全都不暴露给模型，仅限用户在界面点击触发（草稿只 Display，不 Send/Save）。
  assert.equal((all.match(/SaveAsFile/g) || []).length, 1);
  assert.match(SCRIPTS.draft, /\$m\.Display\(\$false\)/);
  // 全项目里邮件相关代码都不实现发送。
  for (const f of ['service.js', 'com-adapter.js', 'ipc.js', 'mcp.js']) assert.doesNotMatch(fs.readFileSync(path.join(OM, f), 'utf8'), /\.Send\s*\(/, f);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'renderer', 'company-assistant-outlook.js'), 'utf8'), /\.Send\s*\(|outlook-send/);
});

test('必改1：暴露给模型的 Outlook 工具严格只读，没有任何写入类工具（含 tool-defs / 普通 MCP / 助理 MCP / toolloop / HubTools）', async t => {
  const { OUTLOOK_TOOLS, OUTLOOK_TOOL_NAMES } = require('../core/outlook-mail/tool-defs');
  assert.deepEqual(OUTLOOK_TOOL_NAMES, ['outlook_mail_search', 'outlook_mail_read']);
  assert.ok(OUTLOOK_TOOLS.every(tool => tool.annotations?.readOnlyHint === true), '全部暴露给模型的 Outlook 工具必须声明 readOnlyHint: true');
  assert.ok(!OUTLOOK_TOOL_NAMES.some(n => /attach|extract|write|save|draft|send|mount|open|delete|move/i.test(n)), '工具名中不含任何写入类动作');

  // 普通会话 MCP
  const { handle } = require('../core/outlook-mail/mcp');
  const mcpList = await handle({ method: 'tools/list' });
  assert.deepEqual(mcpList.tools.map(x => x.name), ['outlook_mail_search', 'outlook_mail_read']);
  assert.ok(mcpList.tools.every(x => x.annotations?.readOnlyHint === true));
  const rejected = await handle({ method: 'tools/call', params: { name: 'outlook_mail_attachments', arguments: { id: 'olm:0123456789' } } }, async () => { throw new Error('不该转发'); });
  assert.equal(rejected.isError, true);

  // toolloop 工具构造
  const { buildTools } = require('../core/company-assistant/toolloop-job');
  const gate = makeGate(t);
  gate.saveSettings({ consent: true });
  gate.service({ adapter: createFakeOutlook() });
  const tools = hubTools(t, { gate, toolsets: { a1: 'desk' } });
  const built = buildTools({ feature: 'desk', hubTools: tools, callerId: 'a1' });
  const olBuilt = built.filter(x => x.name.startsWith('outlook_'));
  assert.deepEqual(olBuilt.map(x => x.name), ['outlook_mail_search', 'outlook_mail_read']);
  assert.ok(olBuilt.every(x => x.sideEffect({}) === 'none'), 'toolloop 里 Outlook 工具全部无副作用');
  assert.ok(olBuilt.every(x => x.timeoutMs === 65000), 'toolloop 里 outlook_mail_* 超时 65 秒');

  // HubTools.invoke 拒绝 outlook_mail_attachments
  await assert.rejects(tools.invoke({ name: 'outlook_mail_attachments', arguments: { id: 'olm:0123456789' }, callerSessionId: 'a1' }), /没有挂这个工具|未知工具|只有公司助理/);
  // service 不再暴露 toolAttachments
  assert.equal(gate.service().toolAttachments, undefined);
});

test('隐私：检索服务、适配层、IPC、MCP 不写日志', () => {
  for (const f of ['service.js', 'com-adapter.js', 'ipc.js', 'mcp.js', 'md-to-outlook.js', 'ps-scripts.js', 'gate.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(OM, f), 'utf8'), /console\.(log|info|warn|error|debug)|appendFileSync|createWriteStream/, f);
  }
});

test('适配层：无窗口 STA PowerShell，输入走环境变量 base64，取最后一行 JSON；失败、超时、取消都给人话；并发串行排队', async () => {
  const { runPs, createComAdapter } = require('../core/outlook-mail/com-adapter');
  const seen = [];
  const fakeSpawn = (stdout, code = 0, hang = false) => (cmd, args, opts) => {
    seen.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    child.stderr = { resume() {} }; child.kill = () => { child.killed = true; };
    if (!hang) setImmediate(() => { child.stdout.emit('data', stdout); child.emit('close', code); });
    return child;
  };
  const r = await runPs('stores', { a: '中文' }, { spawnImpl: fakeSpawn('噪声\n{"ok":true,"stores":[{"name":"x"}]}\n') });
  assert.deepEqual(r.stores, [{ name: 'x' }]);
  const { cmd, args, opts } = seen[0];
  assert.equal(cmd, 'powershell.exe');
  assert.ok(args.includes('-STA') && args.includes('-NonInteractive'));
  assert.equal(args[args.indexOf('-WindowStyle') + 1], 'Hidden');
  assert.equal(opts.windowsHide, true);
  assert.equal(opts.detached, undefined);
  assert.deepEqual(JSON.parse(Buffer.from(opts.env.HUB_OLM_INPUT, 'base64').toString('utf8')), { a: '中文' });
  assert.ok(!Buffer.from(args[args.length - 1], 'base64').toString('utf16le').includes('中文'), '输入不拼进脚本文本');
  await assert.rejects(runPs('stores', {}, { spawnImpl: fakeSpawn('{"ok":false,"error":"Class not registered 80040154"}', 1) }), /本机没有经典版 Outlook/);
  await assert.rejects(runPs('stores', {}, { spawnImpl: fakeSpawn('', 1) }), /Outlook 没有返回结果/);
  await assert.rejects(runPs('stores', {}, { spawnImpl: fakeSpawn('', 0, true), timeoutMs: 30 }), /超过 0 秒没有返回|超过 \d+ 秒没有返回/);
  await assert.rejects(runPs('rm-rf', {}, { spawnImpl: fakeSpawn('') }), /未知的 Outlook 操作/);

  // AbortSignal 取消时杀子进程
  let abortedChild = null;
  const ac = new AbortController();
  const hangSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    child.stderr = { resume() {} }; child.kill = () => { child.killed = true; };
    abortedChild = child;
    return child;
  };
  const pAbort = runPs('search', {}, { spawnImpl: hangSpawn, signal: ac.signal, timeoutMs: 5000 });
  ac.abort();
  await assert.rejects(pAbort, e => e.name === 'AbortError');
  assert.equal(abortedChild.killed, true, '取消时立刻终止 PowerShell 子进程');

  // 并发调用串行排队：同一时刻最多跑 1 个 PowerShell
  let running = 0, peak = 0;
  const serialSpawn = () => {
    running++;
    peak = Math.max(peak, running);
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    child.stderr = { resume() {} }; child.kill = () => {};
    setTimeout(() => {
      running--;
      child.stdout.emit('data', '{"ok":true,"stores":[]}\n');
      child.emit('close', 0);
    }, 15);
    return child;
  };
  const adapter = createComAdapter({ spawnImpl: serialSpawn });
  await Promise.all([adapter.stores(), adapter.stores(), adapter.stores()]);
  assert.equal(peak, 1, 'COM 调用串行排队，峰值并发为 1');
});

test('零配置发现：主邮箱 + 已挂载归档徽章、加密库如实标出、未挂载 .pst 去重后提示一键纳入', async t => {
  const { svc, fake } = makeService(t);
  const s = await svc.status();
  assert.equal(s.ok, true);
  assert.equal(s.stores.length, 8);
  assert.deepEqual(s.badges, ['✓ 主邮箱', '✓ 2024Q1~2025Q3 归档 (6 个)', '⚠ 1 个打不开（可能加密或损坏）']);
  assert.deepEqual(s.unmounted.map(f => f.name), ['2023Q4.pst'], '已挂载的不重复提示');
  const m = await svc.mount(['D:\\归档\\2023Q4.pst', 'relative.pst', 'C:\\x.txt']);
  assert.deepEqual(m.mounted, ['D:\\归档\\2023Q4.pst']);
  assert.deepEqual(fake.calls.find(c => c[0] === 'mount'), ['mount', 1], '只把绝对路径的 .pst 交给 Outlook');
});

test('快搜：多词关键词、发件人、时间段、跨归档按时间倒序；加密库跳过并如实标出；search 不再先单独跑一次 stores()', async t => {
  const { svc, fake } = makeService(t);
  const r = await svc.search({ keyword: 'rrm 调度' });
  assert.deepEqual(r.items.map(c => c.subject), ['RRM 调度周报 第 49 周', 'Re: RRM 调度 参数讨论']);
  assert.equal(r.items[0].store, '主邮箱');
  assert.equal(r.items[1].store, '2024Q3 归档');
  assert.match(r.items[0].id, /^olm:[0-9a-f]{10}$/);
  assert.deepEqual(r.skipped, ['加密 归档']);
  assert.equal(fake.calls.filter(c => c[0] === 'stores').length, 0, 'search 不再冗余调用 stores()');
  assert.equal((await svc.search({ sender: '王' })).items[0].subject, 'MSG 立项评审材料');
  assert.deepEqual((await svc.search({ from: '2025', to: '2025-06' })).items.map(c => c.subject), ['年度预算']);
  await assert.rejects(svc.search({}), /至少给一个条件/);
  await assert.rejects(svc.search({ from: '2025-05-01', to: '2025-01-01' }), /开始时间晚于结束时间/);
  await assert.rejects(svc.search({ from: '上个月' }), /YYYY-MM-DD/);
  await assert.rejects(svc.search({ from: '2025-02-31' }), /日期无效/);
});

test('超时截断与 cap 截断如实告知：超时标未扫完；命中超 cap 置 truncated=true 并保留最新 cap 条', async t => {
  const { svc } = makeService(t, { fake: createFakeOutlook({ truncateAfter: 2 }) });
  const r = await svc.toolSearch({ keyword: 'rrm' }, { sessionId: 's1' });
  assert.match(r.text, /⚠ 查询超时截断，还有归档没扫完/);

  // 必改 5：命中超过 cap 时置 truncated=true，保留最新 cap 条并提示「命中太多，只在最新 N 条里排序」
  const manyMails = [
    { entryId: 'M1', storeId: 'S-2024Q1', subject: '周报 2021', sender: '甲', at: '2021-01-01T08:00:00+08:00', body: '1' },
    { entryId: 'M2', storeId: 'S-2024Q1', subject: '周报 2022', sender: '甲', at: '2022-01-01T08:00:00+08:00', body: '2' },
    { entryId: 'M3', storeId: 'S-2024Q1', subject: '周报 2023', sender: '甲', at: '2023-01-01T08:00:00+08:00', body: '3' },
    { entryId: 'M4', storeId: 'S-main', subject: '周报 2025', sender: '甲', at: '2025-06-01T08:00:00+08:00', body: '4' },
    { entryId: 'M5', storeId: 'S-main', subject: '周报 2024', sender: '甲', at: '2024-06-01T08:00:00+08:00', body: '5' },
  ];
  const capSvc = makeService(t, { fake: createFakeOutlook({ mails: manyMails }) }).svc;
  const rCap = await capSvc.search({ keyword: '周报', cap: 2, limit: 10 });
  assert.equal(rCap.truncated, true);
  assert.equal(rCap.capTruncated, true);
  assert.equal(rCap.total, 5);
  assert.deepEqual(rCap.items.map(x => x.subject), ['周报 2025', '周报 2024'], '保留最新的 cap 条而非先到先得');
  const rTool = await capSvc.toolSearch({ keyword: '周报', cap: 2 }, { sessionId: 's2' });
  assert.match(rTool.text, /命中太多，只在最新 2 条里排序/);
});

test('必改4：授权弹窗默认不允许；点不允许 10 分钟冷却不重复弹；期间助理页允许清冷却；并发只写一次且不覆盖中途 disable()', async t => {
  // 静态断言 main.js 的确认框默认按钮与取消按钮均指向「不允许」（下标 1）
  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.match(mainSrc, /buttons:\s*\['允许',\s*'不允许'\],\s*defaultId:\s*1,\s*cancelId:\s*1/);

  // 10 分钟冷却
  let clock = 1000000, asked = 0;
  const denied = makeService(t, { consent: false, now: () => clock, confirm: async () => { asked++; return false; } });
  await assert.rejects(denied.svc.toolSearch({ keyword: 'rrm' }, { sessionId: 's' }), e => e.code === 'DENIED' && /用户未授权，可在助理页「搜全量邮件」里打开/.test(e.message));
  assert.equal(asked, 1);
  assert.equal(denied.fake.calls.length, 0, '没允许就不碰 Outlook');
  // 9 分钟后仍在冷却内：不再弹窗，直接返回未授权说明
  clock += 9 * 60 * 1000;
  await assert.rejects(denied.svc.toolSearch({ keyword: 'rrm' }, { sessionId: 's' }), e => e.code === 'DENIED' && /用户未授权，可在助理页「搜全量邮件」里打开/.test(e.message));
  assert.equal(asked, 1, '10 分钟冷却期内不重复弹窗');
  // 抽屉 / 手机（interactive:false）也不弹窗
  await assert.rejects(denied.svc.ensureConsent({ interactive: false }), e => e.code === 'NEED_CONSENT' && /用户未授权/.test(e.message));
  assert.equal(asked, 1);
  // 超过 10 分钟后可再次弹窗
  clock += 2 * 60 * 1000;
  await assert.rejects(denied.svc.toolSearch({ keyword: 'rrm' }, { sessionId: 's' }), e => e.code === 'DENIED');
  assert.equal(asked, 2, '超过 10 分钟后允许再次弹窗');
  // 冷却期内在助理页手动允许 -> 立即生效
  denied.svc.setConsent(true);
  await denied.svc.toolSearch({ keyword: 'rrm' }, { sessionId: 's' });
  assert.equal(asked, 2);

  // setConsent 收进 asking 内部：并发调用只写一次配置
  let saveCalls = 0, confirmCalls = 0;
  const gate1 = makeGate(t);
  const origSave = gate1.saveSettings.bind(gate1);
  gate1.saveSettings = patch => { saveCalls++; return origSave(patch); };
  const svc1 = gate1.service({ adapter: createFakeOutlook(), confirm: async () => { confirmCalls++; await new Promise(r => setTimeout(r, 20)); return true; } });
  await Promise.all([svc1.toolSearch({ keyword: 'rrm' }, { sessionId: 'a' }), svc1.toolSearch({ keyword: 'msg' }, { sessionId: 'b' }), svc1.toolRead({ ids: ['olm:0123456789'] }, { sessionId: 'c' }).catch(() => {})]);
  assert.equal(confirmCalls, 1, '并发只弹一次');
  assert.equal(saveCalls, 1, 'setConsent 收进 asking 内部，并发只写盘一次');

  // 弹窗等待期间用户点了关闭（disable）：写前复查 disabled，绝不覆盖回开启
  let resolveConfirm;
  const gate2 = makeGate(t);
  const svc2 = gate2.service({ adapter: createFakeOutlook(), confirm: () => new Promise(r => { resolveConfirm = r; }) });
  const pending = svc2.ensureConsent({ interactive: true });
  await new Promise(r => setTimeout(r, 10));
  svc2.disable();
  resolveConfirm(true);
  await assert.rejects(pending, e => e.code === 'DISABLED');
  assert.equal(gate2.settings().disabled, true, '中途 disable 不被延迟返回的系统弹窗覆盖');
  assert.equal(gate2.settings().consent, false);
});

test('授权跨重启保留：设置写在 Hub 数据目录', t => {
  const dataDir = tmp(t);
  const { createOutlookMailGate } = require('../core/outlook-mail/gate');
  createOutlookMailGate({ dataDir, env: { CLAUDE_HUB_OUTLOOK_MAIL: '1' } }).saveSettings({ consent: true });
  assert.equal(createOutlookMailGate({ dataDir, env: { CLAUDE_HUB_OUTLOOK_MAIL: '1' } }).settings().consent, true);
  assert.ok(fs.existsSync(path.join(dataDir, 'outlook-mail', 'settings.json')));
});

test('AI 工具：检索文本带 [olm:…] 出处行；读正文；附件不再暴露给模型', async t => {
  const { svc } = makeService(t);
  const r = await svc.toolSearch({ keyword: '立项' }, { sessionId: 's1' });
  const line = r.text.split('\n').find(l => l.startsWith('[olm:'));
  assert.match(line, /^\[olm:[0-9a-f]{10}\] \[2024Q1 归档\] 2024-02-10 王五 · 《MSG 立项评审材料》 · 📎3 —— 评审材料见附件$/);
  assert.match(r.text, /扫了 7 个存储库/);
  assert.match(r.note, /\[olm:0123456789\]/);
  assert.doesNotMatch(r.note, /outlook_mail_attachments/);
  const id = line.match(/^\[(olm:[0-9a-f]{10})\]/)[1];
  const read = await svc.toolRead({ ids: [id] }, { sessionId: 's1' });
  assert.match(read.text, /附件：立项\.pptx、纪要\.docx、setup\.exe/);
  assert.match(read.text, /邮件内容|正文：/);
  await assert.rejects(svc.toolRead({ ids: ['olm:zzz'] }, { sessionId: 's1' }), /出处编号无效/);
  await assert.rejects(svc.toolRead({ ids: ['olm:0123456789'] }, { sessionId: 's1' }), /已过期/);
});

test('必改2：附件落盘目录（仅 manual 写工作目录，其余写下载目录\\Hub-Outlook附件）、去宏扩展名、大小/数量/总量限额、extractDir 去尾点后 trim', async t => {
  const { EXTRACT_EXTS, EXTRACT_LIMITS } = require('../core/outlook-mail/service');
  for (const bad of ['xlsm', 'docm', 'pptm', 'xlsb', 'xlam', 'dotm', 'potm', 'exe', 'bat', 'ps1', 'vbs']) {
    assert.ok(!EXTRACT_EXTS.includes(bad), '不能包含宏或可执行扩展名：' + bad);
  }
  assert.equal(EXTRACT_LIMITS.maxFileBytes, 50 * 1024 * 1024);
  assert.equal(EXTRACT_LIMITS.maxCount, 20);
  assert.equal(EXTRACT_LIMITS.maxTotalBytes, 200 * 1024 * 1024);

  const MB = 1024 * 1024;
  // 构造一封带宏文件、超单文件 50MB、正常文件和超总量 200MB 的邮件，以及一封超 20 个附件的邮件
  const mails = [
    {
      entryId: 'EA', storeId: 'S-main', subject: '限额测试 ... ', sender: '李四', at: '2025-12-05T09:30:00+08:00', body: 'x',
      attachments: [
        { name: '宏表.xlsm', size: 1 * MB },
        { name: '超大.pdf', size: 51 * MB },
        { name: '文档1.pdf', size: 45 * MB },
        { name: '文档2.pdf', size: 45 * MB },
        { name: '文档3.pdf', size: 45 * MB },
        { name: '文档4.pdf', size: 45 * MB },
        { name: '文档5.pdf', size: 30 * MB }, // 4*45=180MB，+30MB=210MB > 200MB 应跳过
      ],
    },
    {
      entryId: 'EB', storeId: 'S-main', subject: '超数量测试', sender: '李四', at: '2025-12-06T09:30:00+08:00', body: 'y',
      attachments: Array.from({ length: 22 }, (_, i) => ({ name: `f${i + 1}.pdf`, size: 1024 })),
    },
  ];
  const gate = makeGate(t);
  gate.saveSettings({ consent: true });
  const fake = createFakeOutlook({ mails });
  const svc = gate.service({ adapter: fake });

  // extractDir 去尾点后 trim
  assert.equal(svc.extractDir('D:\\work', { at: '2025-12-05T09:30:00', subject: '限额测试 ... ' }), path.join('D:\\work', 'outlook-attachments', '20251205-限额测试'));
  assert.equal(svc.extractDir('D:\\dl', { at: '2025-12-05T09:30:00', subject: '限额测试 ... ' }, 'Hub-Outlook附件'), path.join('D:\\dl', 'Hub-Outlook附件', '20251205-限额测试'));

  const { createOutlookHandlers } = require('../core/outlook-mail/ipc');
  const dlDir = tmp(t);
  const manualDir = tmp(t);
  const recentDir = tmp(t);

  // 1) userWorkDir().from === 'recent'：绝不写代码仓库，自动落盘到 下载目录\Hub-Outlook附件\<时间-主题>
  const hRecent = createOutlookHandlers({ deps: { outlookMailGate: () => gate, downloadsDir: () => dlDir }, userWorkDir: () => ({ path: recentDir, from: 'recent' }) });
  const r1 = await hRecent['outlook-extract']({ entryId: 'EA', storeId: 'S-main', subject: '限额测试 ... ', at: '2025-12-05T09:30:00+08:00' });
  assert.equal(r1.target, 'downloads');
  assert.equal(r1.dir, path.join(dlDir, 'Hub-Outlook附件', '20251205-限额测试'));
  assert.equal(r1.saved.length, 4, '保存 4 个 45MB 文件（180MB）');
  assert.ok(r1.skipped.includes('宏表.xlsm'), '跳过宏文件 xlsm');
  assert.ok(r1.skipped.includes('超大.pdf'), '跳过超 50MB 单文件');
  assert.ok(r1.skipped.includes('文档5.pdf'), '跳过超 200MB 总量文件');
  assert.match(r1.summary, /已提取 4 个附件到：/);
  assert.match(r1.summary, /单文件 50 MB 上限/);
  assert.match(r1.summary, /总量 200 MB 上限/);

  // 2) userWorkDir().from === 'manual'：写进工作目录\outlook-attachments\<时间-主题>，并验证单次 ≤20 个上限
  const hManual = createOutlookHandlers({ deps: { outlookMailGate: () => gate, downloadsDir: () => dlDir }, userWorkDir: () => ({ path: manualDir, from: 'manual' }) });
  const r2 = await hManual['outlook-extract']({ entryId: 'EB', storeId: 'S-main', subject: '超数量测试', at: '2025-12-06T09:30:00+08:00' });
  assert.equal(r2.target, 'workDir');
  assert.equal(r2.dir, path.join(manualDir, 'outlook-attachments', '20251206-超数量测试'));
  assert.equal(r2.saved.length, 20);
  assert.equal(r2.skipped.length, 2);
  assert.match(r2.summary, /单次 20 个上限/);
  await assert.rejects(svc.extract({ entryId: 'EA', storeId: 'S-main', subject: 'x', at: '2025-12-05' }, 'relative/dir'), /目录无效/);
});

test('必改3：关闭检索后顶栏「搜全量邮件」入口按 gate.available() 保持显示，AI 规则与芯片按 gate.enabled() 隐藏，切换开关触发 assistant.changed()', async t => {
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const gate = makeGate(t);
  gate.saveSettings({ consent: true });
  let changed = 0;
  const assistant = new CompanyAssistant({
    dataDir: tmp(t),
    noTimer: true,
    outlookMailGate: () => gate,
    onChanged: () => { changed++; },
  });
  t.after(() => assistant.close?.());
  assert.equal(assistant.outlookAvailable(), true);
  assert.equal(assistant.outlookEnabled(), true);
  let v = assistant.status();
  assert.equal(v.outlookMail, true);
  assert.equal(v.outlookMailEnabled, true);
  assert.ok(v.chips.some(c => c.action === 'outlook-history'));

  const { createOutlookHandlers } = require('../core/outlook-mail/ipc');
  const h = createOutlookHandlers(assistant);
  const beforeChanged = changed;
  await h['outlook-consent']({ allow: false });
  assert.ok(changed > beforeChanged, '关闭开关后调用 assistant.changed() 刷新页面');
  assert.equal(gate.available(), true);
  assert.equal(gate.enabled(), false);
  v = assistant.status();
  assert.equal(v.outlookMail, true, '关闭检索后顶栏入口仍按 gate.available() 显示');
  assert.equal(v.outlookMailEnabled, false);
  assert.ok(!v.chips.some(c => c.action === 'outlook-history'), '关闭后不再展示查历史归档芯片');

  const beforeReopen = changed;
  await h['outlook-consent']({ allow: true });
  assert.ok(changed > beforeReopen, '重新打开后调用 assistant.changed() 刷新页面');
  assert.equal(assistant.status().outlookMailEnabled, true);
});

test('出处卡：只收这一问会话里查到过、回答里引用了的邮件；收完清空；抽屉「送进会话」的邮件关抽屉后仍可引用', async t => {
  const { svc } = makeService(t);
  const r = await svc.toolSearch({ keyword: 'rrm' }, { sessionId: 's1' });
  const ids = [...r.text.matchAll(/\[(olm:[0-9a-f]{10})\]/g)].map(m => m[1]);
  assert.equal(ids.length, 2);
  assert.deepEqual(svc.takeCards('other', `见 [${ids[0]}]`), [], '别的会话查到的不算');
  const cards = svc.takeCards('s1', `结论 [${ids[1]}]，另见 [olm:ffffffffff]`);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, ids[1]);
  assert.equal(cards[0].store, '2024Q3 归档');
  assert.ok(cards[0].entryId && cards[0].storeId, '卡片带打开原件所需的出处');
  assert.equal(cards[0].preview, undefined, '卡片不存正文预览');
  assert.deepEqual(svc.takeCards('s1', `[${ids[1]}]`), [], '收完即清');

  const drawer = await svc.search({ keyword: '预算' });
  const keep = await svc.search({ keyword: '立项' });
  svc.pin(keep.items[0].id);
  svc.disposeDrawer();
  await assert.rejects(svc.open(drawer.items[0].id), /已过期/, '只在抽屉出现过的结果关抽屉即清');
  assert.equal(await svc.open(keep.items[0].id), true, '送进会话的保留');
  const card = svc.takeCards('s9', `总结 [${keep.items[0].id}]`);
  assert.equal(card.length, 1, '送进会话的邮件在任一会话的回答里都能出卡');
});

test('草稿：Markdown 表格编译成显式边框 + 内联样式，去掉出处编号；==高亮== 不替换标签属性、pre/code 和 ===；只弹草稿窗不发送', async t => {
  const { svc, fake } = makeService(t, { consent: false, confirm: async () => { throw new Error('草稿不该要授权'); } });
  const md = [
    '## 周报要点',
    '',
    '| 项 | 状态 |',
    '|---|---|',
    '| 调度 | **完成** [olm:0123456789] |',
    '',
    '- 风险 ==高亮== [msg:abc]',
    '- 链接 [点这里](https://example.com/?a==foo==b)',
    '- 行内代码 `const x = "==no=="` 与 `a === b === c`',
    '',
    '```js',
    'const y = "==block==";',
    '```',
    '<script>alert(1)</script>',
  ].join('\n');
  await svc.draft({ markdown: md });
  const d = fake.lastDraft;
  assert.equal(d.subject, '周报要点');
  assert.match(d.html, /<table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse;border:1px solid #8c8c8c;/);
  assert.match(d.html, /<td style="border:1px solid #8c8c8c;[^"]*">调度<\/td>/);
  assert.match(d.html, /<span style="background:#fff3a3;">高亮<\/span>/);
  assert.match(d.html, /<a href="https:\/\/example\.com\/\?a==foo==b">点这里<\/a>/, 'href 属性里的 ==...== 不被破坏');
  assert.match(d.html, /const x = &quot;==no==&quot;|const x = "==no=="/, '行内代码里的 ==...== 不被替换');
  assert.match(d.html, /<pre style="[^"]*">const y = &quot;==block==&quot;;<\/pre>/, 'pre 代码块里的 ==...== 不被替换');
  assert.doesNotMatch(d.html, /background:#fff3a3;">(foo|no|block)/);
  assert.doesNotMatch(d.html, /olm:|msg:abc/);
  assert.doesNotMatch(d.html, /<script|display:\s*(flex|grid)|<style|<link/i);
  assert.match(d.html, /&lt;script&gt;/);
  assert.deepEqual(fake.calls.map(c => c[0]), ['draft']);
  await assert.rejects(svc.draft({ markdown: '  ' }), /空的/);
});

test('普通会话 MCP：只列 2 个只读邮件工具，原样转给 Hub；未知工具拒绝', async () => {
  const { handle } = require('../core/outlook-mail/mcp');
  const list = await handle({ method: 'tools/list' });
  assert.deepEqual(list.tools.map(t => t.name), ['outlook_mail_search', 'outlook_mail_read']);
  const sent = [];
  const r = await handle({ method: 'tools/call', params: { name: 'outlook_mail_search', arguments: { keyword: 'x' } } }, async (n, a) => { sent.push([n, a]); return { ok: true, result: { text: '行1', note: '提示' } }; });
  assert.deepEqual(sent, [['outlook_mail_search', { keyword: 'x' }]]);
  assert.equal(r.content[0].text, '行1\n\n提示');
  const bad = await handle({ method: 'tools/call', params: { name: 'welink_find', arguments: {} } }, async () => { throw new Error('不该转发'); });
  assert.equal(bad.isError, true);
});

test('助理 MCP：只有 Hub 设了 HUB_OUTLOOK_MAIL=1 才多列 2 个只读邮件工具，且只给电脑/手机助理', () => {
  const list = env => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'core', 'company-assistant', 'mcp.js')], { input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
      encoding: 'utf8', env: { ...process.env, HUB_COMPANY_TOOLS_ENDPOINT: path.join(os.tmpdir(), 'olm-no-endpoint.json'), ...env }, windowsHide: true, timeout: 20000 });
    const line = r.stdout.split('\n').find(l => l.includes('"id":1'));
    return JSON.parse(line).result.tools;
  };
  const desk = list({ HUB_COMPANY_TOOLSET: 'desk' }).map(t => t.name);
  assert.ok(desk.includes('welink_mail') && !desk.includes('outlook_mail_search'));
  const deskOlTools = list({ HUB_COMPANY_TOOLSET: 'desk', HUB_OUTLOOK_MAIL: '1' });
  const olOnly = deskOlTools.filter(t => t.name.startsWith('outlook_'));
  assert.deepEqual(olOnly.map(t => t.name), ['outlook_mail_search', 'outlook_mail_read']);
  assert.ok(olOnly.every(t => t.annotations?.readOnlyHint === true));
  assert.equal(deskOlTools.length, desk.length + 2);
  assert.ok(!list({ HUB_COMPANY_TOOLSET: 'ppt', HUB_OUTLOOK_MAIL: '1' }).some(t => t.name.startsWith('outlook_')), 'PPT 会话不加');
});

function hubTools(t, { gate, sessions = {}, toolsets = {} } = {}) {
  const { HubTools } = require('../core/company-assistant/hub-tools');
  const dir = tmp(t);
  const assistant = { dir, state: () => ({ sessionId: 'legacy' }), toolsetFor: id => toolsets[id] || null, sessionPlan: ({ opts }) => (opts?.purpose ? {} : null),
    userWorkDir: () => ({ path: 'D:\\work', from: 'manual' }), now: () => 1, changed() {} };
  return new HubTools(assistant, { getSession: id => sessions[id] || null, outlookMailGate: () => gate, nodeExecutable: 'node.exe' });
}

test('会话挂载：检测到经典 Outlook 才给普通会话挂 outlook_mail；后台用途/会议/自治会话不挂；前序 {} 照办；关闭后不挂', t => {
  const off = require('../core/outlook-mail/gate').createOutlookMailGate({ dataDir: tmp(t), env: {}, platform: 'win32', existsSync: () => false });
  const tools0 = hubTools(t, { gate: off });
  const earlier = { mcp: [{ name: 'pet_reminder' }] };
  assert.equal(tools0.outlookSessionPlan({ kind: 'claude', opts: { id: 's1' } }, earlier), earlier, '没检测到经典 Outlook：原样返回');
  assert.equal(tools0.outlookSessionPlan({ kind: 'claude', opts: { id: 's1' } }, null), null);
  assert.equal(off.loaded(), false);

  const gate = makeGate(t);
  const tools = hubTools(t, { gate });
  const plan = tools.outlookSessionPlan({ kind: 'claude', opts: { id: 's1' } }, earlier);
  assert.deepEqual(plan.mcp.map(e => e.name), ['pet_reminder', 'outlook_mail']);
  const entry = plan.mcp[1];
  assert.equal(entry.env.HUB_OUTLOOK_SESSION_ID, 's1');
  assert.ok(entry.args[0].endsWith(path.join('outlook-mail', 'mcp.js')));
  assert.equal(tools.outlookSessionPlan({ kind: 'claude', opts: { id: 's2', purpose: 'company-forum' } }, null), null, '后台用途会话不挂');
  assert.equal(tools.outlookSessionPlan({ kind: 'claude', opts: { id: 's3', meetingId: 'm' } }, null), null);
  assert.equal(tools.outlookSessionPlan({ kind: 'claude', opts: { id: 's4', autonomous: true } }, null), null);
  const none = {};
  assert.equal(tools.outlookSessionPlan({ kind: 'claude', opts: { id: 's5' } }, none), none, '前序明确不挂 MCP');
  assert.equal(gate.loaded(), false, '挂载判断不加载检索服务');
  // 助理会话：同一进程多列邮件工具（env 开关），PPT/简报会话不加
  assert.equal(tools.mcpEntry('a1', 'desk').env.HUB_OUTLOOK_MAIL, '1');
  assert.equal(tools.mcpEntry('a1', 'ppt').env.HUB_OUTLOOK_MAIL, undefined);
  assert.equal(tools.mcpEntry('a1', 'brief').env.HUB_OUTLOOK_MAIL, undefined);
  gate.saveSettings({ disabled: true });
  assert.equal(tools.outlookSessionPlan({ kind: 'claude', opts: { id: 's6' } }, null), null, '用户关闭后不挂');
  assert.equal(tools.mcpEntry('a1', 'desk').env.HUB_OUTLOOK_MAIL, undefined);
});

test('调用方核对与手机来源 interactive:false：电脑助理与普通会话可交互，手机来源不弹窗直接回未授权，非法调用方拒绝且不记 seen', async t => {
  let asked = 0;
  const gate = makeGate(t);
  const fake = createFakeOutlook();
  gate.service({ adapter: fake, confirm: async () => { asked++; return true; } });
  const tools = hubTools(t, { gate, toolsets: { a1: 'desk', ph1: 'phone', p1: 'ppt' },
    sessions: { s1: { id: 's1', kind: 'claude', cwd: 'D:\\proj', status: 'running' }, s2: { id: 's2', kind: 'claude', purpose: 'company-forum' }, s3: { id: 's3', kind: 'claude', status: 'closed' } } });
  assert.deepEqual(tools.outlookCaller('a1'), { sessionId: 'a1', interactive: true });
  assert.deepEqual(tools.outlookCaller('ph1'), { sessionId: 'ph1', interactive: false });
  assert.deepEqual(tools.outlookCaller('s1'), { sessionId: 's1', interactive: true });
  for (const bad of ['p1', 's2', 's3', 'nobody', '']) assert.equal(tools.outlookCaller(bad), null, bad);

  // 手机来源在未授权时不弹窗，直接返回未授权说明
  await assert.rejects(tools.invoke({ name: 'outlook_mail_search', arguments: { keyword: 'rrm' }, callerSessionId: 'ph1' }), e => e.code === 'NEED_CONSENT' && /用户未授权/.test(e.message));
  assert.equal(asked, 0, '手机来源会话绝不弹确认框');

  // 非法调用方被拒且不写 seen
  await assert.rejects(tools.invoke({ name: 'outlook_mail_search', arguments: { keyword: 'rrm' }, callerSessionId: 'p1' }), /只有助理会话和 Hub 当前打开的普通会话/);
  assert.equal(tools.seenFor('p1'), null, '身份核对前不记 noteSeen');

  // 正常会话查询触发一次授权并成功
  const r = await tools.invoke({ name: 'outlook_mail_search', arguments: { keyword: 'rrm' }, callerSessionId: 's1' });
  assert.equal(asked, 1);
  assert.match(r.text, /命中 2 封/);
});

test('助理页 IPC：没检测到经典 Outlook 时状态直接回原因，不加载检索服务；没授权不碰 Outlook；未配工作目录默认落盘下载目录', async t => {
  const { createOutlookHandlers } = require('../core/outlook-mail/ipc');
  const off = require('../core/outlook-mail/gate').createOutlookMailGate({ dataDir: tmp(t), env: { CLAUDE_HUB_OUTLOOK_MAIL: '0' } });
  const h0 = createOutlookHandlers({ deps: { outlookMailGate: () => off } });
  const s0 = await h0['outlook-status']({});
  assert.equal(s0.available, false);
  assert.match(s0.reason, /经典版 Outlook/);
  assert.equal(off.loaded(), false);
  await assert.rejects(h0['outlook-search']({ keyword: 'x' }), /经典版 Outlook/);

  const gate = makeGate(t);
  const fake = createFakeOutlook();
  gate.service({ adapter: fake });
  const dlDir = tmp(t);
  let changed = 0;
  const h = createOutlookHandlers({ deps: { outlookMailGate: () => gate, downloadsDir: () => dlDir }, userWorkDir: () => ({ path: '', from: '' }), chat: () => [{ id: 'c1', a: '| a |\n|---|\n| 1 |' }], changed: () => { changed++; } });
  const s1 = await h['outlook-status']({});
  assert.equal(s1.consent, false);
  assert.equal(fake.calls.length, 0, '没授权：状态不枚举存储');
  await assert.rejects(h['outlook-search']({ keyword: 'rrm' }), /用户未授权/);
  await h['outlook-consent']({ allow: true });
  assert.equal(changed, 1);
  const r = await h['outlook-search']({ keyword: 'rrm' });
  assert.equal(r.total, 2);
  const ex = await h['outlook-extract'](r.items[0]);
  assert.equal(ex.target, 'downloads');
  assert.ok(ex.dir.startsWith(path.join(dlDir, 'Hub-Outlook附件')), '未设工作目录开箱即用存到下载目录\\Hub-Outlook附件');
  await h['outlook-draft']({ chatId: 'c1' });
  assert.match(fake.lastDraft.html, /<table border="1"/);
  await h['outlook-close']({});
  await assert.rejects(gate.service().open(r.items[0].id), /已过期/);
});

test('出处标签与界面：olm: 编号 title 为「在 Outlook 打开原邮件」；卡片与挂载确认转义输出', () => {
  const marks = require('../renderer/assistant-source-marks');
  let ids = null;
  marks.replaceSourceMarks('结论 [olm:0123456789abc]', x => { ids = x; return ''; });
  assert.deepEqual(ids, ['olm:0123456789abc']);
  assert.match(marks.tagSourceMarks('见 [olm:0123456789] 与 [msg:a:b]', v => v), /data-source="olm:0123456789" title="在 Outlook 打开原邮件"/);
  assert.match(marks.tagSourceMarks('见 [olm:0123456789] 与 [msg:a:b]', v => v), /data-source="msg:a:b" title="查看出处 · 消息"/);

  const page = require('../renderer/company-assistant-page');
  const tagged = page.tagSources('<p>见 [olm:0123456789] 和 [msg:c:1]</p>', () => '标签');
  assert.match(tagged, /data-ca="source:olm:0123456789" title="在 Outlook 打开原邮件"/);
  assert.match(tagged, /data-ca="source:msg:c:1" title="查看出处"/);

  const ui = require('../renderer/company-assistant-outlook');
  const esc = v => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const chat = { id: 'c1', state: 'done', a: '答', mailCards: [{ id: 'olm:0123456789', store: '2024Q1 归档', at: '2024-02-10T14:00:00+08:00', sender: '王<五>', subject: '立项"评审"', attachments: 3, entryId: 'E', storeId: 'S' }] };
  const html = ui.mailCardsHtml(chat, esc);
  assert.match(html, /\[2024Q1 归档\]/);
  assert.match(html, /2024-02-10/);
  assert.match(html, /王&lt;五&gt; · 《立项&quot;评审&quot;》 · 📎3/);
  assert.match(html, /data-ca="outlook-open:c1\|olm:0123456789">在 Outlook 打开原邮件/);
  assert.match(html, /data-ca="outlook-extract:c1\|olm:0123456789">提取附件<\/button>/);
  assert.equal(ui.mailCardsHtml({ id: 'c2' }, esc), '');
  assert.match(ui.draftFootHtml(chat, esc, true), /<i class="ca-mail-ico" aria-hidden="true"><\/i>生成 Outlook 草稿/);
  assert.equal(ui.draftFootHtml(chat, esc, false), '', '没有经典 Outlook 不显示');
  assert.equal(ui.mailLabelOf(chat, 'olm:0123456789'), '邮件 · 王<五> · 立项"评审"');
  assert.equal(ui.findCard([chat], 'c1|olm:0123456789').entryId, 'E');

  const confirmHtml = ui.mountConfirmHtml([{ path: 'D:\\归档\\2023Q4.pst', size: 2 * 1024 * 1024 }], esc);
  assert.match(confirmHtml, /D:\\归档\\2023Q4\.pst/);
  assert.match(confirmHtml, /data-cao="mount-confirm"/);
  assert.match(confirmHtml, /data-cao="mount-cancel"/);
});

test('检索脚本在真 PowerShell 里跑假 Outlook 对象模型：递归文件夹、GetArray 与逐行两种读法、多词过滤、倒序、加密库跳过、只用无参 GetTable', { skip: process.platform !== 'win32' }, async () => {
  const { runPs } = require('../core/outlook-mail/com-adapter');
  const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'fake-outlook-com.ps1'), 'utf8');
  const patchScript = s => {
    const lines = s.split('\n');
    const i = lines.findIndex(l => l.startsWith('function Get-Ns'));
    assert.ok(i >= 0);
    lines[i] = fixture;
    return lines.join('\n').replace('Out-Json @{ok=$true;items=', 'Out-Json @{log=@($script:FakeLog);ok=$true;items=');
  };
  const r = await runPs('search', { keyword: 'rrm 调度', limit: 10, preview: true, budgetMs: 20000 }, { patchScript, timeoutMs: 60000 });
  const items = Array.isArray(r.items) ? r.items : [r.items];
  assert.deepEqual(items.map(x => x.entryId), ['E1', 'E3'], '跨库按时间倒序；子文件夹里逐行读到的也在');
  assert.equal(items[0].storeId, 'S-main');
  assert.equal(items[0].folder, 'Inbox');
  assert.equal(items[0].attachments, 2);
  assert.equal(items[0].preview, '正文 E1 第二行');
  assert.equal(items[0].ticks, undefined, '内部 ticks 字段不泄露到返回结果');
  assert.equal(r.total, 2);
  assert.equal(r.scanned, 4, '4 封邮件都扫到（日历文件夹不扫）');
  const stores = Array.isArray(r.stores) ? r.stores : [r.stores];
  assert.deepEqual(stores.filter(s => !s.ok).map(s => s.name), ['加密']);
  const log = Array.isArray(r.log) ? r.log : [r.log];
  assert.ok(log.filter(l => l.startsWith('GetTable:')).every(l => l.endsWith(':0')), '只调无参 GetTable()');
  assert.ok(!log.some(l => l.startsWith('GetTable:日历')));
  assert.deepEqual(log.filter(l => l.startsWith('GetItemFromID')).sort(), ['GetItemFromID:E1', 'GetItemFromID:E3'], '只对展示的命中取细节');
  const bySender = await runPs('search', { sender: '王', from: '2024-01-01T00:00:00', to: '2024-12-31T23:59:59', limit: 10 }, { patchScript, timeoutMs: 60000 });
  const b = Array.isArray(bySender.items) ? bySender.items : [bySender.items];
  assert.deepEqual(b.map(x => x.entryId), ['E2']);
});

test('必改5与建议项（真 PowerShell）：命中超 cap 保留最新 cap 条并置 truncated；预算超了不再读正文；READ 缺字段容错；EXTRACT 限额与跳过宏文件', { skip: process.platform !== 'win32' }, async t => {
  const { runPs } = require('../core/outlook-mail/com-adapter');
  const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'fake-outlook-com.ps1'), 'utf8');

  // 1) 命中超过 cap（旧邮件先扫描、新邮件后扫描）：必须保留最新 cap 条，且 truncated=true, capTruncated=true
  const capPatch = s => {
    const customNs = fixture + `
function Get-Ns {
  $rows = @(
    (Row 'OLD1' '周报 2020' '甲' '2020-01-01T08:00:00'),
    (Row 'OLD2' '周报 2021' '甲' '2021-01-01T08:00:00'),
    (Row 'MID3' '周报 2022' '甲' '2022-01-01T08:00:00'),
    (Row 'NEW4' '周报 2024' '甲' '2024-05-01T08:00:00'),
    (Row 'OLD5' '周报 2019' '甲' '2019-01-01T08:00:00'),
    (Row 'NEW6' '周报 2025' '甲' '2025-05-01T08:00:00')
  )
  $root = New-FakeFolder '根' @() @((New-FakeFolder 'Inbox' $rows @()))
  $stores = @((New-FakeStore '主邮箱' 'S-main' 0 $root))
  $ns = [pscustomobject]@{ Stores = $stores; DefaultStore = $stores[0] }
  $ns | Add-Member ScriptMethod GetItemFromID { param($e,$s) [void]$script:FakeLog.Add('GetItemFromID:'+$e); [pscustomobject]@{ Attachments = [pscustomobject]@{ Count = 0 }; Body = "正文 $e" } }
  return $ns
}`;
    return s.split('\n').map(l => (l.startsWith('function Get-Ns') ? customNs : l)).join('\n')
      .replace('Out-Json @{ok=$true;items=', 'Out-Json @{log=@($script:FakeLog);ok=$true;items=');
  };
  const rCap = await runPs('search', { keyword: '周报', cap: 2, limit: 10, preview: true, budgetMs: 20000 }, { patchScript: capPatch, timeoutMs: 60000 });
  const capItems = Array.isArray(rCap.items) ? rCap.items : [rCap.items];
  assert.equal(rCap.total, 6);
  assert.equal(rCap.truncated, true);
  assert.equal(rCap.capTruncated, true);
  assert.equal(rCap.cap, 2);
  assert.deepEqual(capItems.map(x => x.entryId), ['NEW6', 'NEW4'], '旧邮件先扫到、新邮件后扫到，仍保留最新的 cap=2 条');

  // 2) 预算已超：不再逐封调用 GetItemFromID 读正文
  const budgetPatch = s => capPatch(s).replace('$sw=[Diagnostics.Stopwatch]::StartNew()', '$sw=[pscustomobject]@{ElapsedMilliseconds=999999}');
  const rBudget = await runPs('search', { keyword: '周报', cap: 10, limit: 10, preview: true, budgetMs: 100 }, { patchScript: budgetPatch, timeoutMs: 60000 });
  assert.equal(rBudget.truncated, true);
  assert.equal(rBudget.budgetTruncated, true);
  const bLog = Array.isArray(rBudget.log) ? rBudget.log : (rBudget.log ? [rBudget.log] : []);
  assert.equal(bLog.filter(l => l.startsWith('GetItemFromID:')).length, 0, '预算超了不再调 GetItemFromID 读正文');

  // 3) READ：会议邀请/退信缺少 SenderName 或 Body 抛错时仍成功返回其余字段
  const readPatch = s => {
    const custom = `
function Get-Ns {
  $item = [pscustomobject]@{ Subject = '评审会议邀请'; To = '团队'; CC = ''; ReceivedTime = [datetime]'2025-11-01T10:00:00'; Attachments = @() }
  $item | Add-Member ScriptProperty SenderName { throw 'no SenderName on MeetingItem' }
  $item | Add-Member ScriptProperty Body { throw 'body unavailable' }
  $ns = [pscustomobject]@{ item = $item }
  $ns | Add-Member ScriptMethod GetItemFromID { param($e,$s) return $this.item }
  return $ns
}`;
    return s.split('\n').map(l => (l.startsWith('function Get-Ns') ? custom : l)).join('\n');
  };
  const rRead = await runPs('read', { refs: [{ id: 'olm:0123456789', entryId: 'M1', storeId: 'S1' }], maxChars: 1000 }, { patchScript: readPatch, timeoutMs: 60000 });
  const readItems = Array.isArray(rRead.items) ? rRead.items : [rRead.items];
  assert.equal(readItems[0].ok, true);
  assert.equal(readItems[0].subject, '评审会议邀请');
  assert.equal(readItems[0].sender, '');
  assert.equal(readItems[0].body, '');

  // 4) EXTRACT：跳过 xlsm、超单文件大小、超数量、超总量
  const outDir = path.join(tmp(t), 'ext');
  const extractPatch = s => {
    const custom = `
function New-FakeAtt($name, $size, $bytes) {
  $a = [pscustomobject]@{ FileName = $name; Size = $size; bytes = $bytes }
  $a | Add-Member ScriptMethod SaveAsFile { param($p) [IO.File]::WriteAllBytes($p, (New-Object byte[] $this.bytes)) }
  return $a
}
function Get-Ns {
  $atts = @(
    (New-FakeAtt 'macro.xlsm' 10 10),
    (New-FakeAtt 'too-big.pdf' 120 120),
    (New-FakeAtt 'ok1.pdf' 60 60),
    (New-FakeAtt 'ok2.pdf' 60 60),
    (New-FakeAtt 'over-total.pdf' 60 60),
    (New-FakeAtt 'over-count.pdf' 10 10)
  )
  $item = [pscustomobject]@{ Attachments = $atts }
  $ns = [pscustomobject]@{ item = $item }
  $ns | Add-Member ScriptMethod GetItemFromID { param($e,$s) return $this.item }
  return $ns
}`;
    return s.split('\n').map(l => (l.startsWith('function Get-Ns') ? custom : l)).join('\n');
  };
  const rExt = await runPs('extract', { entryId: 'E1', storeId: 'S1', dir: outDir, exts: ['pdf', 'xlsx'], maxFileBytes: 100, maxCount: 2, maxTotalBytes: 150 }, { patchScript: extractPatch, timeoutMs: 60000 });
  const saved = Array.isArray(rExt.saved) ? rExt.saved : (rExt.saved ? [rExt.saved] : []);
  const detail = Array.isArray(rExt.skippedDetail) ? rExt.skippedDetail : (rExt.skippedDetail ? [rExt.skippedDetail] : []);
  assert.equal(saved.length, 2);
  assert.deepEqual(saved.map(p => path.basename(p)), ['ok1.pdf', 'ok2.pdf']);
  assert.deepEqual(detail.map(d => [d.name, d.reason]), [
    ['macro.xlsm', 'type'],
    ['too-big.pdf', 'file_size'],
    ['over-total.pdf', 'count'],
    ['over-count.pdf', 'count'],
  ]);
  // 再单独验证 maxTotalBytes 触发（maxCount 给大）
  const outDir2 = path.join(tmp(t), 'ext2');
  const rExt2 = await runPs('extract', { entryId: 'E1', storeId: 'S1', dir: outDir2, exts: ['pdf'], maxFileBytes: 100, maxCount: 10, maxTotalBytes: 130 }, { patchScript: extractPatch, timeoutMs: 60000 });
  const detail2 = Array.isArray(rExt2.skippedDetail) ? rExt2.skippedDetail : [rExt2.skippedDetail];
  assert.ok(detail2.some(d => d.name === 'over-total.pdf' && d.reason === 'total_size'), '总量超限时跳过并标 total_size');
});

test('枚举存储脚本在真 PowerShell 里跑假对象模型：主邮箱 / 归档区分，加密库标出不中断', { skip: process.platform !== 'win32' }, async () => {
  const { runPs } = require('../core/outlook-mail/com-adapter');
  const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'fake-outlook-com.ps1'), 'utf8');
  const patchScript = s => s.split('\n').map(l => (l.startsWith('function Get-Ns') ? fixture : l)).join('\n');
  const r = await runPs('stores', {}, { patchScript, timeoutMs: 60000 });
  assert.deepEqual(r.stores.map(s => [s.name, s.kind, s.ok]), [['主邮箱', 'primary', true], ['2024Q1', 'pst', true], ['2024Q3', 'pst', true], ['加密', 'pst', false]]);
  assert.equal(r.stores[1].path, 'D:\\归档\\2024Q1.pst', '中文路径经 UTF-8 回传不乱码');
});
