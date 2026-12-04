'use strict';
// #133 大技能导入：隔离 Hub + 主进程真实处理器 + 自造员工助手技能目录。
//   big-deps：3000 个 node_modules 文件 + .venv（有 pyvenv.cfg）——点「导入」能装上，完成提示写明没带上依赖目录；
//   big-over：5100 个数据文件——详情里写清实际多少个、多大、上限和下一步，不导入。
// 用法：node tests/e2e-skill-plaza-big-skill-cdp.js [--out 目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const outIdx = process.argv.indexOf('--out');
const out = path.resolve(outIdx > 0 ? process.argv[outIdx + 1] : path.join(repo, 'artifacts', `skill-big-${Date.now()}`));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-skill-big-')), dataDir = path.join(root, 'data'), home = path.join(root, 'home');
  fs.mkdirSync(dataDir); fs.mkdirSync(home, { recursive: true });
  for (const d of ['.claude/skills', '.cac/skills']) fs.mkdirSync(path.join(home, d), { recursive: true });
  const wc = path.join(home, '.config', 'weclaw', 'opencode', 'skills');
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const deps = path.join(wc, 'big-deps');
  write(path.join(deps, 'SKILL.md'), '---\nname: big-deps\ndescription: 幻灯片工厂（带依赖目录）\n---\n按模板生成幻灯片。\n');
  write(path.join(deps, 'scripts', 'build.js'), 'console.log(1)');
  for (let i = 0; i < 3000; i++) write(path.join(deps, 'node_modules', `p${i % 30}`, `f${i}.js`), '');
  write(path.join(deps, '.venv', 'pyvenv.cfg'), 'home = X:/python');
  write(path.join(deps, '.venv', 'Lib', 'site.py'), '');
  const over = path.join(wc, 'big-over');
  write(path.join(over, 'SKILL.md'), '---\nname: big-over\ndescription: 素材很多的技能\n---\n正文\n');
  for (let i = 0; i < 5100; i++) write(path.join(over, 'data', `f${i}.bin`), 'ab');

  const result = { checks: [], shots: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'skill-big', extraEnv: {
      CLAUDE_HUB_HOME_DIR: home, AI_HUB_CODEAGENT_CONFIG_DIR: path.join(home, '.cac'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    for (let end = Date.now() + 60000; ;) { try { c = await connectFirstPage(hub); break; } catch (e) { if (Date.now() > end) throw e; await _waitMs(1000); } }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 60000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(`(()=>{try{return !!(${expr})}catch{return false}})()`).catch(() => false)) return; await _waitMs(150); } throw Error('Timeout: ' + expr); };
    const click = async selector => {
      const point = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      if (!point) throw Error('找不到 ' + selector);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    };
    const shot = async name => { await _waitMs(300); const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, `20261205-m5-skill-big-${name}.png`); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
    await until(`!!document.getElementById('btn-skill-plaza') && typeof window.__skillPlazaShow==='function'`);
    await c.eval(`document.getElementById('btn-skill-plaza').click()`);
    await until(`!!document.querySelector('#skill-plaza-page .spz-card[data-id="weclaw:big-deps"]')`);
    result.checks.push('两个大技能都出现在技能广场（全量扫描没有被大目录拖死）');

    await c.eval(`document.querySelector('#skill-plaza-page .spz-card[data-id="weclaw:big-deps"]').click()`);
    await until(`/可重建目录/.test(document.querySelector('#skill-plaza-page .spz-drawer:not([hidden])')?.innerText||'')`);
    result.checks.push('详情迁移说明里写了跳过可重建目录');
    await shot('deps-detail');
    // 装到 Claude（默认没选中时点上）
    if (await c.eval(`document.querySelector('#skill-plaza-page .spz-drawer [data-target="claude"]')?.getAttribute('aria-pressed')!=='true'`)) await click('#skill-plaza-page .spz-drawer [data-target="claude"]');
    await click('#skill-plaza-page .spz-drawer [data-spz="import"]');
    await until(`/已导入/.test(document.querySelector('#skill-plaza-page .spz-drawer .spz-line')?.textContent||'')`);
    const line = await c.eval(`document.querySelector('#skill-plaza-page .spz-drawer .spz-line').textContent`);
    console.log('line', line);
    assert.match(line, /没有带上 (node_modules、\.venv|\.venv、node_modules) 这类依赖目录/);
    result.checks.push('导入完成提示：' + line);
    const dest = path.join(home, '.claude', 'skills', 'weclaw-big-deps');
    assert.ok(fs.existsSync(path.join(dest, 'scripts', 'build.js')) && !fs.existsSync(path.join(dest, 'node_modules')) && !fs.existsSync(path.join(dest, '.venv')));
    result.checks.push('落盘：脚本在，node_modules、.venv 没复制');
    await shot('deps-imported');

    await c.eval(`document.querySelector('#skill-plaza-page .spz-drawer [data-spz="close-detail"]')?.click()`);
    await c.eval(`document.querySelector('#skill-plaza-page .spz-card[data-id="weclaw:big-over"]').click()`);
    await until(`/超过上限 5000 个文件或 200 MB/.test(document.querySelector('#skill-plaza-page .spz-drawer:not([hidden])')?.innerText||'')`);
    const msg = await c.eval(`document.querySelector('#skill-plaza-page .spz-drawer .spz-line.bad')?.textContent||''`);
    console.log('over', msg);
    assert.match(msg, /技能有 510\d 个文件/);
    result.checks.push('超限技能详情：' + msg);
    await shot('over-detail');
    result.passed = true;
    for (const x of result.checks) console.log('PASS ' + x);
  } finally {
    try { if (c) await c.close(); } catch {}
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(out, '20261205-m5-skill-big-evidence.json'), JSON.stringify(result, null, 2));
    fs.rmSync(root, { recursive: true, force: true });
  }
})().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
