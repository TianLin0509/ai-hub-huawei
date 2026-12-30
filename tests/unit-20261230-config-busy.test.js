'use strict';
// 2026-12-30：config.json 被短暂占用时，不能把空白设置缓存到关软件为止，更不能写回去盖掉原文件和备份。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-busy-'));
process.env.CLAUDE_HUB_DATA_DIR = dir; delete process.env.CLAUDE_PROXY;
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const cfg = require('../core/hub-config');
const FILE = path.join(dir, 'config.json'), BAK = FILE + '.bak';
const conf = root => ({ workspace: { default_root: root } });
const put = (main, bak) => { for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f)); if (main !== null) fs.writeFileSync(FILE, main); if (bak) fs.writeFileSync(BAK, bak); cfg.clearConfigCache(); };
function busy(file, times, run) {
  const orig = fs.readFileSync; let left = times;
  fs.readFileSync = function (f, ...a) { if (path.resolve(String(f)) === file && left-- > 0) throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' }); return orig.call(this, f, ...a); };
  try { return run(); } finally { fs.readFileSync = orig; }
}

test('短暂占用：等一下读到真实设置', () => {
  put(JSON.stringify(conf('D:/A')));
  assert.equal(busy(FILE, 2, () => cfg.getConfig()).defaultWorkspaceRoot, 'D:/A');
});

test('一直占用：先用备份、不缓存、不卡界面，占用解除后立刻是真实设置', () => {
  put(JSON.stringify(conf('D:/A')), JSON.stringify(conf('D:/OLD')));
  const at = Date.now();
  assert.equal(busy(FILE, Infinity, () => { cfg.getConfig(); return cfg.getConfig(); }).defaultWorkspaceRoot, 'D:/OLD');
  assert.ok(Date.now() - at < 1000, `两次取配置共 ${Date.now() - at} ms`);
  assert.equal(cfg.getConfig().defaultWorkspaceRoot, 'D:/A');
  put(JSON.stringify(conf('D:/A')));
  assert.equal(busy(FILE, Infinity, () => cfg.getConfig()).defaultWorkspaceRoot, '');
  assert.equal(cfg.getConfig().defaultWorkspaceRoot, 'D:/A', '空白默认值没被缓存');
});

test('读不到时保存一律报错，原文件和备份都不动', () => {
  const main = JSON.stringify(conf('D:/A')), bak = JSON.stringify(conf('D:/OLD'));
  put(main, bak);
  busy(FILE, Infinity, () => {
    assert.throws(() => cfg.readConfigJsonForUpdate(), { code: 'EBUSY' });
    assert.throws(() => cfg.saveConfig({}), { code: 'EBUSY' });
  });
  put('{"broken', bak);
  busy(BAK, Infinity, () => assert.throws(() => cfg.readConfigJsonForUpdate(), { code: 'EBUSY' }));
  assert.equal(busy(BAK, Infinity, () => cfg.getConfig()).defaultWorkspaceRoot, '');
  assert.equal(cfg.getConfig().defaultWorkspaceRoot, 'D:/OLD', '备份读得到之后不再是空白');
  assert.equal(fs.readFileSync(FILE, 'utf8'), '{"broken', '主文件坏、备份暂时读不到：不写空白设置');
  assert.equal(cfg.readConfigJsonForUpdate().workspace.default_root, 'D:/OLD');
});

test('主文件和备份都坏了：从空白开始前先留下坏文件', () => {
  put('{"broken', '{"also');
  assert.deepEqual(cfg.readConfigJsonForUpdate(), {});
  const kept = fs.readdirSync(dir).filter(f => f.startsWith('config.json.corrupt-'));
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, kept[0]), 'utf8'), '{"broken');
});
