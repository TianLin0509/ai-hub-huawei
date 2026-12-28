'use strict';

// 并排窗口里，宽度要算上侧栏和会话工具。用真实的终端会话和离线回复工具检查鼠标落点。
module.exports = async function checkComposerWidth({ c, sid, until, wait, check }) {
  const draft = '帮我把这个文件夹里的会议纪要按日期整理';
  const run = (fn, ...args) => c.eval('(' + fn.toString() + ')(...' + JSON.stringify(args) + ')');
  const click = async (selector, button = 'left') => {
    const p = await run(sel => {
      const e = [...document.querySelectorAll(sel)].find(el => el.offsetWidth);
      if (!e) return null;
      const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      return e.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    }, selector);
    if (!p) throw Error('点不到 ' + selector);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await c.send('Input.dispatchMouseEvent', { type, button, clickCount: 1, ...p });
    }
  };
  const measure = () => run(expected => {
    const input = [...document.querySelectorAll('#terminal-panel .floating-input-box')].find(e => e.offsetWidth);
    const composer = input?.closest('.composer'), bar = composer?.closest('.floating-input-bar');
    const rail = composer?.querySelector('.composer-rail'), tools = rail?.querySelector('.composer-tuning-controls');
    if (!bar || !tools) return null;
    const box = bar.getBoundingClientRect(), rows = [], missing = [], controls = [];
    for (const button of rail.querySelectorAll('button, [role=button], select')) {
      if (button.offsetWidth <= 2 || !button.offsetHeight || getComputedStyle(button).visibility === 'hidden') continue;
      const name = button.id || button.className;
      controls.push(name);
      const r = button.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (!rows.some(center => Math.abs(center - y) <= 5)) rows.push(y);
      if (r.left < box.left - 1 || r.right > box.right + 1 || r.bottom > Math.min(box.bottom + 1, innerHeight) ||
          r.top < box.top - 1 || !button.contains(document.elementFromPoint(x, y))) missing.push(name);
    }
    return {
      width: rail.clientWidth, rows: rows.length, height: bar.offsetHeight, controls, missing,
      overflow: Math.max(rail.scrollWidth - rail.clientWidth, tools.scrollWidth - tools.clientWidth, bar.scrollHeight - bar.clientHeight),
      fit: Number(composer.dataset.fit || 0), kept: input.textContent === expected,
    };
  }, draft);
  const size = width => c.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
  await size(1440);
  await c.eval('selectSession(' + JSON.stringify(sid) + '); true');
  await until(measure, '终端工具栏');
  await wait(1600);
  await click('#terminal-panel .floating-input-box');
  await c.send('Input.insertText', { text: draft });
  await wait(800);
  let menuChecked = false;
  const checkMenu = async () => {
    // 「后台」通过右键打开。启动提示仍在时，点菜单不能误触通知按钮。
    const noticeLevel = () => run(() => {
      const stack = document.querySelector('.hub-notice-stack');
      return stack ? Number(getComputedStyle(stack).zIndex) : null;
    });
    const levels = () => run(() => {
      const strip = document.getElementById('hub-restart-panel');
      const bar = document.getElementById('backstage-menu').closest('.floating-input-bar');
      return { strip: Number(getComputedStyle(strip).zIndex), bar: Number(getComputedStyle(bar).zIndex),
        shown: !!strip.offsetHeight };
    });
    const before = await levels();
    const normal = await noticeLevel();
    await click('#btn-backstage', 'right');
    await until(() => run(() => !!document.querySelector('#backstage-menu:not([hidden])')), '后台显示方式');
    const info = await run(() => {
      const m = document.querySelector('#backstage-menu');
      const items = [...m.querySelectorAll('[data-backstage-layout]')].filter(e => e.offsetWidth);
      const hits = items.filter(e => {
        const b = e.getBoundingClientRect();
        return e.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
      });
      const bar = m.closest('.floating-input-bar');
      return { hits: hits.length, count: items.length, notices: document.querySelectorAll('.hub-notice').length,
        bar: bar && Number(getComputedStyle(bar).zIndex) };
    });
    const layer = await noticeLevel();
    // 只向隔离窗口回放重启进度，不调用重启。恢复条与启动通知共用右下角。
    await run(() => ipcRenderer.emit('hub-restart:progress', {}, {
      id: 'restore-progress', phase: 'restoring', sessions: [{ id: 'pending', status: 'restoring' }],
    }));
    const during = await levels();
    const covered = await run(() => [...document.querySelectorAll('#backstage-menu [data-backstage-layout]')].filter(e => {
      const r = e.getBoundingClientRect();
      return r.width && !e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }).length);
    for (const type of ['keyDown', 'keyUp']) {
      await c.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    }
    const closed = await run(() => document.getElementById('backstage-menu').hidden);
    const after = await levels();
    check('重启恢复条和通知都在菜单后，收起后恢复原层级',
      during.shown && during.strip > 70 && during.bar > during.strip && !covered &&
      (layer === null || layer === during.strip) && after.strip === before.strip && after.bar === before.bar,
      { before, during, after, covered });
    await run(() => { document.querySelector('#hub-restart-panel .hub-restart-x').click(); return true; });
    check('后台右键菜单不被启动提示遮住，收起后通知层级还原', info.count === 2 && info.hits === 2 &&
      closed && (normal === null || (layer < info.bar && (await noticeLevel()) === normal)), { ...info, normal, layer, closed });
  };
  const initial = await measure();
  if (!initial.kept || initial.controls.length < 10) throw Error('未加载带模型、权限、后台等操作的完整工具栏');
  for (const width of [1200, 960, 800, 720, 640, 960, 1680]) {
    await size(width);
    // 隔离窗口有时每秒只绘制一帧。首帧派发 ResizeObserver，下一帧重新排版，
    // 再等一帧读取结果。按帧等待，不轮询、重试或修改被测布局。
    await run(() => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('窗口缩放后没有完成三次绘制')), 10000);
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => {
        clearTimeout(timeout);
        resolve(true);
      })));
    }));
    const m = await measure();
    const { controls, ...details } = m;
    const rows = width === 1680 ? 1 : width >= 960 ? 2 : width >= 800 ? 3 : width >= 720 ? 4 : 5;
    check('并排窗口 ' + width, m.kept && m.rows <= rows && !m.missing.length && m.overflow <= 1 &&
      JSON.stringify(controls) === JSON.stringify(initial.controls) && (width !== 1680 || m.fit < 3),
      { ...details, buttons: controls.length });
    if (width === 960 && !menuChecked) {
      await checkMenu();
      menuChecked = true;
    }
  }
};
