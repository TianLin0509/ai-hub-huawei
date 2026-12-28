'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { SessionManager } = require('../core/session-manager');
const { createResumeCandidatesService } = require('../main/resume-candidates-service');

const actions = [['字母','x'], ['Esc','\x1b'], ['Ctrl+C','\x03'], ['鼠标点按','\x1b[<0;10;12M'],
  ['粘贴','\x1b[200~test\x1b[201~']];
for (const [format, mouse] of [
  ['SGR', (code, up) => '\x1b[<' + code + ';10;12' + (up ? 'm' : 'M')],
  ['X10', (code, up) => '\x1b[M' + String.fromCharCode(32 + (up ? code | 3 : code), 42, 44)],
]) {
  const modified = codes => codes.flatMap(code => [0,4,8,16,28].map(mod => mouse(code | mod)));
  const reading = mouse(35) + mouse(64 | 16);
  actions.push(
    [format + ' 移动后点按', mouse(0), [...modified([35]), '\x1b[I' + reading + '\x1b[12;45R']],
    [format + ' 滚轮后点按', mouse(0), modified([64,65,66,67])],
    [format + ' 松开', mouse(28, true)],
    [format + ' 按住拖动', mouse(32 | 28 | 2)],
    [format + ' 混有点按', reading + mouse(8) + reading],
    [format + ' 混有按键', reading + 'x' + reading],
  );
}

for (const role of [null, 'member']) {
  for (const [label, key, viewing = []] of actions) {
    test((role ? '组队成员' : '单会话') + '：查看保留限流倒计时，' + label + ' 撤销', t => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-input-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const manager = Object.create(SessionManager.prototype);
      EventEmitter.call(manager);
      const info = { id: 's', kind: 'codeagent', status: 'idle', agentRuntime: 'pty' };
      const writes = [];
      manager.sessions = new Map([[info.id, { info, pty: { write: data => writes.push(data) } }]]);
      manager.getAllSessions = () => [info];
      const failedAt = Date.now() - 1000;
      const bridge = createResumeCandidatesService({
        dataDir: dir, ipcMain: { handle() {} }, sessionManager: manager,
        autoEnabled: () => true, teamRole: () => role,
      });
      bridge.noteTurnFailed(info.id, { at: failedAt, message: '429 Too Many Requests' });
      const { service } = bridge;
      const [card] = service.list();
      assert.ok(card?.autoAt > Date.now());
      const passive = ['\x1b[I', '\x1b[12;45R', '\x1b[O', ...viewing];
      for (const reply of passive) {
        manager.writeToSession(info.id, reply);
        service.tick();
        assert.equal(service.list()[0]?.autoAt, card.autoAt, '查看不得清除或重置倒计时');
      }
      manager.writeToSession(info.id, key);
      manager.writeToSession(info.id, '\x1b[I');
      service.tick();
      assert.equal(service.isRatePending(info.id), false);
      assert.ok(!service.list().some(c => c.autoAt));
      assert.deepEqual(writes, [...passive, key, '\x1b[I']);
    });
  }
}

const { hasPtyTakeoverInput } = require('../core/pty-user-input');
const vm = require('node:vm');
const { isTerminalProtocolReply } = require('../renderer/terminal-input-controller');
const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const handler = /terminal\.onData\(\(data\) => \{([\s\S]*?)\n  \}\);/.exec(src)[1];
for (const [label, key, viewing = []] of actions) {
  test('界面终端：翻看只透传，' + label + ' 才撤销', () => {
    const sent = [], cancelled = [];
    const input = vm.runInNewContext('(data) => {' + handler + '}', {
      sessionId:'s', terminalKeysAllowed:()=>true, sessions:new Map(), terminalCache:new Map(), isTerminalProtocolReply, hasPtyTakeoverInput,
      clearSessionWaitingState(){}, trackPtyPromptInput(){},
      cancelAutoResumeForTyping:sid=>cancelled.push(sid),
      ipcRenderer:{send:(_name,p)=>sent.push(p.data)},
    });
    const passive = ['\x1b[I', '\x1b[12;45R', '\x1b[O', ...viewing];
    for (const data of passive) input(data);
    assert.deepEqual(cancelled, []);
    input(key);
    assert.deepEqual(cancelled, ['s']);
    assert.deepEqual(sent, [...passive, key]);
  });
}
