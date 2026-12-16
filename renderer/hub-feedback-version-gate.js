'use strict';
// 一键反馈前先查版本（2026-12-16：很多一键反馈源于版本太老，新版可能已经有人反馈并修好）。
// 打开反馈窗前问一次主进程（只读匿名版本索引，10 分钟内复用结果，不产生任何下载或浏览计数）：
//   已是最新 → 直接进反馈，不多一个字；
//   版本落后 → 先弹一句提示：主按钮「先升级」走手动检查更新（打开更新窗 + 检查，有新版就下载，和设置里「检查更新」同一路），
//              小号「仍要反馈」照常进反馈，正文末尾自动带上「在用哪版、最新哪版」给维护人分诊；
//   查不到（离线、内源挂了）→ 不拦，直接进反馈，正文末尾记「版本检查失败」。
// 超过 1.5 秒还没查完（网络慢，少见），先给一句「正在确认是否最新版…」；平时 10 分钟内有缓存、毫秒级返回，已是最新时不多一个字（审查 P1-4）。

const SLOW_MS = 1500;

function createVersionGate({ invoke, doc = globalThis.document, openUpdate, toast = () => {}, slowMs = SLOW_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let dlg = null;
  let running = null;
  let answer = null;

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const v = s => 'v' + String(s || '').replace(/^v/i, '');

  function ensure() {
    if (dlg) return dlg;
    dlg = doc.createElement('dialog');
    dlg.className = 'app-update-dialog hf-vgate';
    dlg.setAttribute('data-hf-vgate', '1');
    dlg.addEventListener('click', event => {
      const act = event.target && event.target.closest ? event.target.closest('[data-hf-vg]')?.dataset.hfVg : '';
      if (act) finish(act);
    });
    // Esc 或关闭钮：两样都不做（不升级、也不进反馈）。
    dlg.addEventListener('cancel', event => { event.preventDefault(); finish('cancel'); });
    // 被别处直接关掉（切页面时统一收起弹层等）也算取消，否则这次检查一直等不到答复，之后再点一键反馈都没反应（审查 P1）。
    dlg.addEventListener('close', () => finish('cancel'));
    doc.body.appendChild(dlg);
    return dlg;
  }

  function finish(choice) {
    if (dlg && dlg.open) dlg.close();
    const done = answer; answer = null;
    if (done) done(choice);
  }

  function ask(r) {
    const d = ensure();
    d.innerHTML = `<div class="au-head"><div class="au-title"><strong>先升级再反馈</strong></div>`
      + '<button type="button" class="au-close" data-hf-vg="cancel" title="关闭">✕</button></div>'
      + `<div class="au-body"><div class="hf-vg-line" data-hf-vg-line>你在用 ${esc(v(r.current))}，最新是 ${esc(v(r.latest))}。</div>`
      + '<div class="hf-vg-sub">新版可能已经修好了你要反馈的问题。</div></div>'
      + '<div class="au-foot"><button type="button" class="hf-vg-anyway" data-hf-vg="feedback">仍要反馈</button>'
      + '<button type="button" class="au-btn primary" data-hf-vg="upgrade">先升级</button></div>';
    return new Promise(resolve => {
      answer = resolve;
      if (!d.open) d.showModal();
      try { d.querySelector('[data-hf-vg="upgrade"]').focus(); } catch (_) {}
    });
  }

  // 返回 { proceed, versionGate }：proceed=false 表示不进反馈（去升级了或关掉了提示）；versionGate 交给发送载荷，由主进程写进正文。
  async function check() {
    const slow = setTimer(() => toast('正在确认是否最新版…'), slowMs);
    let r;
    try { r = await invoke('hub-feedback:version-check'); }
    catch (error) { r = { status: 'failed', reason: (error && error.message) || '版本检查失败' }; }
    finally { clearTimer(slow); }
    if (!r || r.status === 'latest' || r.status === 'off') return { proceed: true, versionGate: null };
    if (r.status === 'outdated') {
      const choice = await ask(r);
      if (choice === 'feedback') return { proceed: true, versionGate: { status: 'outdated', current: r.current, latest: r.latest } };
      if (choice === 'upgrade') { try { openUpdate && openUpdate(); } catch (_) {} }
      return { proceed: false, versionGate: null, choice };
    }
    return { proceed: true, versionGate: { status: 'failed', reason: String(r.reason || '') } };
  }

  function run() {
    if (!running) running = check().finally(() => { running = null; });
    return running;
  }

  return { run, isOpen: () => !!(dlg && dlg.open) };
}

module.exports = { createVersionGate, SLOW_MS };
