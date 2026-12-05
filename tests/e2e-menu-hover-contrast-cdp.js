'use strict';
// 右键菜单与模型选择列表的悬停底色（#199，2026-12-06）：隔离 Hub、1440 宽、后台无窗口。
// 每套皮肤下打开会话右键菜单、模拟鼠标移到一项上，量菜单底色与悬停项底色的对比度，截图留证。
// 用法：node tests/e2e-menu-hover-contrast-cdp.js（HUB_E2E_ARTIFACT_DIR 指定截图目录；HUB_E2E_NO_ASSERT=1 只量不判）
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const REPO = path.resolve(__dirname, '..');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const OUT = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(REPO, 'artifacts', 'menu-hover-contrast')); fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
// 悬停项与菜单底色的最低对比度（WCAG 相对亮度比）。浅色皮肤原本约 1.05–1.1 也能看清（白底上的灰），深色皮肤要更高才辨得出。
const MIN_RATIO = { dark: 1.25, frost: 1.25, codex: 1.04, claude: 1.04, hub: 1.04, slate: 1.04 };
(async () => {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-menu-hover-')), DATA = path.join(ROOT, 'data');
  fs.mkdirSync(DATA, { recursive: true });
  let hub, c; const log = [], results = [];
  const until = async (expr, label, t = 45000) => { const end = Date.now() + t; let last; while (Date.now() < end) { try { last = await c.eval(expr); if (last) return last; } catch (e) { last = e.message; } await sleep(150); } throw new Error('Timeout ' + label + ' ' + JSON.stringify(last)); };
  const shot = async n => { await sleep(300); const img = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT, n + '.png'); fs.writeFileSync(f, Buffer.from(img.data, 'base64')); log.push('SHOT ' + f); };
  // 合成到不透明底色上再算亮度：悬停色常是半透明白
  // 颜色一律经 1×1 画布换成 RGBA：Chromium 对 color-mix 结果返回 color(srgb …) / oklab(…)，正则解析不了
  const MEASURE = `(sel)=>{const cv=document.createElement('canvas');cv.width=cv.height=1;const cx=cv.getContext('2d',{willReadFrequently:true});const parse=s=>{if(!s||s==='transparent')return null;cx.clearRect(0,0,1,1);cx.fillStyle='rgba(0,0,0,0)';cx.fillStyle=s;cx.fillRect(0,0,1,1);const d=cx.getImageData(0,0,1,1).data;return {r:d[0],g:d[1],b:d[2],a:d[3]/255}};
    const solid=el=>{let layers=[];for(let e=el;e;e=e.parentElement){const c=parse(getComputedStyle(e).backgroundColor);if(c&&c.a>0){layers.push(c);if(c.a>=1)break}}let out={r:255,g:255,b:255};for(const l of layers.reverse()){out={r:l.r*l.a+out.r*(1-l.a),g:l.g*l.a+out.g*(1-l.a),b:l.b*l.a+out.b*(1-l.a)}}return out};
    const lum=c=>{const f=v=>{v/=255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4)};return 0.2126*f(c.r)+0.7152*f(c.g)+0.0722*f(c.b)};
    const item=document.querySelector(sel+':hover')||document.querySelector(sel+':focus-visible');if(!item)return {error:'no hover'};
    const menu=solid(item.parentElement),hov=solid(item);const a=lum(menu),b=lum(hov);
    return {menu:getComputedStyle(item.parentElement).backgroundColor,item:getComputedStyle(item).backgroundColor,ratio:Math.round((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)*1000)/1000}}`;
  async function hoverAndMeasure(itemSel) {
    const xy = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(itemSel)});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: xy.x, y: xy.y });
    await sleep(350); // transition 0.15s
    return c.eval(`(${MEASURE})(${JSON.stringify(itemSel.replace(/:nth-of-type\(\d+\)$/, ''))})`);
  }
  try {
    hub = await launchIsolatedHub({ entryPath: REPO, cwd: REPO, dataDir: DATA, port: await freePort(), label: 'menu-hover', windowMode: 'hidden', extraEnv: { AI_HUB_WORKSPACE_ROOT: '', CLAUDE_CONFIG_DIR: path.join(ROOT, 'claude'), CODEX_HOME: path.join(ROOT, 'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1' } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof sessions !== 'undefined' && typeof themeController !== 'undefined'`, 'renderer ready', 60000);
    // 隐藏窗口里动画被节流，悬停底色的 0.15s 过渡会停在起点（量出透明）；这里量的是过渡结束后的颜色，关掉过渡。
    await c.eval(`(()=>{const s=document.createElement('style');s.textContent='*,*::before,*::after{transition:none!important;animation:none!important}';document.head.appendChild(s);return 1})()`);
    for (const theme of ['dark', 'frost', 'codex', 'claude', 'hub', 'slate']) {
      await c.eval(`themeController.setTheme(${JSON.stringify(theme)})`);
      await until(`document.documentElement.getAttribute('data-theme')===${JSON.stringify(theme)}`, 'theme ' + theme);
      await sleep(400);
      // 会话右键菜单：就是侧栏会话上右键弹出的那个 #context-menu
      await c.eval(`(()=>{const m=document.getElementById('context-menu');m.style.display='block';m.style.left='420px';m.style.top='160px';return 1})()`);
      const ctx = await hoverAndMeasure('#context-menu .context-menu-item:nth-of-type(2)');
      // 对比度不够时列出命中悬停项的 background 规则，定位是谁盖掉了悬停色
      if (ctx.ratio < (MIN_RATIO[theme] || 1.04)) {
        try {
          await c.send('DOM.enable'); await c.send('CSS.enable');
          const { root } = await c.send('DOM.getDocument', { depth: 1 });
          const { nodeId } = await c.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#context-menu .context-menu-item:nth-of-type(2)' });
          await c.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
          const m = await c.send('CSS.getMatchedStylesForNode', { nodeId });
          const rules = (m.matchedCSSRules || []).filter(r => r.rule.style.cssProperties.some(pr => /^background/.test(pr.name) && pr.value))
            .map(r => r.rule.selectorList.text.slice(0, 160) + ' => ' + r.rule.style.cssProperties.filter(pr => /^background/.test(pr.name) && pr.value).map(pr => pr.name + ':' + pr.value).join(';') + ' @' + (r.rule.origin || '') + (r.rule.style.range ? ':' + r.rule.style.range.startLine : ''));
          log.push(`DEBUG ${theme} inline=${JSON.stringify((m.inlineStyle?.cssProperties || []).filter(pr => /^background/.test(pr.name)).map(pr => pr.name + ':' + pr.value))} rules:\n  ` + rules.join('\n  '));
          await c.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
        } catch (e) { log.push('DEBUG failed ' + e.message); }
      }
      await shot(`m1-r2-${theme}-context-menu`);
      let danger = null;
      if (['dark', 'frost'].includes(theme)) {
        // 危险项（删除）悬停：红色调，量一下并截菜单区域小图（JPEG 文字回传，看是否刺眼）
        danger = await hoverAndMeasure('#context-menu .context-menu-item.danger');
        // 小图只作留证：截不到不影响判定（隐藏窗口里带 clip 截图偶发超时，退回整屏低质量再试一次）
        const box = await c.eval(`(()=>{const r=document.getElementById('context-menu').getBoundingClientRect();return {x:Math.round(Math.max(0,r.left-8)),y:Math.round(Math.max(0,r.top-8)),width:Math.round(Math.min(320,r.width+16)),height:Math.round(Math.min(520,r.height+16)),scale:1}})()`);
        for (const params of [{ format: 'jpeg', quality: 55, clip: box }, { format: 'jpeg', quality: 30 }]) {
          try { const img = await c.send('Page.captureScreenshot', params, { timeoutMs: 20000 }); log.push(`IMG m1-r2-${theme}-danger-hover.jpg ${img.data}`); break; }
          catch (e) { log.push(`IMG-FAIL ${theme} ${e.message}`); }
        }
      }
      await c.eval(`document.getElementById('context-menu').style.display='none'`);
      // 模型选择列表：同一套菜单样式（.model-picker-menu / .model-picker-item）
      await c.eval(`(()=>{let m=document.getElementById('m1-probe-picker');if(!m){m=document.createElement('div');m.id='m1-probe-picker';m.className='model-picker-menu';m.style.cssText='position:fixed;left:420px;top:160px;z-index:99999;display:block';m.innerHTML=['DeepSeek V4.1 Flash','GLM-5.2-WX','沿用本机 CLI 配置'].map(t=>'<button type="button" class="model-picker-item">'+t+'</button>').join('')+'<div class="model-picker-item disabled" aria-disabled="true" tabindex="-1">不可用的模型</div>';document.body.appendChild(m)}m.style.display='block';return 1})()`);
      const picker = await hoverAndMeasure('#m1-probe-picker .model-picker-item:nth-of-type(2)');
      await shot(`m1-r2-${theme}-model-picker`);
      // 不可用项（div.model-picker-item.disabled）悬停不该被高亮：和菜单底色基本一样
      const disabledHover = await hoverAndMeasure('#m1-probe-picker .model-picker-item.disabled');
      // 键盘选中（模型列表用方向键时是真焦点 .focus()）：鼠标移开、按一次键进入键盘模式，再把焦点给第 3 项
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 890 });
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 });
      await c.eval(`document.querySelector('#m1-probe-picker .model-picker-item:nth-of-type(3)').focus()`);
      await sleep(200);
      const keyboard = await c.eval(`(${MEASURE})('#m1-probe-picker .model-picker-item')`);
      await c.eval(`document.activeElement&&document.activeElement.blur()`);
      await c.eval(`document.getElementById('m1-probe-picker').style.display='none'`);
      results.push({ theme, ctx, picker, keyboard, danger, disabledHover });
      log.push(`THEME ${theme} context=${JSON.stringify(ctx)} picker=${JSON.stringify(picker)} keyboard=${JSON.stringify(keyboard)} disabled=${JSON.stringify(disabledHover)}${danger ? ' danger=' + JSON.stringify(danger) : ''}`);
    }
    if (process.env.HUB_E2E_NO_ASSERT !== '1') {
      for (const r of results) {
        assert.ok(r.ctx.ratio >= MIN_RATIO[r.theme], `${r.theme} 右键菜单悬停对比 ${r.ctx.ratio} < ${MIN_RATIO[r.theme]}`);
        // 模型列表探针是脱离真实容器单独插的，浅色皮肤下底色取不到真实上下文，只对深色皮肤判
        if (['dark', 'frost'].includes(r.theme)) {
          assert.ok(r.picker.ratio >= MIN_RATIO[r.theme], `${r.theme} 模型列表悬停对比 ${r.picker.ratio} < ${MIN_RATIO[r.theme]}`);
          assert.ok(r.keyboard.ratio >= MIN_RATIO[r.theme], `${r.theme} 模型列表键盘选中对比 ${r.keyboard.ratio} < ${MIN_RATIO[r.theme]}`);
          assert.ok(r.danger.ratio > 1.04, `${r.theme} 危险项悬停应可辨 ${r.danger.ratio}`);
          assert.ok(r.disabledHover.ratio < r.picker.ratio, `${r.theme} 不可用项悬停不该和可选项一样高亮 ${r.disabledHover.ratio}`);
        }
      }
    }
    log.push('PASS');
  } catch (e) { log.push('FAIL ' + (e.stack || e.message)); process.exitCode = 1; }
  finally { if (hub) await gracefulQuit(hub).catch(e => log.push('quit ' + e.message)); console.log(log.join('\n')); try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} }
})();
