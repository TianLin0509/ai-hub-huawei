'use strict';
// E7（2026-12-11）：讨论群已取消，群聊成员一律可写；只读、放开可写、改回只读等用例已随功能删除（set-writable 只回答现状），留下 serve 复用与边界。
// 复核 d6be230b3（负责人 #1047，m19 报告 reviews/20261209-审只读出路-agy.md）：讨论群只读成员「让这位成员可写」的出路。
// 这一组一律用真实对象：SessionManager、MeetingRoomManager、registerSessionIpc 的 restartSession / relaunchInPlace、
// registerMeetingCreateIpc 的 meeting-member:set-writable、session-store 会话文件、handlePersistSessions 存盘、
// codeagent-serve-host 的 ServeHost 与 CodeAgentServeSession.kill、成员守卫 createMemberGuard。
// 只替换「真的拉起 CodeAgent 进程」这一步（SessionManager.replaceServeWithPty / resumeSession），其余不 mock。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ro-writable-'));
process.env.CLAUDE_HUB_DATA_DIR = dataDir;
test.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows 句柄晚释放 */ } });

const ROOT = path.resolve(__dirname, '..');
const { SessionManager } = require('../core/session-manager.js');
const { MeetingRoomManager } = require('../core/meeting-room.js');
const sessionStore = require('../core/session-store.js');
const meetingHandlers = require('../main/ipc/meeting-create-handlers.js');
const sessionHandlers = require('../main/ipc/session-handlers.js');
const persistence = require('../main/ipc/persistence-handlers.js');
const { createMemberGuard } = require('../main/team/member-guard.js');
const serveHost = require('../core/codeagent-serve-host.js');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session.js');
const sw = require('../core/session-permission-switch.js');
const notice = require('../renderer/groupchat-readonly-notice.js');

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const CWD = 'D:\\Work\\x';

// 讨论群里的一位 CodeAgent 卡片成员（建群时设了只读，serveLaunchOpts 里也带着只读）。
function discussionMember(sm, mm, { sid, title = 'm1', bound = false, running = false } = {}) {
  const meeting = mm.createMeeting({ groupChat: true, mode: 'general', title: '讨论群', workspace: CWD });
  const launch = { cwd: CWD, title, meetingId: meeting.id, groupChatMember: true, codeagentRunMode: 'serve', codeagentMemberCard: true, memberReadOnly: true };
  sm.sessions.set(sid, {
    info: { id: sid, kind: 'codeagent', cwd: CWD, title, meetingId: meeting.id, groupChatMember: true, codeagentRunMode: 'serve', codeagentMemberCard: true,
      memberReadOnly: true, runtimeBackend: 'acp', acpProfileId: 'codeagent-serve', status: 'idle',
      ...(bound ? { acpSid: '11111111-1111-1111-1111-111111111111', ccSessionId: '11111111-1111-1111-1111-111111111111' } : {}),
      ...(running ? { nativeRuntime: { connection: 'connected', state: 'running', epoch: 1, revision: 1 } } : {}) },
    serveLaunchOpts: { ...launch },
    cardDriver: true,
    ...(running ? { pty: { turnInFlight: () => true, turnStuck: () => false } } : {}),
  });
  mm.addSubSession(meeting.id, sid);
  mm.setSlotSpecs(meeting.id, [{ memberId: 'm1', kind: 'codeagent', title }]);
  return meeting;
}
function wire(sm, mm, extra = {}) {
  const ipc = { handle(name, fn) { this[name] = fn; }, on() {} };
  const sent = [];
  const sendToRenderer = (...args) => sent.push(args);
  const ops = sessionHandlers.registerSessionIpc(ipc, { sessionManager: sm, meetingManager: mm, sendToRenderer, ...extra });
  meetingHandlers.registerMeetingCreateIpc(ipc, { meetingManager: mm, sessionManager: sm, sendToRenderer,
    restartSession: (id, overrides, options) => ops.restartSession(id, overrides, options) });
  return { ipc, sent };
}

test('P0-2 成员专用 serve：会话 kill 后同一刻再取不会借到旧进程；叠加设置变了（只读→可写）也不复用旧进程', async () => {
  const sid = 'ro-p02';
  const opts = { command: 'codeagent', configDir: path.join(dataDir, 'cfg'), configDirEnv: 'X', cwd: dataDir, env: {}, settingsFile: path.join(dataDir, 's.json'), keepHubIdentity: true };
  const host1 = serveHost.acquireMemberHost(sid, { ...opts, settingsKey: 'read-only' });
  // 真实 CodeAgentServeSession.kill：同步发 exit、finally 里 host.release()。
  const sess = Object.create(CodeAgentServeSession.prototype);
  Object.assign(sess, { closed: false, liteParity: { abortOnClose: false }, closeReason: 'suspend', active: null,
    client: { closed: false, close() { this.closed = true; } }, host: host1, stopLiteWatch() {}, closeTerminal() {},
    promptQueue: { hold() {}, scheduled: null }, persist() {}, backstage: { close() {} }, _historyStore: null, emit() {} });
  sess.kill();
  assert.equal(host1.stopped, true, '最后一个使用者放手当场停（不留到下一宏任务）');
  const host2 = await Promise.resolve().then(() => serveHost.acquireMemberHost(sid, { ...opts, settingsKey: 'write' }));
  assert.notEqual(host2, host1, '紧接着的重启拿到新进程');
  assert.equal(host2.settingsKey, 'write');
  // 还活着的旧进程、叠加设置不同：也不复用。
  const host3 = serveHost.acquireMemberHost(sid, { ...opts, settingsKey: 'read-only' });
  assert.notEqual(host3, host2);
  assert.equal(host2.stopped, true);
  await host3.stop('test');
});

// 载入真实的 renderer/workspace-controller.js（只替换 electron 的 ipcRenderer 与 DOM）。
function loadController(config = {}) {
  const store = new Map();
  const ipcRenderer = { invoke: async ch => ch === 'get-hub-config' ? config : ch === 'codeagent-pool:list' ? { ok: true, usable: 0, accounts: [], personal: {} }
    : ch === 'company-api:get' ? { ok: true, providers: {}, proxy: { state: 'running' } } : {}, on() {}, removeListener() {}, send() {} };
  const el = () => new Proxy({}, { get: (_t, p) => (p === 'addEventListener' ? () => {} : undefined) });
  const saved = { window: global.window, document: global.document, localStorage: global.localStorage, CSS: global.CSS };
  global.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  global.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: el, body: el(), defaultView: null };
  global.window = global;
  global.CSS = { escape: s => s };
  const originalLoad = Module._load;
  Module._load = function (req, ...rest) { return req === 'electron' ? { ipcRenderer } : originalLoad.call(this, req, ...rest); };
  const file = path.join(ROOT, 'renderer/workspace-controller.js');
  try { delete require.cache[file]; require(file); return { wc: global.window.WorkspaceController, restore: () => Object.assign(global, saved) }; }
  finally { Module._load = originalLoad; }
}

test('P2 边界：开发群不能单独设只读；终端方式成员不改标记不重启；可写成员碰红线照实说红线；meetings 目录受保护；只读标记不能借恢复覆盖', async () => {
  const mm = new MeetingRoomManager(), sm = new SessionManager();
  const dev = mm.createMeeting({ groupChat: true, mode: 'dev', title: '开发群', workspace: CWD });
  mm.addSubSession(dev.id, 'd1'); mm.setSlotSpecs(dev.id, [{ kind: 'codeagent' }]);
  const plain = mm.createMeeting({ groupChat: true, mode: 'general', title: '讨论群', workspace: CWD });
  mm.addSubSession(plain.id, 'pty1'); mm.setSlotSpecs(plain.id, [{ kind: 'codeagent' }]);
  sm.sessions.set('pty1', { info: { id: 'pty1', kind: 'codeagent', cwd: CWD, meetingId: plain.id, codeagentRunMode: 'pty' } });
  const { ipc } = wire(sm, mm);
  const devOff = await ipc['meeting-member:set-writable'](null, { meetingId: dev.id, sessionId: 'd1', writable: false });
  assert.equal(devOff.ok, false);
  const ptyOff = await ipc['meeting-member:set-writable'](null, { meetingId: plain.id, sessionId: 'pty1', writable: false });
  assert.equal(ptyOff.ok, false);
  assert.notEqual(sm.getSession('pty1').memberReadOnly, true, '终端成员没被强行标只读');
  const guard = createMemberGuard({ getTeamService: () => ({ teamOfMember: () => null }), getSession: () => ({ id: 'd1', cwd: CWD, meetingId: dev.id }),
    getMeeting: id => mm.getMeeting(id), hubDataDir: dataDir, isolated: true, logger: { warn() {} }, workRoots: [] });
  const push = await guard.checkCard({ sessionId: 'd1', meetingId: dev.id, cwd: CWD, toolName: 'Bash', toolInput: { command: 'git push origin main' } });
  assert.equal(push.decision, 'deny');
  assert.doesNotMatch(push.reason, /你是只读成员/);
  assert.ok(require('../core/member-guard-rules').DATA_STATE_DIRS.includes('meetings'));
  const resumeSrc = fs.readFileSync(path.join(ROOT, 'main/ipc/resume-session-handlers.js'), 'utf8');
  assert.match(resumeSrc.split('\n').slice(0, 6).join('\n'), /'memberReadOnly'\]\);/);
});

// ---------------------------------------------------------------- 复审 a1466b25c（负责人 #1059）
// 只够驱动真实 createMemberDetailModal 的小型 DOM（弹窗本身、它调的 WorkspaceController、主进程 IPC 都是真的）。
function makeMiniDom() {
  class El {
    constructor(tag = 'div') {
      this.tag = tag; this.id = ''; this.className = ''; this.hidden = false;
      this.disabled = false; this.textContent = ''; this.dataset = {};
      this.attributes = {}; this.children = []; this.listeners = {};
      this.type = ''; this.checked = false; this.value = ''; this.parentElement = null;
      this.isConnected = true;
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
    click() { for (const fn of this.listeners.click || []) fn({ target: this }); }
    appendChild(c) { c.parentElement = this; this.children.push(c); return c; }
    set innerHTML(html) {
      this._html = String(html);
      this.children = [];
      // 对 mdm-dialog 建出必须交互节点，对 mdm-body 建出 checkbox/select 控件
      if (this._html.includes('mdm-dialog')) {
        const make = (cls, id = '') => { const e = new El('div'); e.className = cls; e.id = id; this.appendChild(e); return e; };
        this._bySel = {
          '#mdm-title': make('mdm-title', 'mdm-title'),
          '#mdm-subtitle': make('mdm-subtitle', 'mdm-subtitle'),
          '.mdm-tabs': make('mdm-tabs'),
          '.mdm-body': make('mdm-body'),
          '.mdm-status': make('mdm-status'),
          '.mdm-close': make('mdm-close'),
          '.mdm-cancel': make('mdm-cancel'),
          '.mdm-save': make('mdm-save'),
        };
      }
      if (this.className === 'mdm-body') {
        // 解析 data-key 控件
        const re = /<(input|select)[^>]*data-key="([^"]+)"[^>]*>/g;
        let m;
        while ((m = re.exec(this._html))) {
          const tag = m[1], key = m[2], raw = m[0];
          const ctrl = new El(tag);
          ctrl.dataset.key = key;
          ctrl.disabled = /\bdisabled\b/.test(raw);
          if (tag === 'input' && /type="checkbox"/.test(raw)) {
            ctrl.type = 'checkbox';
            ctrl.checked = /\bchecked\b/.test(raw);
          } else if (tag === 'select') {
            ctrl.type = 'select-one';
            const tail = this._html.slice(m.index + raw.length);
            const end = tail.indexOf('</select>');
            const opts = end >= 0 ? tail.slice(0, end) : '';
            const sel = /<option value="([^"]*)"[^>]*selected/.exec(opts);
            ctrl.value = sel ? sel[1] : '';
          }
          this.appendChild(ctrl);
        }
      }
    }
    get innerHTML() { return this._html || ''; }
    querySelector(sel) {
      if (this._bySel && this._bySel[sel]) return this._bySel[sel];
      if (this.className === 'mdm-body') {
        const m = /\[data-key="([^"]+)"\]/.exec(sel);
        if (m) return this.children.find(c => c.dataset.key === m[1]) || null;
      }
      return null;
    }
    querySelectorAll(sel) {
      if (sel === '.mdm-body [data-key]:not(:disabled)') {
        const body = this.querySelector('.mdm-body');
        return body ? body.children.filter(c => c.dataset.key && !c.disabled) : [];
      }
      if (sel === '.mdm-body select, .mdm-body input') {
        const body = this.querySelector('.mdm-body');
        return body ? body.children.slice() : [];
      }
      return [];
    }
    contains(node) { return this === node || this.children.includes(node); }
    focus() {}
  }
  const body = new El('body');
  const win = { addEventListener() {}, removeEventListener() {} };
  const doc = {
    body, defaultView: win,
    createElement: tag => new El(tag),
  };
  return { doc, win };
}

