'use strict';
// 内源 #3183、#3176 回归测试：桌宠云会议录制提示卡点「这次不用」「以后不再问」或 × 立刻消失；
// 「以后不再问」落盘重启后仍生效；会议结束自动收起卡片与胶囊。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMeetingFlow } = require('../core/hub-pet/meeting-flow');
const { createSettingsStore } = require('../core/hub-pet/settings');
const { mergeMainState } = require('../renderer/hub-pet/pet-motion');
const HubPetMeet = require('../renderer/hub-pet/pet-meet');

function makeDom() {
  const makeEl = (tag, id = '') => {
    const el = {
      tagName: tag.toUpperCase(),
      id,
      className: '',
      textContent: '',
      title: '',
      hidden: false,
      disabled: false,
      dataset: {},
      attributes: {},
      children: [],
      listeners: {},
      offsetWidth: 120,
      classList: {
        _set() { return new Set(String(el.className || '').split(/\s+/).filter(Boolean)); },
        add(...names) { const s = this._set(); for (const n of names) if (n) s.add(n); el.className = [...s].join(' '); },
        remove(...names) { const s = this._set(); for (const n of names) s.delete(n); el.className = [...s].join(' '); },
        contains(n) { return this._set().has(n); },
        toggle(n, force) { const s = this._set(); const on = force === undefined ? !s.has(n) : !!force; if (on) s.add(n); else s.delete(n); el.className = [...s].join(' '); return on; },
      },
      setAttribute(k, v) { el.attributes[k] = String(v); },
      getAttribute(k) { return el.attributes[k] ?? null; },
      append(...nodes) {
        for (const n of nodes) {
          el.children.push(typeof n === 'string' ? { nodeType: 3, textContent: n } : n);
        }
      },
      replaceChildren(...nodes) {
        el.children = [];
        el.append(...nodes);
        el.textContent = el.children.map(c => c.textContent || '').join('');
      },
      addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn); },
      click() {
        if (el.disabled) return;
        for (const fn of el.listeners.click || []) fn({ stopPropagation() {}, preventDefault() {}, target: el });
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = node => {
          for (const c of node.children || []) {
            if (c && c.tagName) {
              if (sel === 'button' && c.tagName === 'BUTTON') out.push(c);
              walk(c);
            }
          }
        };
        walk(el);
        return out;
      },
    };
    return el;
  };

  const ids = {
    mcard: makeEl('div', 'mcard'),
    'mcard-close': makeEl('button', 'mcard-close'),
    'mcard-title': makeEl('b', 'mcard-title'),
    'mcard-text': makeEl('p', 'mcard-text'),
    'mcard-lines': makeEl('ul', 'mcard-lines'),
    'mcard-buttons': makeEl('div', 'mcard-buttons'),
    'mcard-talk': makeEl('div', 'mcard-talk'),
    'mcard-foot': makeEl('div', 'mcard-foot'),
    'meet-pill': makeEl('button', 'meet-pill'),
    'meet-pill-text': makeEl('span', 'meet-pill-text'),
  };
  ids.mcard.hidden = true;
  ids['meet-pill'].hidden = true;
  ids['mcard-lines'].hidden = true;
  ids['mcard-buttons'].hidden = true;
  ids['mcard-talk'].hidden = true;
  ids['mcard-foot'].hidden = true;

  return {
    ids,
    document: {
      getElementById: id => ids[id] || null,
      createElement: tag => makeEl(tag),
      createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
    },
  };
}

function createHarness(dataDir) {
  const dom = makeDom();
  const prevDoc = global.document;
  global.document = dom.document;
  let rendererState = { pose: 'idle', role: '19-whale-maid', meet: null };
  let petMeet;
  const store = createSettingsStore({ dataDir, company: false, logger: { warn() {} } });
  store.update({ enabled: true });
  let clock = 1_000_000;
  let apps = [];
  let reg = false;
  let reply = () => ({ ok: false, code: 'no-window', error: '没找到云会议的窗口' });

  const pushToRenderer = () => {
    const meetView = flow.state() || null;
    // 与 main/hub-pet-controller.js evaluate() 完全一致：meetView 为空时省略 meet 字段
    const payload = {
      pose: 'idle',
      role: '19-whale-maid',
      ...(meetView ? { meet: meetView } : {}),
    };
    rendererState = mergeMainState(rendererState, payload);
    petMeet.show(rendererState.meet);
  };

  const flow = createMeetingFlow({
    now: () => clock,
    micApps: () => apps,
    readMeeting: async () => reg,
    meetings: () => ({ live: new Set(), asr: { status: () => ({ ready: true }) }, peek: () => null }),
    windows: async () => [],
    send: cmd => {
      queueMicrotask(() => { const v = reply(cmd); if (v) flow.result({ ...v, token: cmd.token }); });
      return true;
    },
    settings: () => store.get(),
    saveSettings: patch => store.update(patch),
    changed: pushToRenderer,
    logger: { warn() {} },
  });

  try {
    petMeet = HubPetMeet.create({
      api: {
        meet: (action, value) => {
          flow.act(String(action || ''), String(value || ''));
          pushToRenderer();
        },
      },
      layout: () => {},
      setHit: () => {},
    });
  } finally {
    global.document = prevDoc;
  }

  const withDom = fn => {
    const old = global.document;
    global.document = dom.document;
    try {
      const out = fn();
      if (out && typeof out.then === 'function') return out.finally(() => { global.document = old; });
      global.document = old;
      return out;
    } catch (e) {
      global.document = old;
      throw e;
    }
  };

  const run = async (ms, step = 3000) => {
    for (let left = ms; left > 0; left -= step) {
      clock += Math.min(step, left);
      await withDom(() => flow.tick({ quiet: false }));
      withDom(pushToRenderer);
    }
  };

  return {
    dom,
    store,
    flow,
    getState: () => rendererState,
    setApps: next => { apps = next; },
    setReg: next => { reg = next; },
    run,
    join: async () => { apps = ['welinkmeeting']; reg = true; await run(9000); },
    leave: async () => { apps = []; reg = false; await run(18000); },
    clickButton: act => withDom(() => {
      if (act === 'close') { dom.ids['mcard-close'].click(); return; }
      if (act === 'pill') { dom.ids['meet-pill'].click(); return; }
      const all = [...dom.ids['mcard-buttons'].querySelectorAll('button'), ...dom.ids['mcard-foot'].querySelectorAll('button')];
      const hit = all.find(b => b.dataset.act === act);
      assert.ok(hit, `未找到按钮 ${act}`);
      hit.click();
    }),
  };
}

test('#3183/#3176 点「这次不用」后，桌宠上方的云会议提示卡立刻消失（主进程省略 meet 字段时不残留旧卡）', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-meet-3183-decline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const h = createHarness(dir);
  await h.join();
  assert.equal(h.dom.ids.mcard.hidden, false, '入会后弹出录制提示卡');

  h.clickButton('decline');
  assert.equal(h.flow.state(), null);
  assert.equal(h.getState().meet, null, 'mergeMainState 必须清空省略的 meet 状态');
  assert.equal(h.dom.ids.mcard.hidden, true, '点「这次不用」后卡片立刻消失');
});

test('#3183/#3176 点「以后不再问」后卡片立刻消失，且落盘重启后再次入会仍不再询问', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-meet-3183-never-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const h1 = createHarness(dir);
  await h1.join();
  assert.equal(h1.dom.ids.mcard.hidden, false);

  h1.clickButton('never');
  assert.equal(h1.store.get().meetAsk, false, 'meetAsk=false 已写入设置');
  assert.equal(h1.flow.state(), null, '不再残留 8 秒说明卡');
  assert.equal(h1.getState().meet, null);
  assert.equal(h1.dom.ids.mcard.hidden, true, '点「以后不再问」后卡片立刻消失');

  // 模拟重启 Hub：从同一 dataDir 重新加载 hub-pet.json 并创建新的会议流
  const h2 = createHarness(dir);
  assert.equal(h2.store.get().meetAsk, false, '重启后 meetAsk 仍为 false');
  await h2.join();
  assert.equal(h2.flow.state(), null);
  assert.equal(h2.dom.ids.mcard.hidden, true, '重启后再次入会不再弹窗');
});

test('#3183/#3176 点右上角 × 后卡片立刻消失（含胶囊存在与无胶囊两种状态）', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-meet-3183-close-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const h = createHarness(dir);
  await h.join();
  assert.equal(h.dom.ids.mcard.hidden, false);

  // 1) 在会中点 ×：卡片立刻消失，脚边留「录这场会」胶囊
  h.clickButton('close');
  assert.equal(h.dom.ids.mcard.hidden, true, '点 × 后卡片立刻消失，不等延迟定时器');
  assert.equal(h.dom.ids['meet-pill'].hidden, false);

  // 2) 点胶囊重新打开询问后，若开始失败出现无胶囊错误卡，再点 × 同样立刻消失
  h.clickButton('pill');
  assert.equal(h.dom.ids.mcard.hidden, false);
  h.clickButton('start');
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise(r => setImmediate(r));
  assert.equal(h.flow.state()?.card?.kind, 'error');
  assert.equal(h.flow.state()?.pill, null);
  h.clickButton('close');
  assert.equal(h.flow.state(), null);
  assert.equal(h.getState().meet, null);
  assert.equal(h.dom.ids.mcard.hidden, true, '无胶囊状态下点 × 卡片同样立刻消失');
});

test('#3183/#3176 会议结束自动收起提示卡与「录这场会」胶囊', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-meet-3183-leave-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const h = createHarness(dir);
  await h.join();
  assert.equal(h.dom.ids.mcard.hidden, false);

  // 会议结束：未点击任何按钮时自动收起提示卡
  await h.leave();
  assert.equal(h.flow.state(), null);
  assert.equal(h.getState().meet, null);
  assert.equal(h.dom.ids.mcard.hidden, true, '会议结束后提示卡自动收起');
  assert.equal(h.dom.ids['meet-pill'].hidden, true, '会议结束后不残留胶囊');
});
