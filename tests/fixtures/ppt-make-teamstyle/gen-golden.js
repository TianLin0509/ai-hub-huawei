'use strict';
// 做页零回归的金标准（屋顶栏头团队素材款等新样式不开时必须与 v5.6.334 相同）：固定从 v5.6.334（提交 2bb390efe）取做页引擎和 23 个骨架（git show，不读工作区），
// 渲染下面的页面说明（23 骨架 × 示意/交付、23 页整套、几份旧写法），记下每份 pptx 包内各文件内容的 SHA-256 和每页报告的 SHA-256。
// 按包内文件内容比；整份 pptx 字节的摘要也记下（只在压缩库版本相同时比）。
// 另用 v5.6.334 整个 core 目录（git archive）里的旧做页服务记下：23 个骨架的提问、取骨架工具的返回、自动出 3 版的提问，
// 以及只有手选素材的页面——这些在新样式加入后必须与旧版逐字相同。用法：node tests/fixtures/ppt-make-teamstyle/gen-golden.js
// （加 --skeletons-only 只重新生成固化骨架 skeletons-v5.6.334.json）。
// 被 require 时一次 git 都不调：23 个骨架从固化文件读（生成时才用 git 从 v5.6.334 取原文），单测在没有 git 历史的导出树里也能跑。
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const TAG = 'v5.6.334', COMMIT = '2bb390efe', ENGINE = 'core/company-assistant/ppt-make-engine.js', SKDIR = 'core/company-assistant/ppt-make-skeletons';
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const EMU = 9525;
const rect = (name, texts, w, h, font = '') => `<p:sp><p:nvSpPr><p:cNvPr id="2" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${w * EMU}" cy="${h * EMU}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/>${texts.map(t => `<a:p><a:r><a:rPr lang="zh-CN" sz="2400">${font ? `<a:latin typeface="${font}"/>` : ''}</a:rPr><a:t>${t}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp>`;
// 手选素材（虚构矩形；名字借用团队素材名，验证普通素材路径不受新样式影响；dress 等字段是旧写法里的无效字段）
const SHAPES = {
  '深红渐变结论条': { xml: rect('形状', ['XXXX', '示例'], 350, 50), w: 350 * EMU, h: 50 * EMU },
  '灰色渐隐倒三角光带': { xml: rect('形状', [], 330, 50), w: 330 * EMU, h: 50 * EMU },
  '虚构三槽组合图': { xml: rect('形状', ['槽一', '槽二', '槽三'], 400, 120, 'Arial'), w: 400 * EMU, h: 120 * EMU },
};
const OLD = {
  oldFields: { title: '虚构旧说明', col: [{ type: 'material', name: '深红渐变结论条', text: ['结论一句'], box: [200, 20], sz: 30 }, { type: 'material', name: '灰色渐隐倒三角光带', textSz: 9, fit: 'stretch' }, { type: 'bar', t: '原结论条' }] },
  userCombo: { title: '虚构组合图', col: [{ row: [{ type: 'material', name: '虚构三槽组合图', text: ['甲', '乙'] }, { type: 'material', name: '虚构三槽组合图', dress: 'bar' }] }, { type: 'arrow', dir: 'down' }, { type: 'panel', head: { text: '栏', style: 'roof', material: '深红渐变结论条', dress: 'roof' }, body: { type: 'text', items: ['a'] } }] },
  themedMix: [{ title: '普通页', col: [{ type: 'text', items: ['正文'] }, { type: 'bar', t: '结论' }] }, { title: '主题页', theme: { bg: 'FFFFFF', accent: '2E8B57', secondary: '1F4E79' }, col: [{ type: 'text', items: ['正文'] }, { type: 'arrow', dir: 'down' }, { type: 'bar', t: '结论' }] }],
};
const git = args => execFileSync('git', args, { cwd: path.join(__dirname, '../../..'), windowsHide: true, maxBuffer: 64 << 20 });
// 解析 pptx 包：每个文件名 → 内容（只认本引擎写出的 store/deflate 格式）
function entries(buf) {
  const zlib = require('zlib'), out = {};
  let i = 0;
  while (buf.readUInt32LE(i) === 0x04034b50) {
    const method = buf.readUInt16LE(i + 8), csize = buf.readUInt32LE(i + 18), nlen = buf.readUInt16LE(i + 26), xlen = buf.readUInt16LE(i + 28);
    const name = buf.slice(i + 30, i + 30 + nlen).toString('utf8'), data = buf.slice(i + 30 + nlen + xlen, i + 30 + nlen + xlen + csize);
    out[name] = method === 8 ? zlib.inflateRawSync(data) : data;
    i += 30 + nlen + xlen + csize;
  }
  return out;
}
// 整包（各文件名 + 内容摘要连起来再取摘要）、每页 slide xml、全部页的报告
const digest = built => {
  const files = Object.entries(entries(built.buffer)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([n, d]) => [n, sha(d)]);
  return { all: sha(files.map(f => f.join(':')).join('\n')), bytes: sha(built.buffer), slides: files.filter(([n]) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).map(f => f[1].slice(0, 32)), reports: sha(JSON.stringify(built.reports)) };
};
// 所有用例：{ 名字: [页面说明, 选项] }
function cases(skeletons) {
  const mats = n => (SHAPES[n] ? { ...SHAPES[n], media: {} } : null);
  const out = {};
  for (const [id, spec] of Object.entries(skeletons)) for (const delivery of [false, true]) out[`${id}:${delivery ? '交付' : '示意'}`] = [spec, { delivery, materials: mats }];
  out['整套23页:交付'] = [Object.values(skeletons), { delivery: true, materials: mats }];
  for (const [k, spec] of Object.entries(OLD)) out[`${k}:交付`] = [spec, { delivery: true, materials: mats }];
  return out;
}
// 只有手选素材、没有结论条、箭头、屋顶栏头的页面（虚构）
const PURE = { title: '虚构手选', col: [{ type: 'material', name: '虚构三槽组合图', text: ['甲'], dress: 'bar' }, { type: 'material', name: '深红渐变结论条', text: ['结论'], sz: 30 }] };
const PURE_OPTS = () => ({ delivery: true, materials: n => (SHAPES[n] ? { ...SHAPES[n], media: {} } : null) });
// 做页服务用的最小假环境：记下发给 AI 的提问；extra 覆盖 ppt 上的字段（素材包等）
function fakePpt(dir, extra = {}) {
  const chats = [], asks = [];
  const a = { dir, now: () => Date.now(), changed() {}, chat: () => chats, ask(text) { const it = { id: 'c' + chats.length, sessionId: 's', q: text, state: 'queued' }; chats.push(it); ppt.activeChat = it.id; asks.push(text); return it; } };
  const ppt = { a, deps: {}, materials: { teamPackFile: () => path.join(dir, 'none.pptx') }, ...extra };
  return { ppt, asks };
}
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
// 提问、取骨架工具、自动出 3 版：{ 名字: 摘要 }（提问里的随机编号先抹掉）
function prompts(make, asks, ids) {
  const out = {};
  for (const id of ids) {
    make.start({ skeletonId: id, brief: '虚构：节能方案' });
    out['提问:' + id] = sha(asks.at(-1).replace(UUID, ''));
    out['取骨架:' + id] = sha(JSON.stringify(make.skeletonGuide(id)));
  }
  make.startAuto({ brief: '虚构：节能方案', count: 3 });
  out['自动出3版'] = sha(asks.at(-1).replace(UUID, ''));
  return out;
}
// 固化骨架：v5.6.334 的 23 个骨架文件原文和各自的 SHA-256
const SKFILE = path.join(__dirname, 'skeletons-v5.6.334.json');
const toSkeletons = files => Object.fromEntries(Object.keys(files).sort().map(n => {
  const raw = JSON.parse(files[n].text);
  return [n.replace(/\.json$/, ''), Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith('_')))];
}));
// 生成和出处核对时用：从 git 取 v5.6.334 的骨架原文 { 文件名: { sha256, text } }
function gitSkeletonFiles() {
  const names = git(['ls-tree', '--name-only', `${COMMIT}:${SKDIR}`]).toString('utf8').split('\n').filter(n => n.endsWith('.json')).sort();
  return Object.fromEntries(names.map(n => { const buf = git(['show', `${COMMIT}:${SKDIR}/${n}`]); return [n, { sha256: sha(buf), text: buf.toString('utf8') }]; }));
}
let skRecord;
const skeletonRecord = () => (skRecord = skRecord || JSON.parse(fs.readFileSync(SKFILE, 'utf8')));
function baseSkeletons() { return toSkeletons(skeletonRecord().files); }
// 出处核对用：安静地从本地 git 取，取不到一律返回 null（不往标准错误输出、不联网补对象、不等人输入、30 秒超时）。
// 仓库根没有 .git（文件或目录）时不启动 git，免得导出树放在别的仓库子目录里时向上找到别人的仓库。
const ROOT = path.join(__dirname, '../../..');
function gitQuiet(args) {
  if (!fs.existsSync(path.join(ROOT, '.git'))) return null;
  try {
    return execFileSync('git', args, { cwd: ROOT, windowsHide: true, timeout: 30000, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' } });
  } catch { return null; }
}
if (require.main === module) {
  const tagCommit = git(['rev-parse', `${TAG}^{commit}`]).toString().trim();
  if (!tagCommit.startsWith(COMMIT)) throw new Error(`${TAG} 解析成 ${tagCommit}，不是 ${COMMIT}`);
  const skFiles = gitSkeletonFiles();
  fs.writeFileSync(SKFILE, JSON.stringify({ tag: TAG, commit: tagCommit, dir: SKDIR, count: Object.keys(skFiles).length, files: skFiles }, null, 1) + '\n');
  skRecord = undefined;
  console.log(`固化骨架 ${Object.keys(skFiles).length} 个 → ${path.basename(SKFILE)}`);
  if (process.argv.includes('--skeletons-only')) process.exit(0);
  const src = git(['show', `${COMMIT}:${ENGINE}`]);
  // 旧版整个 core 目录和 package.json 解到临时目录，旧引擎和旧做页服务都从这里加载
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-v5.6.334-'));
  const tar = path.join(dir, 'old.tar');
  git(['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'archive', '--format=tar', '-o', tar, COMMIT, 'core', 'package.json']);
  execFileSync('tar', ['-xf', 'old.tar'], { cwd: dir, windowsHide: true }); // 用相对路径：有的 tar 把盘符当成远程主机
  const oldEngine = path.join(dir, ENGINE);
  if (sha(fs.readFileSync(oldEngine)) !== sha(src)) throw new Error('解出的旧引擎与 git show 不一致');
  const engine = require(oldEngine);
  const sk = baseSkeletons();
  const golden = Object.fromEntries(Object.entries(cases(sk)).map(([k, [spec, opts]]) => [k, digest(engine.build(spec, opts))]));
  const pure = digest(engine.build(PURE, PURE_OPTS()));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-v5.6.334-work-'));
  const { PptMake } = require(path.join(dir, 'core/company-assistant/ppt-make.js'));
  const env = fakePpt(work), make = new PptMake(env.ppt); env.ppt.make = make;
  const ask = prompts(make, env.asks, Object.keys(sk));
  fs.rmSync(work, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
  const record = { tag: TAG, commit: tagCommit, engineFile: ENGINE, engineSha256: sha(src), skeletons: Object.keys(sk).length, node: process.version, zlib: process.versions.zlib, generatedAt: new Date().toISOString().slice(0, 10), golden, pure, prompts: ask };
  fs.writeFileSync(path.join(__dirname, 'golden-v5.6.334.json'), JSON.stringify(record, null, 1) + '\n');
  console.log(`用例 ${Object.keys(golden).length} 个；引擎摘要 ${record.engineSha256.slice(0, 16)}`);
}
module.exports = { SHAPES, OLD, PURE, PURE_OPTS, cases, digest, entries, baseSkeletons, skeletonRecord, gitSkeletonFiles, toSkeletons, gitQuiet, fakePpt, prompts, COMMIT, TAG, ENGINE, SKDIR, git, sha };
