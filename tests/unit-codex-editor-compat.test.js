'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { configureCodexEditorInput } = require('../core/codex-editor-input');

// 群聊里的 Codex 终端已要求先关编辑器。只有这条提示、还没收到模式切换时，不能再敲 Ctrl+G 或降级粘贴。
test('外部编辑器等待提示单独到达时不补按、不退回普通粘贴，提示如何继续', async t => {
  for (const tested of [true, false]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-editor-wait-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const channel = configureCodexEditorInput({ CODEX_HOME: root }, { dataDir: root, cwd: root, platform: 'win32', capabilities: { tested } });
    t.after(() => channel.dispose());
    const keys = [];
    let failure;
    try {
      await channel.load('继续核对这条群聊消息。'.repeat(240), data => {
        keys.push(data);
        channel.onOutput('\r\n\x1b[');
        channel.onOutput('2mSave and close external edi');
        channel.onOutput('tor to continue.\x1b[0m' + (tested ? '\r\n' : ''));
      }, { timeoutMs: 35, startupMs: 65, repressMs: 10 });
    } catch (error) { failure = error; }
    assert.deepEqual(keys, ['\x07']);
    assert.equal(failure?.notSent, true);
    assert.match(failure.message, /编辑器/);
    assert.equal(channel.failed, true);
  }
});

test('编辑器提示只阻止补按，不能代替回执或真实终端恢复', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-editor-resume-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ch = configureCodexEditorInput({ CODEX_HOME: root }, { dataDir: root, cwd: root, platform: 'win32', capabilities: { tested: false } });
  t.after(() => ch.dispose());
  const target = path.join(root, 'draft.txt');
  fs.writeFileSync(target, '');
  const message = '原来的换行和标点需要保留。\n'.repeat(200);
  let helper;
  const key = '\x07';
  const ok = ch.load(message, data => {
    assert.equal(data, key);
    ch.onOutput('\r\nSave and close external editor to continue.\r\n');
    ch.onOutput('\x1b[?2004l');
    helper = require('../core/codex-editor-helper').run(ch.directory, target).then(() => {
      ch.onOutput('\x1b[?2004h\x1b[?2026l');
    });
  }, { timeoutMs: 1800, startupMs: 1500 });
  await helper;
  assert.equal(await ok, true);
  assert.equal(fs.readFileSync(target, 'utf8'), message);
  assert.equal(ch.lastTransfer.presses, 1);
});

test('普通答复引用提示语仍按没有接手处理，保留未适配版本的粘贴途径', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-editor-quote-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ch = configureCodexEditorInput({ CODEX_HOME: root }, { dataDir: root, cwd: root, platform: 'win32', capabilities: { tested: false } });
  t.after(() => ch.dispose());
  const res = await ch.load('核对群聊草稿'.repeat(500), () => {
    ch.onOutput('示例：');
    ch.onOutput('Save and close external editor to continue.\r\n');
  }, { startupMs: 40, timeoutMs: 30 });
  assert.equal(res, false);
  assert.equal(ch.failed, false);
});

test('流式正文、缩进示例与历史重绘不应把长文本通道锁死', async t => {
  const wait = 'Save and close external editor to continue.';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-editor-redraw-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [a, b] of [
    [wait, ' This is an example.'],
    ['  ' + wait + '\r\n', ''],
    ['\x1b[?2026h\r\n' + wait + '\r\n', '› 输入消息\x1b[?2026l'],
    ['\x1b[7;1H' + wait, '\x1b[8;1H› '],
  ]) {
    const ch = configureCodexEditorInput({ CODEX_HOME: root }, { dataDir: root, cwd: root, platform: 'win32', capabilities: { tested: false } });
    t.after(() => ch.dispose());
    const result = ch.load('群聊原文'.repeat(600), () => ch.onOutput(a), { startupMs: 40, timeoutMs: 70 });
    // load 已进入等待，后续同一行或下一行的正文应当撤销早先的猜测。
    if (b) ch.onOutput(b);
    assert.equal(await result, false);
    assert.equal(ch.failed, false);
  }
});

test('ConPTY 用光标定位或清行显示等待提示时不再按键或粘贴', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-editor-position-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const msg = 'Save and close external editor to continue.';
  for (const chunks of [
    ['\x1b[25;1Hgpt · Context 62% left', '\x1b[24;', '1H' + msg],
    ['\x1b[24;1f› ', '\x1b[2K' + msg + '\x1b[25;1H'],
    ['working\x1b[1G' + msg + '\x1b[1E'],
    ['\r\n\x1b[2 ', 'q' + msg],
  ]) {
    const ch = configureCodexEditorInput({ CODEX_HOME: root }, { dataDir: root, cwd: root, platform: 'win32', capabilities: { tested: false } });
    t.after(() => ch.dispose());
    const keys = [];
    await assert.rejects(ch.load('原始消息'.repeat(600), key => {
      keys.push(key);
      for (const part of chunks) ch.onOutput(part);
    }, { startupMs: 80, timeoutMs: 35, repressMs: 10 }), e => e.notSent && /编辑器/.test(e.message));
    assert.deepEqual(keys, ['\x07']);
  }
});

test('超出实测范围的 Codex 先尝试 Ctrl+G，无响应才退回普通粘贴', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-editor-compat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { CODEX_HOME: root, VISUAL: 'user-editor' };
  const channel = configureCodexEditorInput(env, { dataDir: root, cwd: root, platform: 'win32',
    capabilities: { tested: false, version: '0.999.0', compatibilityNotice: 'CLI 版本 0.999.0 未经测试，已用兼容方式启动' } });
  t.after(() => channel.dispose());
  assert.equal(channel.untested, true);
  const writes = [], text = 'x'.repeat(2200);
  assert.equal(await channel.load(text, data => writes.push(data), { startupMs: 30 }), false);
  assert.deepEqual(writes, ['\x07']);
  assert.equal(channel.failed, false);
  assert.equal(fs.existsSync(path.join(channel.directory, 'request.json')), false);
  assert.ok(JSON.parse(fs.readFileSync(path.join(channel.directory, 'cancelled.json'), 'utf8')).id);
});

test('超出实测范围但能交接的 Codex 仍用外部编辑器，不退回普通粘贴', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-editor-success-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const channel = configureCodexEditorInput({ CODEX_HOME: root }, { dataDir: root, cwd: root, platform: 'win32', capabilities: { tested: false } });
  t.after(() => channel.dispose());
  const text = 'x'.repeat(2200), writes = [];
  assert.equal(await channel.load(text, data => {
    writes.push(data);
    const request = JSON.parse(fs.readFileSync(path.join(channel.directory, 'request.json'), 'utf8'));
    fs.unlinkSync(path.join(channel.directory, 'request.json'));
    fs.writeFileSync(path.join(channel.directory, 'receipt.json'), JSON.stringify({ id: request.id, ok: true, digest: request.digest }));
    channel.onOutput('\x1b[?2004l\x1b[?2004h\x1b[?2026l');
  }, { startupMs: 100, timeoutMs: 100 }), true);
  assert.deepEqual(writes, ['\x07']);
  assert.equal(channel.lastTransfer.chars, text.length);
});

test('Codex 已进入编辑器而未确认恢复时不得重复粘贴', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-editor-engaged-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const channel = configureCodexEditorInput({ CODEX_HOME: root }, { dataDir: root, cwd: root, platform: 'win32', capabilities: { tested: false } });
  t.after(() => channel.dispose());
  await assert.rejects(channel.load('x'.repeat(2200), () => channel.onOutput('\x1b[?2004l'), { timeoutMs: 30 }), { notSent: true });
  assert.equal(channel.failed, true);
});

test('超时取消瞬间 helper 抢先接管请求时不得退回重复粘贴', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-editor-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const channel = configureCodexEditorInput({ CODEX_HOME: root }, { dataDir: root, cwd: root, platform: 'win32', capabilities: { tested: false } });
  t.after(() => channel.dispose());
  const cancel = channel.cancel.bind(channel);
  channel.cancel = id => {
    fs.renameSync(path.join(channel.directory, 'request.json'), path.join(channel.directory, 'active.json'));
    cancel(id);
  };
  await assert.rejects(channel.load('x'.repeat(2200), () => {}, { startupMs: 30 }), { notSent: true });
  assert.equal(channel.failed, true);
});

for (const tested of [null, true]) {
  test(`探测${tested === null ? '失败' : '通过'}的 Codex 保留既有外部编辑器通道及清理行为`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-editor-compat-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = { CODEX_HOME: root, VISUAL: 'user-editor' };
    const channel = configureCodexEditorInput(env, { dataDir: root, cwd: root, platform: 'win32', capabilities: { tested } });
    assert.ok(channel);
    assert.equal(JSON.parse(fs.readFileSync(path.join(channel.directory, 'session.json'), 'utf8')).visual, 'user-editor');
    assert.match(env.VISUAL, /editor\.cmd/);
    channel.dispose();
    assert.equal(fs.existsSync(channel.directory), false);
  });
}

test('APPDATA npm 与 PATH native 并存时，PTY 路径绑定被探测的 npm 安装', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-selected-pty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appdata = path.join(root, 'appdata'), other = path.join(root, 'native');
  const shimDir = path.join(appdata, 'npm');
  fs.mkdirSync(shimDir, { recursive: true }); fs.mkdirSync(other);
  fs.writeFileSync(path.join(shimDir, 'codex.cmd'), '@echo off\r\n');
  fs.writeFileSync(path.join(other, 'codex.exe'), 'native');
  const env = { APPDATA: appdata, PATH: other };
  const commands = require('../main/codex-windows-command');
  const selected = commands.locateWindowsCodex(env);
  assert.equal(selected.kind, 'npm');
  assert.equal(commands.ensureCodexOnSessionPath(env), true);
  const ptySelection = commands.locateWindowsCodex({ PATH: env.PATH });
  assert.equal(ptySelection.shim, selected.shim);
  assert.equal(env.PATH.split(path.delimiter)[0], shimDir);
});
