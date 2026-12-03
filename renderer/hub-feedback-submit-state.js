'use strict';
// 一键反馈「发完之后」的按钮状态（Issue #115）：内源 Issue、WeLink、旧直发三条路径共用。
// - 发送成功：对应按钮锁成「已提交 / 已发送 / 已存好」且不可点（按钮文字与效果一致，不会误重发）；
// - 改输入：按钮恢复可发，提示里的「再提一条」去掉（提示本身留着，里面可能有「去网页补提」这类还有用的按钮）；
// - 点「再提一条」或切换发送方式：按钮恢复、整条提示清掉，回到新表单。
const IDLE_LABEL = { 'issue-submit': '提交到内源 Issue', 'wl-send': '一键发到 WeLink', send: '发送' };

function createSubmitState({ button, clearBanner, removeAgain, onLock } = {}) {
  let done = '';
  return {
    get done() { return done; },
    lock(name = 'issue-submit', label = '已提交') {
      done = name;
      const b = button(name);
      if (b) { b.disabled = true; b.textContent = label; }
      if (onLock) onLock(name);
    },
    reset({ clear = false } = {}) {
      if (done) {
        const b = button(done);
        if (b) { b.disabled = false; b.textContent = IDLE_LABEL[done] || b.textContent; }
        done = '';
      }
      if (clear) clearBanner(); else removeAgain();
    },
    // 重新打开窗口：三条路径的按钮全部恢复成可点、原文字（WeLink 发完锁住的按钮也要解开，返工 r3）。
    resetAll() {
      done = '';
      for (const [name, label] of Object.entries(IDLE_LABEL)) {
        const b = button(name);
        if (b) { b.disabled = false; b.textContent = label; }
      }
    },
  };
}

module.exports = { createSubmitState, IDLE_LABEL };
