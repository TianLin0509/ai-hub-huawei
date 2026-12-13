'use strict';
// #1684：成员会话被用户改名后，团队记录里的成员名要跟着变（负责人提示、hub-team 状态、赛马、召回都读这份）。
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createTeamService } = require('../main/team/service');
const { createTitleService } = require('../main/session-title-service');

function harness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-rename-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rows = [{ id: 'pool-a', usable: true, models: ['model-a'], modelsAuthoritative: true }];
  const sessions = new Map([['lead-0001', { id: 'lead-0001', kind: 'codeagent', cwd: dir, title: '示例负责人' }]]), created = [], changed = [];
  const service = createTeamService({ company: true, getHubDataDir: () => dir, getConfig: () => ({}), listAccounts: () => ({ recommendedId: 'pool-a', rows }),
    sessionManager: { getSession: id => sessions.get(id), isAgentTurnActive: () => false }, commandPath: () => path.join(dir, 'hub-team.cmd'),
    sendToRenderer: (channel, payload) => { if (channel === 'team:changed') changed.push(payload); },
    createSession: async request => { created.push(request); const s = { id: `member-${created.length}xxx`, kind: request.kind, title: request.opts.title }; sessions.set(s.id, s); return s; },
    submitPrompt: async () => ({ ok: true }) });
  t.after(() => { service.freeze(); service.stop(); });
  return { service, sessions, changed };
}

test('renaming a member session updates team:list, hub-team status and tells the lead without waking it', async t => {
  const h = harness(t);
  const plan = await h.service.invoke('lead-0001', 'propose', { goal: '示例目标', members: [{ role: '实现', title: '接口开发', task: '在临时目录实现', account: 'pool-a', model: 'model-a' }] });
  await h.service.decide({ leadSid: 'lead-0001', planId: plan.planId, approve: true });
  assert.equal(h.service.listTeams()[0].members[0].title, '接口开发');
  h.changed.length = 0;

  const r = h.service.onSessionRenamed('member-1xxx', '  接口开发 · 示例  ');
  assert.equal(r.changed, true);
  assert.equal(h.service.listTeams()[0].members[0].title, '接口开发 · 示例', 'team:list must show the new name');
  const status = await h.service.invoke('lead-0001', 'status', {});
  assert.equal(status.members.find(m => m.memberId === 'm1').title, '接口开发 · 示例', 'hub-team status must show the new name');
  assert.ok(h.changed.some(x => x.leadSid === 'lead-0001'), 'renderer must get team:changed');
  const note = h.service.teamOfLead('lead-0001').messages.find(m => m.from === 'hub' && m.to === 'lead' && /改名/.test(m.text));
  assert.ok(note && note.passive && !note.wake, 'lead gets a passive (non-waking) note');
  assert.match(note.text, /「接口开发」→「接口开发 · 示例」/);

  assert.equal(h.service.onSessionRenamed('member-1xxx', '接口开发 · 示例').changed, false, 'same name is a no-op');
  assert.equal(h.service.onSessionRenamed('not-in-team', '别的名字').changed, false, 'non-member is a no-op');
});

test('title service reports a committed user rename to its subscriber', async () => {
  const calls = [];
  const live = { id: 'shell-0001', kind: 'powershell', title: '旧名' };
  const svc = createTitleService({
    sessionManager: { getSession: id => (id === live.id ? live : null), renameSession: (id, title) => { live.title = title; return { ...live }; } },
    meetingManager: {}, sendToRenderer: () => {}, getLastPersistedSessions: () => [],
    onSessionRenamed: (id, title) => calls.push([id, title]),
  });
  await svc.rename({ type: 'session', id: 'shell-0001', title: '新名' });
  assert.deepEqual(calls, [['shell-0001', '新名']]);
});

test('main process wires title renames into the team service', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /onSessionRenamed:\s*\(id, title\)\s*=>\s*global\.__teamService\?\.onSessionRenamed\?\.\(id, title\)/);
});

// 侧栏成员行双击改名：浮在名字上的输入框，回车保存、Esc 取消（项目没有 jsdom，用最小假元素）。
function fakeDoc() {
  const body = { children: [], appendChild(el) { this.children.push(el); el.parent = this; } };
  const make = () => {
    const handlers = {};
    return { style: {}, value: '', readOnly: false, attrs: {}, classList: { add() {}, remove() {} },
      setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
      fire(type, extra = {}) { const event = { type, preventDefault() {}, stopPropagation() {}, ...extra }; for (const fn of handlers[type] || []) fn(event); },
      focus() { this.focused = true; }, select() {}, remove() { this.removed = true; if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); } };
  };
  return { body, createElement: make, querySelector: sel => body.children.find(x => sel === '.sidebar-inline-rename' && /sidebar-inline-rename/.test(x.className)) || null };
}
const anchor = { getBoundingClientRect: () => ({ left: 10, top: 20, width: 150, height: 20 }) };
const tick = () => new Promise(r => setImmediate(r));

test('sidebar inline rename: opens instantly, Enter saves the new name, Esc cancels', async () => {
  const { openSidebarInlineRename } = require('../renderer/sidebar-inline-rename');
  const doc = fakeDoc(), saved = [];
  const a = openSidebarInlineRename({ document: doc, anchor, value: '接口开发', save: async v => { saved.push(v); } });
  assert.equal(doc.body.children.length, 1, 'input appears right away');
  assert.ok(a.input.focused);
  assert.equal(a.input.value, '接口开发');
  a.input.value = '  新名字 ';
  a.input.fire('keydown', { key: 'Enter' }); await tick();
  assert.deepEqual(saved, ['新名字']);
  assert.equal(doc.body.children.length, 0, 'input closes after saving');

  const b = openSidebarInlineRename({ document: doc, anchor, value: '接口开发', save: async v => { saved.push(v); } });
  b.input.value = '不要的名字';
  b.input.fire('keydown', { key: 'Escape' }); b.input.fire('blur'); await tick();
  assert.deepEqual(saved, ['新名字'], 'Esc must not save');
  assert.equal(doc.body.children.length, 0);
});

test('sidebar inline rename: a failed save keeps the input open with a plain reason', async () => {
  const { openSidebarInlineRename } = require('../renderer/sidebar-inline-rename');
  const doc = fakeDoc(), errors = [];
  const a = openSidebarInlineRename({ document: doc, anchor, value: '旧名', save: async () => { throw new Error('磁盘忙'); }, onError: m => errors.push(m) });
  a.input.value = '新名'; a.input.fire('keydown', { key: 'Enter' }); await tick(); await tick();
  assert.equal(doc.body.children.length, 1, 'stays open so the user can retry');
  assert.equal(a.input.readOnly, false);
  assert.match(errors[0], /磁盘忙/);
});

test('member rows get a member-specific rename label and double-click rename wiring', () => {
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  assert.match(read('renderer/context-menus.js'), /`重命名成员（\$\{teamMember\.memberId\}）`/);
  const list = read('renderer/session-list-renderer.js');
  assert.match(list, /addEventListener\('dblclick'/);
  assert.match(list, /openSidebarInlineRename/);
  assert.match(read('renderer/renderer.js'), /renameSession: \(id, title\) => window\.__renameHubSession\(id, title\)/);
});

test('sidebar inline rename: focus stolen right after opening (the first click opens the session) is taken back', async () => {
  const { openSidebarInlineRename } = require('../renderer/sidebar-inline-rename');
  const doc = fakeDoc(), saved = [];
  const a = openSidebarInlineRename({ document: doc, anchor, value: '接口开发', save: async v => { saved.push(v); } });
  a.input.focused = false;
  // 拿回焦点用的是 setTimeout(0)；只等一次 setImmediate 时两者先后不固定（慢机器上常常是 setImmediate 先跑），所以等一个真定时器。
  a.input.fire('blur'); await new Promise(r => setTimeout(r, 20));
  assert.equal(doc.body.children.length, 1, 'still open after an early focus steal');
  assert.ok(a.input.focused, 'focus is taken back');
  assert.deepEqual(saved, []);
});

test('double-click still finds the member name when the row was rebuilt between the two clicks', () => {
  const list = fs.readFileSync(path.join(__dirname, '..', 'renderer/session-list-renderer.js'), 'utf8');
  assert.match(list, /doc\.elementFromPoint\?\.\(event\.clientX, event\.clientY\)/);
});
