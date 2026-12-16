'use strict';
// 表情小队「一键添加到 WeLink」：等候脚本的事件解析、超时/取消，以及底栏四种状态。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { runFill, SCRIPT } = require('../main/ipc/welink-sticker-fill');
const { createStickers } = require('../renderer/welink-stickers');

function fakeSpawn(lines, { exitAfter = true, delay = 5 } = {}) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', null)); return true; };
    calls.push({ cmd, args, opts, child });
    let i = 0;
    const next = () => {
      if (child.killed) return;
      if (i < lines.length) { child.stdout.write(lines[i++] + '\n'); setTimeout(next, delay); }
      else if (exitAfter) child.emit('close', 0);
    };
    setTimeout(next, delay);
    return child;
  };
  return { spawn, calls };
}

test('等候脚本：只用窗口消息，不模拟键鼠；只认 WeLinkPC 的选文件框', () => {
  assert.match(SCRIPT, /0x000C/); // WM_SETTEXT
  assert.match(SCRIPT, /0x0111/); // WM_COMMAND(IDOK)
  assert.match(SCRIPT, /#32770/);
  assert.doesNotMatch(SCRIPT, /SendInput|mouse_event|keybd_event|SendKeys|SetCursorPos/);
  // 审查 P0：任何一级查找失败都不能退化成在桌面顶层找 Edit；输入框必须是该对话框的子窗口且同进程。
  assert.match(SCRIPT, /if \(cb != IntPtr\.Zero\) e = FindWindowEx\(cb/);
  assert.match(SCRIPT, /!IsChild\(dlg, e\) \|\| Pid\(e\) != Pid\(dlg\)/);
  // 开始前已打开的选文件框（如发送文件）跳过；截止时间到了不再提交。
  assert.match(SCRIPT, /\$skip -notcontains/);
  // 第二轮复核 P1：发现窗口后到期报 aborted(late)，不说「没看到窗口」；计时从已有窗口快照之后才开始。
  assert.equal((SCRIPT.match(/if \(\(Left\) -le 0\) \{ Say @\{ e = 'aborted'; step = 'late'/g) || []).length, 2);
  assert.ok(SCRIPT.indexOf('$skip = ') < SCRIPT.indexOf('$DeadlineMs = '));
  assert.match(SCRIPT, /e = 'ready'; files = \$files\.Count; skipped = \$skip\.Count; deadline = \$DeadlineMs/);
});

test('runFill：解析事件，填好后返回结果，并以隐藏窗口启动', async () => {
  const { spawn, calls } = fakeSpawn([
    '{"e":"ready","files":24}', 'noise', '{"e":"found"}',
    '{"e":"filled","count":24,"sent":true,"closed":true,"ms":2495}'
  ]);
  const seen = [];
  const r = await runFill({ dir: 'D:\\x', script: 's.ps1', timeoutSec: 60, spawn, onEvent: e => seen.push(e.e) });
  assert.deepEqual(seen, ['ready', 'found', 'filled']);
  assert.equal(r.e, 'filled'); assert.equal(r.count, 24); assert.equal(r.closed, true);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.ok(calls[0].args.includes('-Proc') && calls[0].args.includes('WeLinkPC'));
  assert.equal(calls[0].args[calls[0].args.indexOf('-WaitSec') + 1], '60');
});

test('runFill：脚本报超时、异常退出、被取消都有终态', async () => {
  assert.equal((await runFill({ dir: 'd', script: 's', spawn: fakeSpawn(['{"e":"ready","files":3}', '{"e":"timeout"}']).spawn })).e, 'timeout');
  assert.equal((await runFill({ dir: 'd', script: 's', spawn: fakeSpawn(['{"e":"ready","files":3}']).spawn })).e, 'error');
  const ctl = new AbortController();
  const { spawn, calls } = fakeSpawn(['{"e":"ready","files":3}'], { exitAfter: false });
  const p = runFill({ dir: 'd', script: 's', spawn, signal: ctl.signal });
  setTimeout(() => ctl.abort(), 30);
  assert.equal((await p).e, 'cancelled');
  assert.equal(calls[0].child.killed, true);
  const pre = new AbortController(); pre.abort(); let spawned = false;
  assert.equal((await runFill({ dir: 'd', script: 's', signal: pre.signal, spawn: () => { spawned = true; } })).e, 'cancelled');
  assert.equal(spawned, false);
  assert.equal((await runFill({ dir: 'd', script: 's', spawn: fakeSpawn(['{"e":"found"}', '{"e":"aborted","step":"files"}']).spawn })).e, 'aborted');
  const boom = () => { throw new Error('no powershell'); };
  assert.equal((await runFill({ dir: 'd', script: 's', spawn: boom })).e, 'error');
});

function ui(addResult) {
  const calls = []; let resolveAdd;
  const invoke = (name, payload) => {
    calls.push([name, payload]);
    if (name === 'add-stickers') return new Promise(r => { resolveAdd = r; });
    return Promise.resolve(true);
  };
  const s = createStickers(invoke, () => {});
  const click = sel => {
    const [k, v] = sel; const ds = { [k]: v ?? '' };
    s.click({ target: { closest: () => ({ disabled: false, dataset: ds }) } });
  };
  return { s, calls, click, finish: v => resolveAdd(v ?? addResult) };
}
const tick = () => new Promise(r => setImmediate(r));

test('底栏：没选图默认加当前整套；选了图只加选中的；保存到文件夹保留为次按钮', async () => {
  const { s, calls, click, finish } = ui();
  let html = s.html();
  assert.match(html, /添加这套 24 张到 WeLink/);
  assert.match(html, /只保存到文件夹/);
  assert.match(html, /😊 → ♥ → ＋/);
  click(['wbstItem', '22-01']); click(['wbstItem', '23-02']);
  html = s.html();
  assert.match(html, /添加已选 2 张到 WeLink/);
  click(['wbstAdd']); await tick();
  assert.deepEqual(calls.at(-1), ['add-stickers', { ids: ['22-01', '23-02'] }]);
  finish({ ok: false, cancelled: true, error: '已取消，选中的表情还在。' }); await tick(); await tick();
  assert.match(s.html(), /添加已选 2 张到 WeLink/);
});

test('底栏：等候 → 填写 → 完成；倒计时、取消、超时与失败文案', async () => {
  const t1 = ui();
  t1.click(['wbstAdd']); await tick();
  assert.equal(t1.calls.at(-1)[1].ids.length, 24);
  assert.match(t1.s.html(), /正在准备…/);
  t1.s.progress({ waiting: true, deadline: Date.now() + 60000, count: 24, launched: true });
  let html = t1.s.html();
  assert.match(html, /WeLink 聊天框点 😊/); assert.match(html, /点 ♥ 收藏/); assert.match(html, /点 ＋/);
  assert.match(html, /已打开 WeLink，24 张已备好。/); assert.match(html, /还会等 (60|59) 秒/);
  assert.match(html, /data-wbst-cancel/);
  t1.click(['wbstCancel']); await tick();
  assert.equal(t1.calls.at(-1)[0], 'cancel-stickers');
  t1.s.progress({ filling: true }); assert.match(t1.s.html(), /正在选好 24 张…/); assert.doesNotMatch(t1.s.html(), /还会等/);
  t1.finish({ ok: true, count: 24, dir: 'D:\\p', fill: { e: 'filled', count: 24, closed: true, ms: 2495 } }); await tick(); await tick();
  html = t1.s.html();
  assert.match(html, /✓ 已把 24 张交给 WeLink（2.5 秒）/);
  assert.match(html, /再加一套/);
  t1.click(['wbstAgain']); assert.match(t1.s.html(), /添加这套 24 张到 WeLink/);

  const t2 = ui(); t2.click(['wbstAdd']); await tick();
  t2.finish({ ok: true, count: 24, dir: 'D:\\p', fill: { e: 'timeout' } }); await tick(); await tick();
  html = t2.s.html();
  assert.match(html, /60 秒内没看到 WeLink 的选图窗口，已停止，没有改动任何东西。/);
  assert.match(html, /图片已存好：D:\\p/); assert.match(html, /打开文件夹/); assert.match(html, /再试一次/);
  t2.click(['wbstFolder']); await tick(); assert.equal(t2.calls.at(-1)[0], 'open-sticker-folder');

  const t3 = ui(); t3.click(['wbstAdd']); await tick();
  t3.finish({ ok: true, count: 24, dir: 'D:\\p', fill: { e: 'filled', count: 24, closed: false } }); await tick(); await tick();
  assert.match(t3.s.html(), /WeLink 没有接受这些图片/);
  // 审查 P1：终态之后迟到的等候事件不能把界面拉回倒计时；翻页/换套后底栏回到正常。
  t3.s.progress({ waiting: true, deadline: Date.now() + 60000, count: 24 });
  assert.doesNotMatch(t3.s.html(), /还会等/);
  t3.click(['wbstNext']);
  assert.match(t3.s.html(), /添加这套 24 张到 WeLink/); assert.match(t3.s.html(), /只保存到文件夹/);
  const t5 = ui(); t5.click(['wbstAdd']); await tick();
  t5.finish({ ok: true, count: 24, dir: 'D:\\p', fill: { e: 'aborted', step: 'files' } }); await tick(); await tick();
  assert.match(t5.s.html(), /选图窗口被关掉了，没有添加/); assert.doesNotMatch(t5.s.html(), /已把/);

  const t4 = ui(); t4.click(['wbstAdd']); await tick();
  t4.finish({ ok: false, error: '内源下载中断，请检查公司网络后重试。' }); await tick(); await tick();
  assert.match(t4.s.html(), /内源下载中断/); assert.doesNotMatch(t4.s.html(), /图片已存好/);
});

test('英文界面：新文案都有译文', () => {
  const i18n = require('../core/i18n');
  const before = i18n.getLanguage();
  try {
    i18n.setLanguage('en');
    for (const zh of ['添加这套 24 张到 WeLink', '只保存到文件夹', '还会等 52 秒', '已打开 WeLink，24 张已备好。',
      '✓ 已把 24 张交给 WeLink（2.5 秒）。在 WeLink 表情面板的 ♥ 收藏里就能用。', '60 秒内没看到 WeLink 的选图窗口，已停止，没有改动任何东西。',
      '这套 24 张。点「添加到 WeLink」，再到 WeLink 点 😊 → ♥ → ＋，整套自动选好。', 'WeLink 聊天框点 😊', '点 ♥ 收藏', '点 ＋', 'HUB-H 自动选好 24 张']) {
      assert.notEqual(i18n.translate(zh), zh, zh);
    }
  } finally { i18n.setLanguage(before); }
});

test('第二轮审查：未提交不算成功、卡住不说没看到窗口、部分选图文案、另存为框不碰', async () => {
  const { SCRIPT: S } = require('../main/ipc/welink-sticker-fill');
  assert.match(S, /!IsSave\(h\)/);
  const t = ui(); t.click(['wbstAdd']); await tick();
  t.finish({ ok: true, count: 24, dir: 'D:\p', fill: { e: 'filled', count: 24, sent: false, closed: true } }); await tick(); await tick();
  assert.doesNotMatch(t.s.html(), /已把 24 张交给/);
  const a = ui(); a.click(['wbstAdd']); await tick();
  a.finish({ ok: true, count: 24, dir: 'D:\p', fill: { e: 'aborted', step: 'stuck', open: true } }); await tick(); await tick();
  assert.match(a.s.html(), /WeLink 没有接受这些图片/); assert.doesNotMatch(a.s.html(), /60 秒内没看到/);
  const p = ui(); p.click(['wbstItem', '22-01']); p.click(['wbstItem', '22-02']);
  assert.match(p.s.html(), /自动选好这 2 张/); assert.doesNotMatch(p.s.html(), /整套自动选好/);
  const noisy = await runFill({ dir: 'd', script: 's', spawn: fakeSpawn(['null', '42', '{"x":1}', '{"e":"ready","files":2}', '{"e":"timeout"}']).spawn });
  assert.equal(noisy.e, 'timeout');
});

test('第二轮复核：添加结束后翻页、换套，底栏不残留「正在保存图片」', async () => {
  for (const fill of [{ e: 'filled', count: 24, sent: true, closed: true, ms: 1000 }, { e: 'timeout' }, { e: 'aborted', open: false }]) {
    const t = ui(); t.click(['wbstAdd']); await tick();
    t.s.progress({ saving: true });
    t.finish({ ok: true, count: 24, dir: 'D:\p', fill }); await tick(); await tick();
    t.click(['wbstNext']);
    const html = t.s.html();
    assert.doesNotMatch(html, /正在保存图片|正在检查本机图包/);
    assert.match(html, /这套 24 张。点「添加到 WeLink」/);
  }
});
