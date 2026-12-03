'use strict';
// 一键反馈发完之后的按钮状态（Issue #115，返工 r2）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSubmitState, IDLE_LABEL } = require('../renderer/hub-feedback-submit-state');

function fixture() {
  const buttons = {
    'issue-submit': { disabled: false, textContent: IDLE_LABEL['issue-submit'] },
    'wl-send': { disabled: false, textContent: IDLE_LABEL['wl-send'] },
    send: { disabled: false, textContent: IDLE_LABEL.send },
  };
  const log = [];
  const st = createSubmitState({ button: n => buttons[n], clearBanner: () => log.push('clear'), removeAgain: () => log.push('removeAgain'), onLock: n => log.push('lock:' + n) });
  return { st, buttons, log };
}

test('三条路径发送成功后各自的按钮锁住、文字与效果一致，并收起旧预览', () => {
  for (const [name, label] of [['issue-submit', '已提交'], ['wl-send', '已发送'], ['send', '已存好']]) {
    const { st, buttons, log } = fixture();
    st.lock(name, label);
    assert.deepEqual(buttons[name], { disabled: true, textContent: label });
    assert.equal(st.done, name);
    assert.deepEqual(log, ['lock:' + name]);
  }
  const { st, buttons } = fixture();
  st.lock();
  assert.deepEqual(buttons['issue-submit'], { disabled: true, textContent: '已提交' }, '默认是内源 Issue');
});

test('改输入：按钮恢复可发，只去掉「再提一条」，提示里其他按钮保留', () => {
  const { st, buttons, log } = fixture();
  st.lock('wl-send', '已发送');
  st.reset();
  assert.deepEqual(buttons['wl-send'], { disabled: false, textContent: '一键发到 WeLink' });
  assert.equal(st.done, '');
  assert.deepEqual(log.slice(1), ['removeAgain']);
});

test('点「再提一条」或切换发送方式：无论按钮是否已经复位，都清掉整条提示（不会点了没反应）', () => {
  const { st, buttons, log } = fixture();
  st.lock('send', '已发送');
  st.reset();                 // 先改了输入，按钮已复位
  st.reset({ clear: true });  // 再点「再提一条」
  assert.deepEqual(buttons.send, { disabled: false, textContent: '发送' });
  assert.deepEqual(log.slice(1), ['removeAgain', 'clear']);
  const f = fixture();
  f.st.lock();
  f.st.reset({ clear: true }); // 切模式
  assert.deepEqual(f.buttons['issue-submit'], { disabled: false, textContent: '提交到内源 Issue' });
  assert.deepEqual(f.log.slice(1), ['clear']);
});

test('重新打开窗口：三条路径的按钮全部解锁复原（WeLink 发完再开不会一直灰着，返工 r3）', () => {
  const { st, buttons } = fixture();
  st.lock('wl-send', '已发送');
  st.resetAll();
  assert.equal(st.done, '');
  assert.deepEqual(buttons['wl-send'], { disabled: false, textContent: '一键发到 WeLink' });
  for (const [name, label] of Object.entries(IDLE_LABEL)) assert.deepEqual(buttons[name], { disabled: false, textContent: label });
  // 重开后再改输入：不需要解锁也不会出错
  st.reset();
  assert.equal(buttons['wl-send'].disabled, false);
});
