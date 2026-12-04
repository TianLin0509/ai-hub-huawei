'use strict';
// 会议录制中退出 Hub（Issue #148，2026-12-05）：以前录制中、保存中点退出，页面一律拦下关闭，主进程随即取消退出，
// 用户没有「停止录制再退出」这条路，只能去任务管理器结束进程，正在录的那段可能丢。
// 现在：退出被会议拦下时先问一句「停止并保存后退出 / 取消」；确认后停录、等保存完再退出；
// 保存超过 SAVE_LIMIT_MS 还没完，说清楚并给「仍然退出（未保存部分会丢）」。全程显示在做哪一步，每条路都有终态。
// 60 秒的依据：正常结束会议 2–5 秒；会议采集里每一步（暂停录像、写盘、关录像、关声音、通知会议服务）各自最多等 10 秒，
// 全部卡满约 50 秒，再给 10 秒余量。超过这个时间多半是磁盘或会议服务卡住了，再干等没有意义。
const SAVE_LIMIT_MS = 60000;

// 发出退出后最多等 QUIT_WAIT_MS：主进程收尾里关窗口最多 5 秒、会话收尾最多 15 秒，到点还没退出就算没退成。
const QUIT_WAIT_MS = 20000;
function createMeetingQuitGuard({ document, confirm, isActive, stopAndSave, quit, cancelled = () => {}, saveLimitMs = SAVE_LIMIT_MS, quitWaitMs = QUIT_WAIT_MS, now = () => Date.now(), tickMs = 1000 }) {
  let running = null, force = false, quitFailed = null;
  const make = (tag, cls, text) => { const el = document.createElement(tag); if (cls) el.className = cls; if (text != null) el.textContent = text; return el; };
  function panel() {
    const dialog = make('dialog', 'hub-dialog meeting-quit-dialog'); dialog.setAttribute('aria-modal', 'true');
    const title = make('h2', '', ''), body = make('p', 'hub-dialog-body', ''), footer = make('footer', 'hub-dialog-actions');
    dialog.append(title, body, footer); document.body.appendChild(dialog);
    try { dialog.showModal(); } catch (_) { dialog.setAttribute('open', ''); }
    dialog.addEventListener('cancel', e => e.preventDefault()); // Esc 不把流程打断在半截
    let pick = null;
    dialog.addEventListener('click', e => { const act = e.target.closest?.('[data-quit-act]')?.dataset.quitAct; if (act && pick) { const p = pick; pick = null; p(act); } });
    return {
      dialog,
      set(t, b) { if (title.textContent !== t) title.textContent = t; if (body.textContent !== b) body.textContent = b; },
      buttons(list) {
        footer.replaceChildren(...list.map(({ label, primary, danger, act }) => {
          const b = make('button', 'hub-button' + (primary ? ' hub-button-primary' : '') + (danger ? ' hub-button-danger' : ''), label);
          b.type = 'button'; b.dataset.quitAct = act; return b;
        }));
      },
      choice: () => new Promise(resolve => { pick = resolve; }),
      close() { try { dialog.close(); } catch (_) {} dialog.remove(); },
    };
  }
  const FORCE = { label: '仍然退出（未保存部分会丢）', danger: true, act: 'force' };
  // 终态：'cancelled'（不退出）、'quit'（存完退出）、'forced'（用户选了仍然退出）。
  async function run(info = {}) {
    // 不退出了（确认框点取消、存出错后选先不退出）：告诉主进程撤销这次放行，不留 10 分钟的口子。
    const cancel = () => { try { void Promise.resolve(cancelled()).catch(() => {}); } catch (_) {} return 'cancelled'; };
    if (!await confirm(info)) return cancel();
    const ui = panel();
    let step = '正在停止录制';
    const save = () => Promise.resolve().then(() => stopAndSave(text => { step = text; })).then(() => ({ saved: true }), error => ({ error }));
    const leave = async forced => {
      for (;;) {
        force = forced; ui.buttons([]);
        ui.set(forced ? '正在退出…' : '已保存，正在退出…', forced ? '未保存的部分不再等待。' : '会议内容已经存好。');
        // 发出退出后等结果：主进程收尾失败会发 hub:quit-failed（failed()），请求被拒（{ ok:false }）或等到 quitWaitMs 还没退出也算失败。
        // 失败一定落到「退出没能完成」+「再试一次退出 / 关闭」，并恢复对还在录的会议的保护（force 复位）。
        let timer;
        let retryable = true;
        const failure = await new Promise(resolve => {
          quitFailed = reason => resolve(reason || '有别的页面还有未保存的内容，或后台会话没能及时收尾');
          timer = setTimeout(() => quitFailed(`等了 ${Math.round(quitWaitMs / 1000)} 秒 Hub 还没退出，可能有别的页面还有未保存的内容`), quitWaitMs);
          // 主进程拒绝（放行已失效、不是主窗口）：再点同一个请求也必被拒，只给「关闭」，让人从托盘再点退出。
          Promise.resolve().then(quit).then(r => { if (r && r.ok === false) { retryable = !r.final; quitFailed(r.error || '退出请求被拒绝'); } }, error => quitFailed(String(error?.message || error)));
        });
        clearTimeout(timer); quitFailed = null; force = false;
        ui.set('退出没能完成', forced ? `${failure}。会议还没存完的部分仍在，Hub 继续运行；处理好后可以再试一次退出。` : `${failure}。会议内容已经存好，Hub 继续运行；处理好后可以再试一次退出。`);
        if (!retryable) { ui.buttons([{ label: '关闭', primary: true, act: 'cancel' }]); await ui.choice(); ui.close(); return 'quit-failed'; }
        ui.buttons([{ label: '关闭', act: 'cancel' }, { label: '再试一次退出', primary: true, act: 'retry' }]);
        if (await ui.choice() === 'retry') continue;
        ui.close(); return 'quit-failed';
      }
    };
    for (;;) {
      const started = now(); let slow = false, timer;
      const saving = save();
      const tick = () => {
        const s = Math.round((now() - started) / 1000);
        if (!slow && now() - started >= ((typeof saveLimitMs === 'function' ? saveLimitMs() : saveLimitMs) || SAVE_LIMIT_MS)) {
          slow = true;
          ui.set('保存比平时慢很多', `已经等了 ${s} 秒还没存完，可能是磁盘或会议服务卡住了。可以继续等，存完会自动退出；也可以现在退出，还没存下的那一段会丢。`);
          ui.buttons([{ label: '继续等', act: 'wait' }, FORCE]);
        } else if (!slow) ui.set('正在停止录制并保存…', `${step}（已用 ${s} 秒），存完会自动退出 Hub。`);
      };
      ui.buttons([]); tick(); timer = setInterval(tick, tickMs);
      let outcome;
      for (;;) {
        outcome = await Promise.race([saving, ui.choice()]);
        if (outcome === 'wait') { ui.set('继续等保存', '存完会自动退出；也可以随时选择现在退出。'); ui.buttons([FORCE]); continue; }
        break;
      }
      clearInterval(timer);
      if (outcome?.saved) return leave(false);
      if (outcome === 'force') return leave(true);
      // 保存出错：说原因，给「先不退出」「重试」「仍然退出」。
      ui.set('录制没能存完', `${outcome.error?.message || '保存出错'}。可以重试后再退出；也可以现在退出，还没存下的那一段会丢。`);
      ui.buttons([{ label: '先不退出', act: 'cancel' }, { label: '重试', primary: true, act: 'retry' }, FORCE]);
      const next = await ui.choice();
      if (next === 'force') return leave(true);
      if (next === 'cancel') { ui.close(); return cancel(); }
      step = '正在重试保存';
    }
  }
  return {
    // 主进程告诉我们「退出被拦下了」：会议确实在录或在存才接手；同一时间只走一遍。
    handle(info) { if (running) return running; if (!isActive()) return Promise.resolve('idle'); running = run(info).finally(() => { running = null; }); return running; },
    // 主进程退出收尾失败（hub:quit-failed）：只在已经发出退出、正在等结果时起作用。
    failed(reason) { quitFailed?.(reason); },
    forced: () => force,
  };
}
// 会议页接线：退出被拦下（hub:quit-blocked）→ 交给 guard；主进程收尾失败（hub:quit-failed）→ 弹窗落到「退出没能完成」；
// beforeunload 在会议录制/保存中拦下关闭，用户选了「仍然退出」后不再拦。返回解绑函数（页面 dispose 时调用）。
function wireMeetingQuit({ ipcRenderer, window, guard, holdsUnload, message = () => {} }) {
  const onBlocked = (_e, info) => { void guard.handle(info || {}).catch(e => message(e.message)); };
  const onFailed = (_e, info) => guard.failed(info?.reason ? `退出被取消：${info.reason}` : '');
  const onBeforeUnload = e => { if (!guard.forced() && holdsUnload()) { e.preventDefault(); e.returnValue = false; } };
  ipcRenderer?.on('hub:quit-blocked', onBlocked);
  ipcRenderer?.on('hub:quit-failed', onFailed);
  window.addEventListener('beforeunload', onBeforeUnload);
  return () => {
    ipcRenderer?.removeListener('hub:quit-blocked', onBlocked); ipcRenderer?.removeListener('hub:quit-failed', onFailed);
    window.removeEventListener('beforeunload', onBeforeUnload);
  };
}
module.exports = { createMeetingQuitGuard, wireMeetingQuit, SAVE_LIMIT_MS, QUIT_WAIT_MS };
