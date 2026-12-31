'use strict';
// 隐藏的隔离 Hub 使用生产页面、模型选择框和画布。所有故事请求、剪贴板和保存均在内存中记录。
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');

function fixture() {
  const messages = [], calls = [], handlers = {};
  const people = ['小木船', '云朵卷', '星辰花', '青柠茶', '蛋黄派', '海盐糖', '雪顶茶', '栗子糕', '小珍珠', '小松果'].map((name, i) =>
    ({ i, name, n: 1280 - i * 85, d: 160, tag: '最佳接球手', story: '互相接住问题的日子，连周一都过得快一些。', m: 600, r: 680, openMe: 50, openThem: 60 }));
  const accounts = people.map(p => 'demo-' + p.i);
  const group = { title: '读书小组', n: 28, m: 2, speakers: 6, rank: 4, days: 9, peak: 12, months: Array(12).fill(2), topDay: { date: '2026-02-11', n: 5 }, others: [], words: [] };
  const st = { ok: true, ready: true, who: 'viewer', season: { year: 2026, on: true, daysLeft: 5 }, cover: { messages: 15620 },
    top: { at: 1, accounts, result: { year: 2026, people } }, jobs: [], stories: [],
    people: [{ id: 'aaaa', account: accounts[2], result: { people: [people[2]] } },
      { id: 'bbbb', group: true, account: 'club', result: { people: [{ name: group.title, tag: '读书人' }], group } }] };
  let version = 0;
  function draft(style, i = 1) {
    return { id: 'story:demo' + i + ':' + style, at: ++version, name: people[i].name, account: accounts[i].toUpperCase(), style, hasNewer: true, partialNote: '记录从 2 月开始',
      title: style === 'warm' ? '后来，连问题都不用说完整了' : '一人半句，刚好凑成答案',
      paragraphs: [
        { text: '二月，你还会把每一步都写清楚，连截图上的小字也圈出来。对方看完，隔了几分钟，回你一张标得更仔细的图。', refs: ['s12', 's35'], months: [2, 9] },
        { text: '到了九月，一张没配文字的图发过去，那头已经开始找原因了。你们谁也没说过要这样配合。' },
        { text: '这一年最难得的，大概就是有人愿意把你的半句话听完，也知道什么时候该把另一半接过去。' }],
      award: { title: '年度最佳接球搭档奖', text: '谢谢你接住每一个半截问题，还给我一个完整的答案。' },
      wish: '今年最庆幸的事之一，是每次说到一半，你就知道我卡在了哪里。明年换我来接你的下半句。' };
  }
  const choice = { mode: 'api', source: 'personal', model: 'offline', available: true, label: '离线样例' };
  const ipcRenderer = {
    on: (channel, fn) => { handlers[channel] = fn; },
    async invoke(channel, r) {
      if (channel !== 'annual-badges') { calls.push({ channel, text: typeof r === 'string' ? r : '' }); return { ok: true }; }
      calls.push({ ...r, png: !!r.png });
      if (r.action === 'state') return structuredClone(st);
      if (r.action === 'model-choices') return { ok: true, groups: [{ label: '示例', choices: [choice] }], preferred: choice };
      if (r.action === 'story-start') st.jobs = [{ ...r, kind: 'story', id: 'writing', state: 'running', step: 'model', chars: 156, startedAt: Date.now() }];
      if (r.action === 'cancel') st.jobs = [];
      if (r.action === 'story-remove') st.stories = st.stories.filter(s => s.style !== r.style || s.account.toLowerCase() !== r.account);
      return { ok: true, job: st.jobs[0] };
    },
  };
  return { st, draft, ipcRenderer, calls, messages, refresh: () => handlers['annual-badges:changed']({}, {}) };
}
module.exports = { fixture };

async function run() {
  const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
  const { connectFirstPage } = require('./helpers/cdp-client');
  const repo = path.resolve(__dirname, '..'), out = path.resolve(process.argv[2] || 'artifacts/20261229-story-b');
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-story-')), dataDir = path.join(root, 'data');
  const port = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  let hub, c;
  const result = { checks: [], passed: false };
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port, label: 'annual-story', windowMode: 'hidden', extraEnv: {
      APPDATA: path.join(root, 'appdata'), CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false }, foreign: { ok: false } }) } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    const until = async expr => {
      for (const end = Date.now() + 15000; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(100); }
      throw Error('等待超时 ' + expr + ' ' + await c.eval('JSON.stringify(window.f?.messages)'));
    };
    const click = async sel => {
      const q = `document.querySelector(${JSON.stringify(sel)})`;
      await until(`${q}?.offsetWidth && !${q}.disabled`);
      const p = await c.eval(`(()=>{const e=${q};e.scrollIntoView({block:'center',behavior:'instant'});const r=e.getBoundingClientRect();
        const x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,hit:e.contains(document.elementFromPoint(x,y))}})()`);
      assert.ok(p.hit, '控件被遮挡 ' + sel);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, x: p.x, y: p.y });
    };
    const act = name => click(`[data-ab="${name}"]`);
    await until("!!document.getElementById('scene-rail') && typeof require==='function'");
    const file = JSON.stringify(path.join(repo, 'renderer', 'annual-badges-page.js'));
    await c.eval(`(async()=>{window.f=(${fixture.toString()})();window.pageStory=require(${file}).createAnnualBadgesPage({document,window,ipcRenderer:f.ipcRenderer,showMessage:m=>f.messages.push(m)});await pageStory.open()})()`);
    const ready = "document.querySelector('[data-ab-canvas]')?.style.visibility===''";
    for (const [width, height] of [[1440, 900], [1280, 800]]) {
      await c.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      const shot = async label => {
        await _waitMs(220);
        const bad = await c.eval(`[...document.querySelectorAll('.ab-person,.ab-person-left,.ab-pair-right,.ab-pair,.ab-pair footer,.ab-pair-pills,.ab-postcard,.ab-person button,.ab-postcard button,.ab-share-side')]
          .filter(e=>e.offsetWidth&&(e.scrollWidth>e.clientWidth+2 || (e.matches('.ab-person-left,.ab-postcard')&&e.scrollHeight>e.clientHeight+2) || (e.matches('button')&&e.offsetHeight>50)))
          .map(e=>[e.className,e.innerText.slice(0,20),e.clientWidth,e.scrollWidth,e.clientHeight,e.scrollHeight])`);
        const snap = await c.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(out, `20261229-${width}-${label}.png`), Buffer.from(snap.data, 'base64'));
        assert.deepEqual(bad, [], label); result.checks.push(width + ' ' + label);
      };
      await c.eval("f.st.who='viewer'+innerWidth; f.st.jobs=[]; f.st.stories=[]; f.refresh()");
      await click('[data-tab="person"]'); await click('[data-id="bbbb"][data-ab="show-person"]');
      assert.equal(await c.eval("!!document.querySelector('.ab-person [data-ab=story-open],.ab-person [data-story]')"), false);
      await click('[data-id="aaaa"][data-ab="show-person"]'); await act('story-open'); await act('modal-confirm');
      await until("document.querySelector('.ab-pair-status')?.innerText.includes('156')");
      assert.equal(await c.eval("f.st.jobs[0].account"), 'demo-2'); await shot('单独看写作'); await act('cancel');
      await until('!f.st.jobs.length'); await click('[data-tab="top"]'); await click('.ab-card[data-i="1"]'); await shot('十佳入口');
      await act('story-open');
      await until("document.querySelector('dialog[open]')?.innerText.includes('云朵卷')");
      assert.match(await c.eval("document.querySelector('#ab-modal-desc').innerText"), /最多 12 处.*2 万字.*密码和口令/);
      assert.ok(await c.eval("document.querySelector('.ab-reading input').checked"));
      await click('.ab-reading input');
      assert.match(await c.eval("document.querySelector('#ab-modal-desc').innerText"), /按月抽样.*1 万字/);
      await act('modal-cancel'); assert.equal(await c.eval('f.st.jobs.length'), 0);
      await act('story-open'); await act('modal-confirm'); await until('!!f.st.jobs.length');
      assert.equal(await c.eval('f.st.jobs[0].account'), 'demo-1');
      await act('next'); await until("!document.querySelector('.ab-pair-status')"); await act('prev'); await until("!!document.querySelector('.ab-pair-status')");
      await c.eval("f.st.jobs=[];f.st.stories=[f.draft('warm'),f.draft('witty')];f.refresh()");
      await until("!!document.querySelector('.ab-pair h2')"); await shot('故事');
      await click('[data-style="witty"]'); await click('[data-style="sincere"]'); await act('modal-cancel'); await click('[data-style="warm"]');
      await click('[data-view="data"]'); await click('[data-view="read"]'); await act('story-copy');
      await until("f.calls.some(x=>x.channel==='clipboard:write-text'&&x.text===f.st.stories[0].wish)"); await shot('默契奖');
      await act('story-card'); await until(ready); await shot('寄语卡');
      assert.equal(await c.eval("document.querySelector('[data-ab-opt=name]').checked"), false);
      const canvas = "document.querySelector('[data-ab-canvas]').toDataURL()";
      const bare = await c.eval(canvas);
      await click('[data-ab-opt="name"]'); await until(ready); assert.notEqual(await c.eval(canvas), bare);
      const named = await c.eval(canvas);
      await click('[data-type="award"]'); await until(ready); const award = await c.eval(canvas);
      assert.notEqual(award, named);
      await act('postcard-scene'); await until(ready); assert.notEqual(await c.eval(canvas), award); await shot('颁奖卡');
      await act('copy'); await until("document.querySelector('[data-ab-note]').innerText.includes('已复制')");
      await act('save'); await until("document.querySelector('[data-ab-note]').innerText.includes('已保存')");
      await c.eval("f.st.who='other';f.refresh()"); await until("!document.querySelector('[data-ab-canvas]')");
      await click('[data-tab="person"]'); await click('[data-id="aaaa"][data-ab="show-person"]');
      await c.eval("f.st.stories=[f.draft('warm',2)];f.refresh()"); await until("!!document.querySelector('.ab-pair h2')"); await shot('单独看故事');
      await act('story-remove'); await act('modal-confirm'); await until("!document.querySelector('.ab-pair h2')");
    }
    result.passed = true;
  } catch (e) {
    result.error = e.stack; process.exitCode = 1;
    if (c) { const s = await c.send('Page.captureScreenshot', { format: 'png' }).catch(() => null); if (s) fs.writeFileSync(path.join(out, '20261229-story-failure.png'), Buffer.from(s.data, 'base64')); }
  } finally {
    if (hub) result.teardown = await gracefulQuit(hub);
    if (c) await c.close();
    fs.writeFileSync(path.join(out, '20261229-story-cdp.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result));
  }
}
if (require.main === module) run().catch(e => { console.error(e); process.exitCode = 1; });
