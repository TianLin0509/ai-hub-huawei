'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { attachResourceProcessTooltip } = require('../renderer/resource-process-tooltip');

function createHarness({ meRect = { left: 8, top: 804, right: 54, bottom: 848, width: 46, height: 44 }, stripLeft = 14, cpuTop = 863 } = {}) {
  const listeners = new Map();
  const add = (map, type, fn) => { (map.get(type) || map.set(type, []).get(type)).push(fn); };
  const fire = (map, type, event = {}) => { for (const fn of map.get(type) || []) fn(event); };

  const makeNode = (id = '', rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }) => {
    const map = new Map();
    const attrs = new Map();
    const node = {
      id,
      className: '',
      hidden: false,
      isConnected: true,
      dataset: {},
      style: {},
      children: [],
      offsetWidth: 310,
      offsetHeight: 210,
      addEventListener: (t, fn) => add(map, t, fn),
      emit: (t, ev) => fire(map, t, ev),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: k => attrs.delete(k),
      getAttribute: k => attrs.get(k) ?? null,
      appendChild(c) { this.children.push(c); return c; },
      contains(other) { return other === this || this.children.some(c => c.contains?.(other)); },
      closest(sel) { return sel === '[data-resource-kind]' && this.dataset.resourceKind ? this : null; },
      getBoundingClientRect: () => ({ ...rect }),
      getClientRects: () => (node.isConnected && rect.width > 0 ? [rect] : []),
    };
    return node;
  };

  const strip = makeNode('sidebar-strip', { left: stripLeft, top: cpuTop, right: 320, bottom: cpuTop + 24, width: 306, height: 24 });
  const cpu = makeNode('cpu-metric', { left: stripLeft, top: cpuTop, right: stripLeft + 62, bottom: cpuTop + 24, width: 62, height: 24 });
  cpu.dataset.resourceKind = 'cpu';
  strip.appendChild(cpu);
  const railMe = makeNode('rail-me', meRect);
  const outside = makeNode('rail-cat-ability', { left: 8, top: 300, right: 54, bottom: 344, width: 46, height: 44 });
  const body = makeNode('body');
  body.classList = { contains: () => false };

  let panel = null;
  const doc = {
    hidden: false,
    body,
    documentElement: { clientWidth: 1440, clientHeight: 900 },
    defaultView: { addEventListener: () => {} },
    createElement: () => { panel = makeNode('resource-process-tooltip'); return panel; },
    getElementById: id => ({ 'sidebar-strip': strip, 'rail-me': railMe }[id] || null),
    addEventListener: (t, fn) => add(listeners, t, fn),
    emit: (t, ev) => fire(listeners, t, ev),
  };

  attachResourceProcessTooltip({
    document: doc,
    escapeHtml: s => String(s),
    request: async () => ({
      status: 'ok',
      windowMs: 800,
      cpuBasis: 'time-taskmgr',
      sampledAt: Date.now(),
      cpu: [{ name: 'node.exe', pid: 1001, cpuPct: 12.3 }],
    }),
  });

  return { doc, strip, cpu, railMe, outside, panel };
}

const wait = ms => new Promise(r => setTimeout(r, ms));

test('resource-process-tooltip avoids occluding #rail-me in 6-category rail and hides on outside pointerdown, nav switch, or detached anchor', async () => {
  const h = createHarness();
  h.strip.emit('pointerover', { target: h.cpu });
  await wait(330);
  assert.equal(h.panel.hidden, false, 'tooltip should open after hover delay');

  const panelLeft = parseInt(h.panel.style.left, 10);
  assert.ok(panelLeft >= h.railMe.getBoundingClientRect().right, `tooltip left (${panelLeft}) must clear #rail-me right (${h.railMe.getBoundingClientRect().right})`);

  // Clicking outside (e.g. a rail category button) must immediately close the tooltip.
  h.doc.emit('pointerdown', { target: h.outside });
  assert.equal(h.panel.hidden, true, 'tooltip must close on outside pointerdown');

  // Re-open and verify page navigation closes it.
  h.strip.emit('pointerover', { target: h.cpu });
  await wait(330);
  assert.equal(h.panel.hidden, false);
  h.doc.emit('hub:nav-current', { detail: 'btn-weclaw' });
  assert.equal(h.panel.hidden, true, 'tooltip must close on hub:nav-current');

  // Re-open and detach anchor before timer fires (simulating renderSidebarStrip innerHTML rebuild): must not open stuck tooltip.
  h.strip.emit('pointerover', { target: h.cpu });
  h.cpu.isConnected = false;
  await wait(330);
  assert.equal(h.panel.hidden, true, 'tooltip must not stay open when anchor is detached');
});
