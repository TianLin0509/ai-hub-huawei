'use strict';
// 会话输入框图片块实测（2026-12-05）：隔离 Hub + 模拟 CodeAgent 与模拟 Claude；真实 PNG、File、DOM 事件、IPC、nativeImage。
// 不读写系统剪贴板（剪贴板位图那条经 save-clipboard-image 存文件后走同一个插入函数，由单测覆盖）。
// 用法：node tests/e2e-composer-image-chips-cdp.js [截图目录]
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); });
const repo = path.resolve(__dirname, '..');
const out = process.argv[2] || path.join(repo, 'artifacts/composer-image-chips');
const PREFIX = '20261205-m7-';
// 后端认图片路径的同一条规则（core/acp-attachments.js），用来确认发出去的文本能逐个拆出路径。
const parsePaths = text => require('../core/acp-attachments').imagePaths(text).map(x => x.path);
const deepStrings = v => typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(deepStrings) : [];
const CLAUDE_ID = 'hub-claude-image-chips';
const CLAUDE_SID = '77777777-7777-4777-8777-777777777777';

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-img-chips-'));
  const data = path.join(root, 'data'), work = path.join(root, 'work'), personal = path.join(root, 'personal'), bin = path.join(root, 'bin');
  for (const dir of [data, work, personal, out, bin]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(work, '.aiwork-root'), '');
  fs.writeFileSync(path.join(personal, '.credentials.json'), JSON.stringify({ idaasOAuth: { xAuthToken: 'local-fixture-only', accountId: 'img-personal', expiresAt: Date.now() + 86400000 } }));
  fs.writeFileSync(path.join(personal, 'settings.json'), JSON.stringify({ model: 'GLM-5.2-WX-Auto' }));
  require('../core/codeagent-model-probe').writeProbed(path.join(personal, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
  // 模拟 Claude：PATH 上放一个立即退出的假 CLI，会话只用来验证输入框。
  const fakeCli = path.join(bin, 'fake-cli.js');
  fs.writeFileSync(fakeCli, "process.stdout.write('[fake-cli]\\r\\n');setTimeout(()=>process.exit(0),120);\n");
  fs.writeFileSync(path.join(bin, 'claude.cmd'), `@echo off\r\n"${process.execPath}" "${fakeCli}" claude %*\r\n`);
  const tdir = path.join(root, 'claude-projects', 'img'); fs.mkdirSync(tdir, { recursive: true });
  const transcript = path.join(tdir, `${CLAUDE_SID}.jsonl`);
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', uuid: 'u1', sessionId: CLAUDE_SID, cwd: work, timestamp: '2026-12-05T10:00:00Z', message: { role: 'user', content: '你好' } }) + '\n');
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ providers: { claude: { backend: 'subscription' } } }));
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ version: 1, cleanShutdown: true, meetings: [], immersiveByMeeting: {},
    sessions: [{ schemaVersion: 1, hubId: CLAUDE_ID, kind: 'claude', title: 'Claude 贴图测试', cwd: work, ccSessionId: CLAUDE_SID,
      transcriptPath: transcript, lastMessageTime: Date.now() - 60000, updatedAt: Date.now() - 60000 }] }));
  const sharp = require('sharp');
  const imgA = path.join(work, '截图 一.png'), imgB = path.join(work, 'chart-b.png'), imgC = path.join(work, '第三张 (c).jpg');
  await sharp({ create: { width: 1200, height: 700, channels: 4, background: '#3478f6' } }).png().toFile(imgA);
  await sharp({ create: { width: 640, height: 900, channels: 3, background: '#2bb673' } }).png().toFile(imgB);
  await sharp({ create: { width: 800, height: 500, channels: 3, background: '#e8780c' } }).jpeg().toFile(imgC);
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'Path';
  const report = { sessions: {}, shots: [], realModelTested: false };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), windowMode: 'background', label: 'img-chips', extraEnv: {
      [pathKey]: `${bin}${path.delimiter}${process.env[pathKey] || ''}`, HUB_CLAUDE_BACKEND: 'subscription',
      AI_HUB_WORKSPACE_ROOT: work, AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: personal,
      AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), CODEAGENT_POOL_FAKE_LOG: path.join(root, 'fake.jsonl'), CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'),
      CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', HUB_SESSION_SEARCH_PREWARM: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
    } });
    c = await connectFirstPage(hub);
    const wait = async (expr, label, ms = 40000) => {
      for (const end = Date.now() + ms; Date.now() < end;) { const v = await c.eval(expr).catch(() => false); if (v) return v; await sleep(150); }
      throw Error('Timeout ' + label);
    };
    const shot = async name => {
      const file = path.join(out, `${PREFIX}${name}.png`);
      fs.writeFileSync(file, Buffer.from((await c.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      report.shots.push(file); return file;
    };
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('typeof selectSession === "function" && sessions.size > 0', 'boot');
    const created = await c.eval(`ipcRenderer.invoke('create-session',${JSON.stringify({ kind: 'codeagent', opts: { cwd: work, title: 'CodeAgent 贴图测试', codeagentAccount: 'personal' } })})`);
    assert(created?.id, JSON.stringify(created));
    await c.eval(`window.__sent=[];for(const k of ['invoke','send']){const f=ipcRenderer[k].bind(ipcRenderer);ipcRenderer[k]=(ch,...a)=>{try{const s=JSON.stringify(a);if(/\\.(png|jpe?g)/i.test(s)&&!/draft|thumbnail|prepare-image/i.test(ch))__sent.push({ch,s})}catch{}return f(ch,...a)}}`);
    await c.eval(`window.__carrier=document.createElement('input');__carrier.type='file';__carrier.multiple=true;__carrier.className='img-carrier';__carrier.hidden=true;document.body.appendChild(__carrier)`);
    const doc = await c.send('DOM.getDocument');
    const carrier = await c.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '.img-carrier' });
    await c.send('DOM.setFileInputFiles', { nodeId: carrier.nodeId, files: [imgA, imgB, imgC] });
    const mouse = async (x, y, click) => {
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
      if (click) for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    };
    const center = async sel => c.eval(`(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);

    for (const [key, id] of [['codeagent', created.id], ['claude', CLAUDE_ID]]) {
      const r = { steps: [] }; report.sessions[key] = r;
      const step = msg => { r.steps.push(msg); console.log(`PASS [${key}] ${msg}`); };
      await c.eval(`selectSession(${JSON.stringify(id)})`);
      const bar = `.floating-input-bar[data-session-id="${id}"]`, box = bar + ' .floating-input-box';
      await wait(`document.querySelector(${JSON.stringify(box)})?.offsetParent`, key + ' composer');
      const B = JSON.stringify(box);
      const labels = () => c.eval(`[...document.querySelectorAll(${JSON.stringify(box + ' .fi-paste-chip[data-kind=image]')})].map(x=>x.dataset.label)`);
      const plain = () => c.eval(`readContenteditablePlainText(document.querySelector(${B}))`);
      const paste = files => c.eval(`(()=>{const dt=new DataTransfer();for(const i of ${JSON.stringify(files)})dt.items.add(__carrier.files[i]);const b=document.querySelector(${B});b.focus();b.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}))})()`);
      await c.eval(`(()=>{const b=document.querySelector(${B});b.innerHTML='';b.focus();b.dispatchEvent(new Event('input',{bubbles:true}))})()`);
      await c.send('Input.insertText', { text: '帮我看下这两张图：' });
      // 1) 连续 Ctrl+V 两次各贴一张（块与块之间没有分隔）：两个块依次编号，DOM 里不出现路径文字
      await paste([0]);
      await wait(`document.querySelectorAll(${JSON.stringify(box + ' .fi-paste-chip[data-kind=image]')}).length===1`, key + ' first chip');
      await paste([1]);
      await wait(`document.querySelectorAll(${JSON.stringify(box + ' .fi-paste-chip[data-kind=image]')}).length===2`, key + ' two chips');
      assert.deepEqual(await labels(), ['🖼 图片 1', '🖼 图片 2']);
      const visible = await c.eval(`document.querySelector(${B}).innerText`);
      assert(!visible.includes('截图 一.png') && !visible.includes('chart-b'), 'paths are not visible text: ' + visible);
      r.textAfterTwoPastes = await plain();
      assert.deepEqual(parsePaths(r.textAfterTwoPastes), [imgA, imgB], r.textAfterTwoPastes);
      step('连续贴两张图 → 两个块「图片 1/2」，展开文本按后端规则拆出两条路径（含空格的加引号，块间补空格）');
      await shot(`${key}-two-chips`);
      // 2) 悬停块 1：出缩略图（最长边 ≤360，不是原图）与文件名、尺寸
      const p1 = await center(box + ' .fi-paste-chip[data-kind=image]');
      await mouse(p1.x, p1.y);
      const pv = await wait(`(()=>{const p=document.querySelector('.fi-paste-preview');const img=p&&!p.hidden&&p.querySelector('.fi-paste-preview-thumb img');return img&&img.complete&&img.naturalWidth?{w:img.naturalWidth,h:img.naturalHeight,src:img.src.slice(0,22),title:p.querySelector('strong').textContent,meta:p.querySelector('.fi-paste-preview-head span').textContent}:null})()`, key + ' thumbnail', 10000);
      assert(pv.w <= 360 && pv.h <= 360 && pv.src.startsWith('data:image/'), JSON.stringify(pv));
      assert.match(pv.title, /图片 1 · 截图 一\.png/); assert.match(pv.meta, /1200×700/);
      step(`悬停「图片 1」→ 缩略图 ${pv.w}×${pv.h}（data: 小图），标题「${pv.title}」，${pv.meta}`);
      // 记录预览是否仍在（输入框状态行刷新会让鼠标下的元素重排，Chromium 补发 mouseout）
      r.previewStillVisibleAfter1s = await sleep(1000).then(() => c.eval(`!document.querySelector('.fi-paste-preview').hidden`));
      // 输入框状态行刷新会让块挪位，鼠标不动也会离开块、预览随之收起（与长文本块一致）；按块当前位置再悬停一次截图。
      const p1b = await center(box + ' .fi-paste-chip[data-kind=image]');
      await mouse(p1b.x, p1b.y);
      await wait(`!document.querySelector('.fi-paste-preview').hidden`, key + ' preview again', 5000);
      await sleep(1200);
      r.previewProbe = await c.eval(`(()=>{const p=document.querySelector('.fi-paste-preview'),rc=p.getBoundingClientRect(),chipTop=document.querySelector(${JSON.stringify(box + ' .fi-paste-chip[data-kind=image]')}).getBoundingClientRect().top,cs=getComputedStyle(p),hit=document.elementFromPoint(rc.x+rc.width/2,rc.y+rc.height/2);return{coversChip:rc.bottom>chipTop+1,rect:[rc.x,rc.y,rc.width,rc.height].map(Math.round),display:cs.display,visibility:cs.visibility,opacity:cs.opacity,bg:cs.backgroundColor,z:cs.zIndex,hit:hit&&(hit.className||hit.tagName),inPreview:!!(hit&&hit.closest('.fi-paste-preview')),hiddenDoc:document.hidden}})()`);
      console.log(`PROBE [${key}] ` + JSON.stringify(r.previewProbe));
      await shot(`${key}-hover-thumbnail`);
      assert.equal(r.previewProbe.coversChip, false, 'preview must not cover the chip after the image decodes');
      assert.equal(r.previewProbe.inPreview, true);
      // Esc 收起预览
      await c.eval(`document.querySelector(${B}).dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))`);
      await wait(`document.querySelector('.fi-paste-preview').hidden`, key + ' esc hides', 3000);
      step('预览在块上方、不盖住块；Esc 收起预览');
      // 3) 点预览里的 × 删掉图片 1；再贴第三张 → 编号接着往下，不撞号
      // 点一下块也能打开预览（悬停不方便时），再点 ×
      const p1c = await center(box + ' .fi-paste-chip[data-kind=image]');
      await mouse(p1c.x, p1c.y, true);
      await wait(`(()=>{const b=document.querySelector('.fi-paste-preview .fi-paste-preview-remove');return b&&b.offsetParent})()`, key + ' preview x', 5000);
      const x = await center('.fi-paste-preview .fi-paste-preview-remove');
      await mouse(x.x, x.y, true);
      await wait(`document.querySelectorAll(${JSON.stringify(box + ' .fi-paste-chip[data-kind=image]')}).length===1`, key + ' removed');
      assert.deepEqual(await labels(), ['🖼 图片 2']);
      assert.deepEqual(parsePaths(await plain()), [imgB]);
      await c.eval(`(()=>{const b=document.querySelector(${B});b.focus();const s=getSelection(),rg=document.createRange();rg.selectNodeContents(b);rg.collapse(false);s.removeAllRanges();s.addRange(rg)})()`);
      await paste([2]);
      await wait(`document.querySelectorAll(${JSON.stringify(box + ' .fi-paste-chip[data-kind=image]')}).length===2`, key + ' third');
      assert.deepEqual(await labels(), ['🖼 图片 2', '🖼 图片 3']);
      // 退格删最后一块：光标落在块后面的文字节点开头（与插入块后光标的位置一致）
      await c.eval(`(()=>{const b=document.querySelector(${B});b.focus();const cs=b.querySelectorAll('.fi-paste-chip'),chip=cs[cs.length-1];let t=chip.nextSibling;if(!t||t.nodeType!==3){t=document.createTextNode('');chip.after(t)}const s=getSelection(),rg=document.createRange();rg.setStart(t,0);rg.collapse(true);s.removeAllRanges();s.addRange(rg)})()`);
      const imgCount = () => c.eval(`document.querySelectorAll(${JSON.stringify(box + ' .fi-paste-chip[data-kind=image]')}).length`);
      for (let i = 0; i < 2 && await imgCount() === 2; i++) {
        await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
        await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
        await sleep(300);
      }
      // 窗口收不到按键时（隐藏模式下 CDP 按键不触发编辑命令）改用退格对应的同一个编辑命令 delete，并记下走了哪条。
      // 原生退格整块删除不可编辑块已由 e2e-card-quote-cdp.js 在后台窗口模式下实测（同一套块机制）。
      r.backspaceVia = 'key';
      if (await imgCount() === 2) { r.backspaceVia = "execCommand('delete')"; await c.eval(`document.execCommand('delete')`); await sleep(200); }
      r.backspaceDebug = await c.eval(`JSON.stringify({active:document.activeElement?.className,focus:document.hasFocus(),plain:readContenteditablePlainText(document.querySelector(${B})).slice(-80)})`);
      await wait(`document.querySelectorAll(${JSON.stringify(box + ' .fi-paste-chip[data-kind=image]')}).length===1`, key + ' backspace ' + r.backspaceDebug, 5000);
      await paste([2]);
      await wait(`document.querySelectorAll(${JSON.stringify(box + ' .fi-paste-chip[data-kind=image]')}).length===2`, key + ' third again');
      // 点块右端的 × 整块删除（真实鼠标点击）
      const xr = await c.eval(`(()=>{const cs=document.querySelectorAll(${JSON.stringify(box + ' .fi-paste-chip[data-kind=image]')}),r=cs[cs.length-1].getBoundingClientRect();return{x:r.right-7,y:r.top+r.height/2}})()`);
      await mouse(xr.x, xr.y, true);
      await wait(`document.querySelectorAll(${JSON.stringify(box + ' .fi-paste-chip[data-kind=image]')}).length===1`, key + ' chip x');
      await c.eval(`(()=>{const b=document.querySelector(${B});b.focus();const s=getSelection(),rg=document.createRange();rg.selectNodeContents(b);rg.collapse(false);s.removeAllRanges();s.addRange(rg)})()`);
      await paste([2]);
      await wait(`document.querySelectorAll(${JSON.stringify(box + ' .fi-paste-chip[data-kind=image]')}).length===2`, key + ' third once more');
      // 贴图后直接接英文（光标紧跟块，中间没有空格）
      await c.send('Input.insertText', { text: 'compare' });
      await sleep(200);
      r.textWithTrailingWord = await plain();
      assert.deepEqual(parsePaths(r.textWithTrailingWord), [imgB, imgC], r.textWithTrailingWord);
      assert.match(r.textWithTrailingWord, /\S compare$/);
      step('预览 ×、退格、块上 × 三种删除都整块删；再贴续编号；贴图后直接打 compare，路径与单词之间自动隔开');
      // 4) 长文本粘贴块照旧
      const long = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行 log`).join('\n');
      await c.eval(`(()=>{const dt=new DataTransfer();dt.setData('text/plain',${JSON.stringify(long)});document.querySelector(${B}).dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}))})()`);
      await wait(`document.querySelector(${JSON.stringify(box + ' .fi-paste-chip[data-kind=paste]')})`, key + ' long paste chip');
      const before = await plain();
      assert(before.includes('第 30 行 log'));
      assert.deepEqual(parsePaths(before), [imgB, imgC]);
      step('长文本粘贴仍收成「粘贴文本」块');
      await shot(`${key}-chips-with-long-paste`);
      // 5) 切走再切回：草稿与块都在
      const other = key === 'codeagent' ? CLAUDE_ID : created.id;
      await c.eval(`selectSession(${JSON.stringify(other)})`); await sleep(800);
      await c.eval(`selectSession(${JSON.stringify(id)})`);
      await wait(`document.querySelector(${B})?.offsetParent`, key + ' back');
      await sleep(400);
      assert.equal(await plain(), before);
      assert.equal((await labels()).length, 2);
      step('切会话再切回：两个图片块与长文本块都还在，展开内容不变');
      // 6) 发送：后端收到的文本里是路径原文，输入框清空
      await c.eval('__sent.length=0');
      const send = await center(bar + ' .floating-input-send');
      await mouse(send.x, send.y, true);
      const sent = await wait(`__sent.find(x=>x.s.includes(${JSON.stringify(JSON.stringify(imgC).slice(1, -1))}))`, key + ' send', 15000);
      const sentText = deepStrings(JSON.parse(sent.s)).find(t => t.includes(imgC));
      assert.deepEqual(parsePaths(sentText), [imgB, imgC], sentText);
      assert.match(sentText, / compare/);
      r.sentText = sentText;
      assert(!/[]/.test(JSON.parse(sent.s).join('')), 'no private-use markers sent');
      assert(!sent.s.includes('图片 2'), 'chip label is not sent');
      r.sentChannel = sent.ch;
      step(`发送 → 通道 ${sent.ch} 收到的文本按后端规则拆出 2 条路径（${parsePaths(sentText).map(x => path.basename(x)).join('、')}），无标签、无内部标记`);
      await sleep(600);
      await shot(`${key}-after-send`);
    }
    fs.writeFileSync(path.join(out, `${PREFIX}e2e-report.json`), JSON.stringify(report, null, 2));
    await c.eval(`ipcRenderer.invoke('close-session',${JSON.stringify(created.id)})`).catch(() => {});
    await sleep(2000);
    console.log('ALL PASS');
  } catch (error) {
    console.error('FAIL ' + error.stack);
    if (c) await c.send('Page.captureScreenshot', { format: 'png' }).then(r => fs.writeFileSync(path.join(out, `${PREFIX}failure.png`), Buffer.from(r.data, 'base64'))).catch(() => {});
    if (c) console.error('DOM: ' + await c.eval(`JSON.stringify({p:document.querySelector('.fi-paste-preview')?.outerHTML?.slice(0,600),chips:[...document.querySelectorAll('.fi-paste-chip')].map(x=>x.dataset.label)})`).catch(e => e.message));
    process.exitCode = 1;
  } finally { c?.close(); if (hub) await gracefulQuit(hub).catch(error => console.error('teardown: ' + error.message)); }
})().catch(error => { console.error(error.stack); if (error.logTail) console.error(error.logTail); process.exitCode = 1; });
