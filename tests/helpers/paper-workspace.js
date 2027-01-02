'use strict';
// node tests/e2e-home-mid-composer-cdp.js --paper
// 使用同一隔离实例和假 CLI。真实鼠标点页面，记录交给主进程的请求，不接模型。
const path = require('node:path');
const fs = require('node:fs');
module.exports = async function paperWorkspace({ c, wait, click, type, sleep, check, out }) {
  const shot = async name => {
    await sleep(350);
    const { data } = await c.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(data, 'base64'));
  };
  const page = name => wait(`document.documentElement.dataset.paperPage===${JSON.stringify(name)}`, name);
  const input = `document.querySelector('#paper-input').textContent`;
  const first = '请整理本周评审材料，列出待确认事项';
  const second = '把三种方案的优缺点整理成一张表';
  const hit = async label => {
    // 启动后会经历「读取最近对话」和首次列表绘制，两者并非同一帧完成。
    const result = await wait(`(()=> {
      const q=s=>document.querySelector(s), rail=q('#scene-rail').getBoundingClientRect();
      const side=q('#session-sidebar').getBoundingClientRect();
      const rows=[...document.querySelectorAll('#session-list .session-item:is([data-meeting-id],[data-session-id])')].filter(e=>e.offsetWidth);
      if (!rail.width || side.width<200 || rail.right>side.left+1 || !rows.length) throw Error('rail/side/rows: '+[rail.width,side.width,rows.length]);
      for (const el of [...rows,q('#paper-sessions'),q('#btn-new'),q('#paper-group'),q('#paper-search')]) {
        const r=el.getBoundingClientRect(), top=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
        if (!r.width || !el.contains(top)) throw Error((el.id||el.className)+' blocked by '+(top?.id||top?.className));
      }
      if (q('#paper-sessions').getAttribute('aria-current')!=='page' || q('#btn-home').getAttribute('aria-current')==='page') throw Error('current tab');
      const label = q('#paper-sessions > span');
      if (!label?.offsetWidth || !label.offsetHeight || !label.textContent.trim() || getComputedStyle(label).visibility !== 'visible') throw Error('session label hidden');
      if (document.body.scrollWidth>innerWidth) throw Error('overflow');
      return rows.length;
    })()`,label,8000);
    check(label + ' · ' + result, result > 0);
  };
  const key = () => c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await page('home');
  await wait('window.LaunchF1 && !!window.SidebarQuickLaunch', 'launcher');
  await shot('home');
  check('主页保留背景，列表让出宽度', await c.eval(`getComputedStyle(document.querySelector('.home-bg-layer')).backgroundImage!=='none' && !document.querySelector('#session-sidebar').offsetWidth`));
  await click('#paper-sessions'); await page('library');
  await click('#paper-search');
  await wait('document.querySelector("#search-modal")?.offsetWidth && document.querySelector("#hub-workspace")?.offsetWidth', 'search workspace');
  await click('#btn-home'); await page('home');
  await click('#paper-write'); await click('#launch-intent-resume');
  await wait('!document.querySelector("#launch-center-resume-panel").hidden','resume');
  await c.eval('window.LaunchCenter.close()');
  await type('#paper-input', first);
  await click('#paper-permission');
  await wait(`document.querySelector('#lc-f1-prompt').value===${JSON.stringify(first)}`, 'initial task');
  await shot('configuration');
  await click('.new-session-option[data-kind="powershell"]');
  await wait(`!document.querySelector('#lc-f1-prompt').value`, 'shell prompt cleared');
  await c.eval('window.LaunchCenter.close()');
  check('取消、切换到终端时草稿留在主页，没有发出', await c.eval(`${input}===${JSON.stringify(first)} && !__sent.length`));
  await click('#paper-input');
  await key();
  await wait(`document.querySelector('#lc-f1-prompt').value===${JSON.stringify(first)}`, 'first submit');
  await click('#new-session-submit');
  await page('chat');
  await wait(`__sent.some(x=>x.data.includes(${JSON.stringify(first)}))`, 'first message');
  // 假 CLI 在卡片模式启动失败后，客户端会换成终端的输入栏。等同一输入栏稳定两秒，
  // 与原有的输入框冒烟用例一致，避免对即将被替换的节点发鼠标事件。
  await wait(`(()=>{const bar=document.querySelector('#terminal-panel .floating-input-bar.visible');
    if(!bar || !bar.offsetWidth || bar!==window.__qaPaperBar){
      window.__qaPaperBar=bar;window.__qaPaperAt=Date.now();return false;
    }
    return Date.now()-window.__qaPaperAt>=2000;
  })()`,'stable composer');
  await c.eval('delete window.__qaPaperBar;delete window.__qaPaperAt');
  await hit('单聊列表和按钮可点');
  await click('.floating-input-bar.visible .paper-more');
  await wait(`document.querySelector('.composer-rail.paper-expanded')`, 'expand tools');
  await shot('tools');
  await click('.floating-input-bar.visible .paper-more');
  await click('#btn-home'); await page('home');
  await wait(`!${input}`, 'accepted');
  await type('#paper-input', second);
  await click('#paper-send');
  await page('chat');
  await wait(`__sent.some(x=>x.data.includes(${JSON.stringify(second)}))`, 'quick send');
  check('两次提问各发一次且会话不同', await c.eval(`(()=>{const a=__sent.filter(x=>x.data.includes(${JSON.stringify(first)})),b=__sent.filter(x=>x.data.includes(${JSON.stringify(second)}));return a.length===1 && b.length===1 && a[0].sessionId!==b[0].sessionId})()`));
  await click('#paper-group');
  await wait(`document.querySelector('.mcm-dialog .mcm-create')`,'group modal');
  await type('#mcm-title-input', '调度方案互审');
  await click('.mcm-dialog .mcm-create');
  await page('group');
  await wait('document.querySelector("#mr-input-box")?.offsetParent','group input');
  await sleep(900);
  await shot('group');
  await hit('群聊列表和按钮可点');
  await click('#session-list [data-session-id].session-item');
  await page('chat');
  await sleep(700);
  await hit('群聊切单聊');
  await c.eval('toggleSidebar()');
  await hit('切换会话栏的快捷键不隐藏列表');
  await shot('chat');
  await click('#session-list [data-meeting-id].session-item'); await page('group');
  await click('#btn-home'); await page('home');
  await wait(`!${input}`, 'quick accepted');
  await click('#paper-sessions'); await page('group');
  await wait('document.querySelector("#mr-input-box")?.offsetParent', 'return to group');
  await sleep(600);
  // 样式菜单遇到 resize 会按设计关闭。先在稳定窗口里切换，再单独检验连续改宽。
  const pick = require('./toolbar-style').pickToolbarStyle;
  const actions = { evaluate: source => c.eval(source), clickSel: click };
  await pick(actions, 'original', { keepOpen: true });
  await wait('!document.documentElement.dataset.paperPage', 'original');
  check('原布局隐藏新入口', await c.eval(`![...document.querySelectorAll('.paper-control')].some(x=>x.offsetWidth)`));
  await pick(actions, 'paper', { keepOpen: true });
  await page('group');
  await click('#btn-toolbar-style');
  await hit('一键切回保留群聊');
  for (const [width,height] of [[1280,720],[1024,700],[1920,1080],[1440,900]]) {
    await c.send('Emulation.setDeviceMetricsOverride', {width,height,deviceScaleFactor:1,mobile:false});
    await wait(`innerWidth===${width} && innerHeight===${height}`, 'resize');
    await sleep(500);
    await hit('会话栏常驻 ' + width);
    if (width===1024) await shot('narrow');
  }
  await pick(actions, 'original', { keepOpen: true });
  await wait('!document.documentElement.dataset.paperPage', 'original after resize');
  await pick(actions, 'paper', { keepOpen: true });
  await page('group');
  await click('#btn-toolbar-style');
  await hit('窗口缩放后也能切换布局');
  const runningMode = value => `document.querySelector('#session-sidebar [data-sidebar-group-mode="${value}"][aria-pressed="true"]')?.offsetWidth`;
  await wait(runningMode('time'), 'default time grouping');
  await click('#session-sidebar [data-sidebar-group-mode="folder"]');
  await wait(runningMode('folder'), 'manual folder grouping');
  await click('#btn-home'); await page('home');
  await click('#paper-sessions'); await page('group');
  await wait(runningMode('folder'), 'saved folder grouping');
  check('默认按时间分组，手动选择目录后保留', await c.eval("localStorage.getItem('hubSidebarGroupMode')==='folder'"));
};
