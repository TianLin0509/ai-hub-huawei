'use strict';
// 群聊里的 Claude 按用户自己的插件设置启动；只有无人值守会话仍关掉那份清单。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-group-plugins-'));
process.env.CLAUDE_HUB_DATA_DIR = path.join(root, 'data');
fs.mkdirSync(process.env.CLAUDE_HUB_DATA_DIR, { recursive: true });
const home = path.join(root, 'claude');
fs.mkdirSync(home, { recursive: true });
const userSettings = JSON.stringify({ enabledPlugins: { 'frontend-design@claude-plugins-official': true, 'code-review@claude-plugins-official': true } });
fs.writeFileSync(path.join(home, 'settings.json'), userSettings);
const { SessionManager, _private } = require('../core/session-manager');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const env = () => ({ CLAUDE_CONFIG_DIR: home });
// 一条启动命令里所有 --settings 文件合起来写了哪些插件开关。
function pluginsIn(command) {
  const found = {};
  for (const m of command.matchAll(/--settings (?:'([^']+)'|"([^"]+)"|(\S+))/g)) {
    const file = (m[1] || m[2] || m[3]).replace(/\\\\/g, '\\');
    Object.assign(found, JSON.parse(fs.readFileSync(file, 'utf8')).enabledPlugins || {});
  }
  return found;
}
const cases = {
  '卡片启动': extra => {
    const driver = _private.createNativeClaudeDriver('native', 'claude', { model: 'claude-haiku-5-5', lazyStart: true, mcpProfile: 'none', ...extra }, root, env(), false);
    const file = driver.options.settingsFile;
    return file ? JSON.parse(fs.readFileSync(file, 'utf8')).enabledPlugins || {} : {};
  },
  '终端启动': extra => pluginsIn(_private.buildClaudePtyLaunch('pty', 'claude', { model: 'claude-haiku-5-5', mcpProfile: 'none', ...extra }, root, env(), {}).cmd),
  '终端原地重启': extra => {
    const manager = new SessionManager();
    let command = '';
    try {
      manager.sessions.set('again', {
        info: { id: 'again', kind: 'claude', cwd: root, currentModel: { id: 'claude-haiku-5-5' }, mcpProfile: 'none', claudeConfigDir: home, ...extra },
        pty: { write(value) { command += value; }, kill() {}, options: { env: env() } }, pendingTimers: new Set(),
      });
      assert.equal(manager.relaunchCli('again'), true);
    } finally { manager.dispose(); }
    return pluginsIn(command);
  },
};

// DeepSeek 走 Claude 的会话原地重启是另一条分支，同样核对。
cases['DeepSeek 会话原地重启'] = extra => cases['终端原地重启']({ kind: 'deepseek-claude', currentModel: { id: 'deepseek-v4-pro' }, ...extra });

for (const [name, launch] of Object.entries(cases)) {
  test(`${name}：群聊成员不带任何插件开关，用户开着的照常可用`, () => {
    assert.deepEqual(launch({ meetingId: 'room' }), {});
    assert.deepEqual(launch({}), {}, '与单人会话一致');
    assert.equal(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'), userSettings);
  });
  test(`${name}：无人值守会话仍关掉清单里的插件`, () => {
    for (const extra of [{ autonomous: true }, { autonomous: true, meetingId: 'room' }]) {
      const plugins = launch(extra);
      assert.equal(plugins['code-review@claude-plugins-official'], false);
      assert.ok(Object.values(plugins).every(v => v === false));
    }
  });
}
