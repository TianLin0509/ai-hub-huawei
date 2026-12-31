'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const Scenes = require('../renderer/annual-badges-scenes');
const Report = require('../renderer/annual-badges-report');
const Guide = require('../renderer/annual-badges-guide');
const Letter = require('../renderer/annual-badges-letter');
const root = path.resolve(__dirname, '../renderer');
const css = file => fs.readFileSync(path.join(root, 'styles', file), 'utf8');
const sheet = 'annual-report.css';

test('画面内整句居中，画像和伙伴页的护底在文字外渐隐', () => {
  const report = css(sheet), page = css('annual-badges-page.css');
  assert.match(report, /\.abr-poster \.abr-echo \{[^}]*inset:0 0 auto/);
  assert.match(report, /\.abr-poster \.abr-echo p \{[^}]*word-break:keep-all[^}]*text-align:center/);
  assert.match(page, /\.ab-person::after \{[^}]*mask-image:linear-gradient\(to right,[^}]*transparent/);
  assert.doesNotMatch(page, /\.ab-person-left::after \{[^}]*right:-/);
});

test('练秋湖背景保留高分辨率，红砖楼上方没有水平拼接，两张桥景外缘没有整条浅色纸边', async () => {
  const sharp = require('sharp');
  for (const id of ['train-brick', 'moon-bridge', 'golden-finale']) {
    const { data, info: { width: w, height: h } } = await sharp(Scenes.sceneFile(id)).greyscale().raw().toBuffer({ resolveWithObject: true });
    assert.ok(w >= 1080 && h >= 720, id);
    if (id === 'train-brick') {
      // 旧图上方约三分之一高度，树冠与楼顶在同一行突然由白变暗。
      for (let y = 1; y < h / 3; y++) {
        let edge = 0;
        for (let x = 0; x < w; x++) if (data[(y - 1) * w + x] - data[y * w + x] > 14) edge++;
        assert.ok(edge < w * .30, '水平切线 ' + y);
      }
    } else {
      for (const x of [0, w - 1]) {
        let bright = 0;
        const inner = x ? x - 15 : 15;
        for (let y = 0; y < h; y++) if (data[y * w + x] - data[y * w + inner] > 25) bright++;
        assert.ok(bright < h * .4, id + ' 纸边 ' + x);
      }
    }
  }
});

test('实景相对地址以使用 url 的声明位置解析，横屏 12 页都能打开包内原图', () => {
  const keys = Object.keys(Scenes.SLIDE_SCENE);
  assert.equal(keys.length, 12);
  for (const key of keys) {
    const html = Report.slideHtml({ key, tone: 'night', html: '' });
    const src = html.match(/--scene:url\('([^']+)'\)/)?.[1];
    assert.ok(src, key);
    // 自定义属性里的相对路径跟随 background-image 的声明，外链样式表和行内样式相差一级目录。
    const inline = /style="[^"]*background-image:\s*var\(--scene\)/.test(html);
    if (!inline) assert.match(css(sheet), /background-image:\s*var\(--scene\)/);
    const base = pathToFileURL(path.join(root, inline ? 'index.html' : 'styles/' + sheet));
    const file = fileURLToPath(new URL(src, base));
    assert.equal(file, Scenes.sceneFile(Scenes.sceneIdOf(key)), key);
    assert.ok(fs.existsSync(file), file);
  }
  const urls = [...css('annual-badges-page.css').matchAll(/url\(['"]?([^'")]+annual-badges-bg\/[^'")]+)['"]?\)/g)];
  assert.ok(urls.length);
  for (const [, url] of urls) assert.ok(fs.existsSync(path.resolve(root, 'styles', url)), url);
});

test('竖版自包含、横竖取景同名，图像字节与各自的 WebP 一致', () => {
  for (const [key, id] of Object.entries(Scenes.SLIDE_SCENE)) {
    const s = { key, tone: 'paper', html: '' };
    const html = Report.slideHtml(s, { inlineScene: true });
    const data = html.match(/url\('data:image\/webp;base64,([^']+)'\)/)?.[1];
    assert.ok(data, key);
    assert.deepEqual(Buffer.from(data, 'base64'), fs.readFileSync(Scenes.sceneFile(id)));
    assert.doesNotMatch(html, /assets\/annual-badges-bg/);
    for (const page of [html, Report.slideHtml(s)]) assert.ok(page.includes('练秋湖 · ' + Scenes.SCENES[id].name), key);
  }
});

test('背景图保持可辨认的透明度，浅页沿用宣纸底色', () => {
  const report = css(sheet), page = css('annual-badges-page.css');
  const opacity = (style, selector) => Number(style.split(selector + ' {')[1]?.split('}')[0].match(/opacity:\s*([\d.]+)/)?.[1]);
  const cover = opacity(page, '.ab-cover::before');
  const dark = opacity(report, '.abr .abr-scene');
  const light = opacity(report, '.abr-light .abr-scene');
  assert.ok(cover >= .80 && cover <= .92);
  assert.ok(dark >= .72 && dark <= .86);
  assert.ok(light >= .65 && light <= .80);
});

test('画像预览不虚构个人结论，按记录状态保留原有操作', () => {
  const st = { ready: true };
  const empty = Guide.self(st);
  assert.equal((empty.match(/<dt>/g) || []).length, 4);
  assert.match(empty, /data-ab="import-manual"/);
  assert.match(Guide.self({ ready: true, imports: { autoAvailable: true } }), /data-ab="import">一键获取全年记录/);
  assert.match(Guide.self({ ready: true, cover: { privates: 2 } }), /data-ab="start-local"/);
  st.top = { result: {} };
  assert.match(Guide.self(st), /data-ab="start-report"/);
  st.top.result.report = {};
  assert.match(Guide.self(st), /100 条私聊、有 30 次有效回复和 20 次对话开场/);
  assert.match(Guide.self(st), /data-ab="start-top"/);
  assert.match(Guide.self({ ready: false }), /WeLink 电脑版[\s\S]*data-ab="recheck-login"/);
});

test('单独看按实际可用范围提示，点选前说清耗时和未读状态', () => {
  const st = { ready: true, imports: { autoAvailable: true, autoGroup: true } };
  assert.match(Guide.search(st), /姓名、工号或群号.*半分钟.*不发消息.*未读会变已读/);
  assert.match(Guide.person(st), /群聊.*发言排行.*1 月 1 日/);
  st.imports = { autoAvailable: false, autoGroup: false };
  assert.match(Guide.search(st), /只在本机统计/);
  assert.doesNotMatch(Guide.search(st) + Guide.person(st), /半分钟|群号|群聊|导出|1 月 1 日/);
});

test('没有会话时只引导积累记录，写信前保留选模型和隐私说明', () => {
  const st = { season: { year: 2026 }, letter: { available: false } };
  const empty = Letter.view(st);
  assert.match(empty, /公司 Agent.*年度报告.*徽章墙/);
  assert.doesNotMatch(empty, /data-ab="letter-start"/);
  st.letter.available = true;
  assert.match(Letter.view(st), /不读取 WeLink 聊天[\s\S]*data-ab="letter-start"[\s\S]*先选模型，确认后再发送/);
});
