'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { weclawCatalog } = require('../core/skill-plaza/weclaw-catalog');
const { registerSkillPlazaIpc } = require('../main/ipc/skill-plaza-handlers');

function setup(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-index-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  function write(name, body) {
    const file = path.join(homeDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  }
  const service = { homeDir, lastInstallFile: path.join(homeDir, 'app/client.exe'),
    findInstall: () => { throw Error('不应再次同步查安装路径'); },
    cloud: { status() { throw Error('员工助手清单不应访问网络'); } } };
  return { service, write };
}

test('按类型去重，只取名称，不执行插件或序列化配置', async t => {
  const { service, write } = setup(t);
  write('.config/weclaw/opencode/plugins/office.js', "throw Error('不得加载')");
  write('app/opencode-config/official_configs/plugins/Office.js', 'invalid js');
  write('app/opencode-config/official_configs/mcps/local/package.json',
    { mcpServers: { office: { command: 'private' }, disabled: { enabled: false } } });
  write('.config/weclaw/scenario/demo/opencode.json', { plugin: ['@tools/pkg@1.0.1', 'file:///private'],
    mcp: { office: {}, browser: { url: 'https://private', headers: { token: 'foo' } } } });
  const result = await weclawCatalog(service);
  assert.equal(result.ok, true);
  assert.deepEqual(result.counts, { plugins: 2, mcps: 2 });
  assert.equal(result.items.every(i => i.use === 'unavailable' && i.source === 'weclaw-tools'), true);
  assert.doesNotMatch(JSON.stringify(result), /private|token|disabled|foo|client.exe/);
});

test('清单损坏仍保留其他数据，不跟随父目录链接', async t => {
  const { service, write } = setup(t);
  write('.config/weclaw/opencode/opencode.json', '{');
  write('.skillhub/workspace/plugin/visible.js', '');
  write('target/default/plugins/hidden.js', '');
  fs.symlinkSync(path.join(service.homeDir, 'target'), path.join(service.homeDir, '.config/weclaw/package'), 'junction');
  const result = await weclawCatalog(service);
  assert.equal(result.ok, false);
  assert.deepEqual(result.items.map(i => i.name), ['visible']);
});

test('按需读取，找不到目录、非公司服务、未知来源和停止请求都不拉远端', async t => {
  const { service } = setup(t);
  service.lastInstallFile = '';
  const sender = new EventEmitter();
  const handlers = {};
  registerSkillPlazaIpc({ handle: (key, cb) => { handlers[key] = cb; } }, () => service);
  const invoke = request => handlers['skill-plaza:catalog']({ sender }, request);
  assert.ok((await invoke({ source: 'invalid' })).error);
  assert.deepEqual((await invoke({ source: 'weclaw' })).items, []);
  const pending = invoke({ source: 'weclaw' });
  assert.ok((await invoke({ source: 'weclaw', stop: true })).aborted);
  assert.ok((await pending).aborted);
  assert.equal(sender.listenerCount('destroyed'), 0);
  service.cloud = null;
  assert.equal((await invoke({ source: 'weclaw' })).enabled, false);
});

test('用户停用覆盖本地与安装包清单，只使用已探明的安装位置', async t => {
  const { service, write } = setup(t);
  service.findInstall = () => '';
  const mcp = { office: { enabled: false } };
  write('.config/weclaw/opencode/opencode.json', { mcp });
  write('.config/weclaw/opencode/mcps/pkg/server.json', { mcpServers: { Office: {} } });
  write('app/opencode-config/official_configs/opencode.json', { mcp: { office: {}, docs: {} } });
  const result = await weclawCatalog(service);
  assert.deepEqual(result.items.map(x => x.name), ['docs']);
});

test('插件目录无权限不影响 MCP，场景目录链接不遍历，未安装不再同步定位', async t => {
  const { service, write } = setup(t);
  service.lastInstallFile = '';
  write('.config/weclaw/opencode/plugins/item.js', '');
  write('.config/weclaw/opencode/opencode.json', { mcp: { docs: {} } });
  write('other/demo/plugins/unsafe.js', '');
  const scenario = path.join(service.homeDir, '.config/weclaw/scenario');
  fs.symlinkSync(path.join(service.homeDir, 'other'), scenario, 'junction');
  const api = require('node:fs/promises');
  const readdir = api.readdir;
  let followed = false;
  t.mock.method(api, 'readdir', async (dir, opts) => {
    if (dir.startsWith(scenario)) followed = true;
    if (path.basename(dir) === 'plugins') throw Object.assign(Error(), { code: 'EACCES' });
    return readdir(dir, opts);
  });
  const result = await weclawCatalog(service);
  assert.equal(result.ok, false);
  assert.equal(followed, false);
  assert.deepEqual(result.items.map(x => x.name), ['docs']);
});
