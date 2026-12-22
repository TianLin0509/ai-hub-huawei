'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { AgentCenterCloud } = require('../core/skill-plaza/agentcenter-cloud');
const scenes = require('../core/skill-plaza/scenes');
const { buildItems } = require('../renderer/skill-catalog');
const { filterItems } = require('../renderer/skill-plaza-page');
const { catalog } = require('../core/skill-plaza/full-catalog');

function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'full-plaza-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const options = { signal: new AbortController().signal, notify() {} };
  const all = scenes.curatedCloudItems().filter(x => x.kind !== 'cli');
  const state = { calls: 0, failed: 0, now: Date.now() };
  const cloud = new AgentCenterCloud({ dataDir, domain: () => 'example.org', now: () => state.now,
    runInPage: async (_, script) => {
      state.calls++;
      const plan = JSON.parse(script.match(/const plan = (.*);/)[1]);
      const results = plan.map(p => {
        if (p.key === 'stats') return { key: p.key, stats: { assetCount: all.length } };
        const page = p.body.pageNum, size = 5;
        const group = all.filter(x => x.kind === p.kind);
        const rows = group.slice((page - 1) * size, page * size).map(x => ({ name: x.name }));
        if (state.dirty && page === 1 && p.key === 'skills') rows[0] = null;
        return { key: p.key, status: page === state.failed ? 503 : 200, page, size, total: state.drop && page === 2 ? 0 : group.length, rows };
      });
      return { ok: true, text: JSON.stringify({ results }) };
    } });
  return { cloud, options, state, all };
}

test('三类按各自页数读到末页，末页可搜，24 小时内直接使用快照', async t => {
  const { cloud, options, state, all } = setup(t);
  assert.equal(state.calls, 0);
  const first = await catalog(cloud, options);
  assert.ok(state.calls > 3);
  assert.equal(first.items.length, all.length);
  const list = buildItems({ cloudItems: first.items.concat(first.items) });
  assert.equal(list.length, all.length);
  const last = first.items.at(-1);
  assert.ok(filterItems(list, { query: last.name }).some(x => x.id === last.id));
  const calls = state.calls;
  const cached = await catalog(cloud, options);
  assert.equal(cached.cached, true);
  assert.equal(state.calls, calls);
  state.now += 86400001;
  state.failed = 2;
  const emitted = [];
  const fail = await catalog(cloud, { ...options, notify: r => emitted.push(r) });
  assert.ok(fail.stale && fail.error);
  assert.equal(emitted[0].items.at(-1).id, last.id);
  assert.equal(emitted.filter(r => r.items).length, 1);
  state.now -= 86400001;
  assert.equal((await catalog(cloud, options)).items.length, all.length);
});

test('退出市场立即停止后续翻页，残页不作为完整快照', async t => {
  const { cloud, state } = setup(t);
  const ac = new AbortController();
  const out = await catalog(cloud, { signal: ac.signal, notify: () => ac.abort() });
  assert.ok(out.aborted);
  assert.equal(state.calls, 1);
  assert.deepEqual(fs.readdirSync(cloud.dataDir), []);
});

test('总数倒退不能截断快照，单条缺失仍可搜其余条目', async t => {
  const { cloud, options, state, all } = setup(t);
  state.drop = true;
  assert.ok((await catalog(cloud, options)).error);
  assert.deepEqual(fs.readdirSync(cloud.dataDir), []);
  state.drop = false; state.dirty = true;
  assert.equal((await catalog(cloud, options)).items.length, all.length - 1);
});

test('退出中断临时页面不应上报登录失效', async () => {
  const ac = new AbortController();
  const center = { withPage: (_, visit) => visit({
    on() {}, off() {}, send: async method => {
      if (method === 'Page.navigate') ac.abort();
      return {};
    }, get closed() { return ac.signal.aborted; },
  }) };
  const cloud = new AgentCenterCloud({ domain: () => 'example.org', center: () => center });
  const result = await cloud.withMarket(ac.signal, () => assert.fail());
  assert.ok(result.aborted && !result.needsLogin);
});
