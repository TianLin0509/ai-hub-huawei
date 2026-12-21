'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadHistory, entriesSince, appendRelease, toPublicHistory, FILE } = require('../core/app-update/release-history');

const sample = [
  { version: '5.5.15', date: '2026-11-07', notes: ['c'] },
  { version: '5.5.13', date: '2026-11-06', notes: ['b'] },
  { version: '5.5.11', date: '2026-11-05', notes: ['a'] },
];

test('升级跨了几个版本时，中间每个版本的改动都算进来', () => {
  assert.deepEqual(entriesSince(sample, '5.5.11', '5.5.15').map(e => e.version), ['5.5.15', '5.5.13']);
});

test('没升级、新装、降级都不算有更新', () => {
  assert.deepEqual(entriesSince(sample, '5.5.15', '5.5.15'), []);
  assert.deepEqual(entriesSince(sample, '', '5.5.15'), []);
  assert.deepEqual(entriesSince(sample, '5.5.15', '5.5.13'), []);
});

test('比当前版本新的日志不显示（日志文件和程序版本对不上时）', () => {
  assert.deepEqual(entriesSince(sample, '5.5.11', '5.5.13').map(e => e.version), ['5.5.13']);
});

test('日志文件写坏或不存在时只当没有日志，不影响启动', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whats-new-'));
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{ not json');
  assert.deepEqual(loadHistory({ file: bad }), []);
  assert.deepEqual(loadHistory({ file: path.join(dir, 'missing.json') }), []);
  const partial = path.join(dir, 'partial.json');
  fs.writeFileSync(partial, JSON.stringify({ entries: [{ version: 'x', notes: ['a'] }, { version: '1.0.0', notes: [] }, { version: '1.0.1', notes: ['ok'] }, null] }));
  assert.deepEqual(loadHistory({ file: partial }).map(e => e.version), ['1.0.1']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('发版时新版本放最前，重发同一版本不留两条', () => {
  let h = appendRelease({ schema: 1, entries: sample }, { version: '5.5.16', date: '2026-11-08', notes: ['d'], publicNotes: ['pd'] });
  assert.equal(h.entries[0].version, '5.5.16');
  assert.deepEqual(h.entries[0].publicNotes, ['pd']);
  h = appendRelease(h, { version: '5.5.16', date: '2026-11-08', notes: ['d2'] });
  assert.equal(h.entries.filter(e => e.version === '5.5.16').length, 1);
  assert.deepEqual(h.entries[0].notes, ['d2']);
});

test('公开版用公开说明；没有公开说明的按规则过滤，滤空的版本不留', () => {
  const history = { entries: [
    { version: '2.0.0', date: 'd', notes: ['成员专属'], publicNotes: ['公开写法'] },
    { version: '1.1.0', date: 'd', notes: ['可以公开', '不能公开'] },
    { version: '1.0.0', date: 'd', notes: ['不能公开'] },
  ] };
  const out = toPublicHistory(history, line => line !== '不能公开');
  assert.deepEqual(out.entries.map(e => e.version), ['2.0.0', '1.1.0']);
  assert.deepEqual(out.entries[0].notes, ['公开写法']);
  assert.deepEqual(out.entries[1].notes, ['可以公开']);
  assert.ok(!JSON.stringify(out).includes('publicNotes'));
});

test('随程序发的日志文件格式正确，且包含当前版本', () => {
  const entries = loadHistory({ file: FILE });
  assert.ok(entries.length > 0);
  const { version } = require('../package.json');
  assert.ok(entries.some(e => e.version === version), `更新日志里没有当前版本 ${version}`);
});

test('更新日志弹窗按模块高亮标签，并默认只展开最近 5 版及全部未读，更早版本折叠', () => {
  const vm = require('node:vm');
  const openWith = ({ total = 8, seen = `1.0.${total}` } = {}) => {
    let dialogNode = null;
    const makeEl = tag => ({
      tagName: tag.toUpperCase(), className: '', innerHTML: '', open: false, style: {},
      setAttribute() {}, addEventListener() {}, before() {}, remove() {},
      showModal() { this.open = true; }, close() { this.open = false; },
    });
    const document = {
      readyState: 'complete', createElement: makeEl,
      getElementById: () => null, querySelector: () => null,
      head: { append() {} },
      body: { appendChild: node => { dialogNode = node; } },
    };
    const entries = Array.from({ length: total }, (_, i) => ({
      version: i < 6 ? `1.0.${total - i}` : `0.9.${total - i}`,
      date: '2026-12-02',
      notes: i === 0
        ? ['【命令行工具】修复一键安装', '会议：新增低开销开关', '注意：升级前请先保存工作', '设置 → 高级：普通描述不误拆']
        : [`【更新】第 ${total - i} 版说明`],
    }));
    const store = new Map(seen ? [['hub:whatsNew:lastSeenVersion', seen]] : []);
    const window = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/whats-new.js'), 'utf8'), {
      document, window, setTimeout: () => 1, clearTimeout() {},
      localStorage: { getItem: k => store.get(k), setItem: (k, v) => store.set(k, v) },
      require: name => {
        if (name === '../core/distribution') return { updateConfig: {}, editionVersion: `1.0.${total}`, target: 'company', featureEnabled: () => true };
        if (name === '../core/app-update/release-history') return { entriesSince, loadHistory: () => entries };
        if (name === '../core/data-dir') return { getHubDataDir: () => os.tmpdir() };
        if (name === './feature-search') return { loadFeatureIndex: () => [], availability: () => false };
        if (name.startsWith('./')) return require(path.join(__dirname, '../renderer', name));
        return require(name);
      },
    });
    window.__whatsNew.open();
    return dialogNode.innerHTML;
  };

  const html8 = openWith({ total: 8, seen: '1.0.8' });
  assert.match(html8, /<span class="wn-badge">命令行工具<\/span>修复一键安装/);
  assert.match(html8, /<span class="wn-badge">会议<\/span>新增低开销开关/);
  assert.doesNotMatch(html8, /<span class="wn-badge">注意/);
  assert.doesNotMatch(html8, /<span class="wn-badge">设置/);
  assert.match(html8, /<details class="wn-older"><summary>展开更早的 3 个版本<\/summary>/);

  const htmlUnread6 = openWith({ total: 8, seen: '0.9.2' });
  assert.match(htmlUnread6, /<details class="wn-older"><summary>展开更早的 2 个版本<\/summary>/);
  assert.match(openWith({ total: 8, seen: '1.0.7' }), /修复一键安装/, '补丁仍可手动查阅');

  const html4 = openWith({ total: 4, seen: '1.0.4' });
  assert.doesNotMatch(html4, /wn-older/);
});
