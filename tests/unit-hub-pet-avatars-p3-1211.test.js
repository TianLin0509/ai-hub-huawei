'use strict';
// 2026-12-11 桌宠三期（形象）：
// 1. 鲸鱼娘随程序自带、做新装默认形象（老用户设置里记着的形象不动）；
// 2. Claude、GPT 换成补全动作的 1.3.0 包，新增 Gemini、Kimi、GLM、Grok，显示名去掉「娘」字；
// 3. 每个包 9 段动作序列：打字、待机小动作、庆祝、叹气、小憩、被拎起、走路、挥手、思考；渲染端有就用、没有照旧；
// 4. 程序自带的形象目录升到 1.3.0，发版刷新快照时镜像上的旧目录不能把它改回去。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const R = require('../core/hub-pet/role-packs');
const S = require('../core/hub-pet/settings');
const { ROLES } = require('../core/hub-pet/state');
const M = require('../renderer/hub-pet/pet-motion');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'tools', 'hub-pet-packs');
const ASSETS = path.join(ROOT, 'renderer', 'assets', 'hub-pet');
const SEQS = ['typing', 'idle-life', 'happy', 'tired', 'sleep', 'drag', 'walk', 'wave', 'think'];
const NEW = {
  '21-claude-girl': { name: 'Claude', owner: 'Anthropic' },
  '23-gpt-girl': { name: 'GPT', owner: 'OpenAI' },
  '25-gemini': { name: 'Gemini', owner: 'Google' },
  '27-kimi': { name: 'Kimi', owner: '月之暗面' },
  '29-glm': { name: 'GLM', owner: '智谱' },
  '31-grok': { name: 'Grok', owner: 'xAI' },
};

function webpSize(buf) {
  const kind = buf.toString('ascii', 12, 16);
  if (kind === 'VP8X') return [1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3)];
  if (kind === 'VP8 ') return [buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff];
  if (kind === 'VP8L') { const b = buf.readUInt32LE(21); return [1 + (b & 0x3fff), 1 + ((b >> 14) & 0x3fff)]; }
  throw new Error('未知 WebP 头 ' + kind);
}
// 一段序列实际播几帧：25 格减去 clipped 标出的空格，且空格必须都在末尾（渲染端按 0..24 顺序播）。
function framesOf(meta, seq) {
  const clipped = (meta.clipped && meta.clipped[seq]) || [];
  const n = 25 - clipped.length;
  if (seq !== 'typing') assert.deepEqual([...clipped].sort((a, b) => a - b), Array.from({ length: clipped.length }, (_, i) => n + i), seq + ' 空格在末尾');
  return seq === 'typing' ? 5 : n;
}
const catalog = JSON.parse(fs.readFileSync(path.join(DIR, 'catalog.json'), 'utf8'));

test('显示名：鲸鱼娘保留，其余去掉「娘」字；新增 Gemini、Kimi、GLM、Grok，各有缩略图', () => {
  assert.equal(ROLES.find(r => r.id === '19-whale-maid').name, '鲸鱼娘');
  for (const [id, want] of Object.entries(NEW)) {
    assert.equal(ROLES.find(r => r.id === id)?.name, want.name, id);
    assert.ok(fs.existsSync(path.join(ASSETS, 'thumbs', id + '.webp')), id + ' 缩略图');
  }
  assert.ok(!ROLES.some(r => /娘/.test(r.name) && r.id !== '19-whale-maid'), '只有鲸鱼娘带「娘」字');
});

test('鲸鱼娘随程序自带并做新装默认：四姿态 + 9 段序列都在，清单带完整署名', () => {
  assert.equal(R.DEFAULT_ROLE, '19-whale-maid');
  assert.equal(S.defaults().role, '19-whale-maid');
  const man = JSON.parse(fs.readFileSync(path.join(ASSETS, 'manifest.json'), 'utf8'));
  const meta = R.validateMeta(man['19-whale-maid']);
  assert.deepEqual(meta.sequences, SEQS);
  assert.equal(meta.walkFaces, 'front', '鲸鱼娘走路是正面横着走，不左右翻');
  for (const pose of ['idle', 'typing', 'happy', 'sleep']) assert.deepEqual(webpSize(fs.readFileSync(path.join(ASSETS, '19-whale-maid', pose + '.webp'))), [400, 400], pose);
  for (const seq of SEQS) {
    assert.deepEqual(webpSize(fs.readFileSync(path.join(ASSETS, '19-whale-maid', `seq-${seq}.webp`))), [2000, 2000], seq);
    assert.ok(framesOf(meta, seq) >= 3, seq + ' 至少 3 帧');
  }
  assert.deepEqual(meta.credit.authors.map(a => a.name), ['上善无形', 'ZipZipPipe', 'PC2005-cloud / dsh-pet']);
  assert.match(meta.credit.legal, /^Attribution-NonCommercial-ShareAlike 4\.0 International/);
  assert.ok(meta.credit.terms.some(t => t.quote.includes('https://github.com/PC2005-cloud/dsh-pet')), 'dsh-pet 要求附原作者地址');
  // 老用户：设置文件里记着别的形象照旧（新装才是鲸鱼娘）
  assert.equal(S.normalize({ role: '01-cat' }, S.defaults()).role, '01-cat');
  assert.equal(S.normalize({}, S.defaults()).role, '19-whale-maid');
});

test('程序自带的目录快照与发布源目录一致，顶层 1.3.0：鲸鱼娘不再是下载项，6 个 AI 形象 1.3.0，兔子等不变', () => {
  const snap = JSON.parse(fs.readFileSync(path.join(ROOT, 'core', 'hub-pet', 'catalog-snapshot.json'), 'utf8'));
  assert.deepEqual(snap, catalog);
  const c = R.validateCatalog(catalog);
  assert.equal(c.version, '1.3.0');
  assert.ok(!c.packs.some(p => p.id === '19-whale-maid'), '鲸鱼娘随程序自带，不再列为下载项');
  for (const id of ['05-rabbit', '07-shiba', '09-hamster', '11-cockatiel']) assert.equal(c.packs.find(p => p.id === id)?.version, '1.1.0', id);
  for (const [id, want] of Object.entries(NEW)) {
    const e = c.packs.find(p => p.id === id);
    assert.equal(e?.version, '1.3.0', id);
    assert.equal(e.name, want.name);
    assert.match(e.credit, /ZipZipPipe/);
    assert.match(e.credit, /CC BY-NC-SA 4\.0/);
  }
});

for (const [id, want] of Object.entries(NEW)) {
  test(`${id} 1.3.0：字节数与哈希对得上、不超 8 MB，过客户端校验，四姿态 400 像素、9 段序列，署名完整`, () => {
    const entry = catalog.packs.find(p => p.id === id);
    const raw = fs.readFileSync(path.join(DIR, entry.file));
    assert.equal(raw.length, entry.bytes);
    assert.equal(crypto.createHash('sha256').update(raw).digest('hex'), entry.sha256);
    assert.ok(raw.length <= R.MAX_PACK_BYTES);
    const p = R.validatePack(JSON.parse(raw.toString('utf8')));
    assert.equal(p.name, want.name);
    for (const pose of ['idle', 'typing', 'happy', 'sleep']) assert.deepEqual(webpSize(p.buffers[pose + '.webp']), [400, 400], pose);
    assert.deepEqual(p.meta.sequences, SEQS);
    assert.equal(p.meta.walkFaces, 'left', 'ai-pet-7in1 的走路朝左画，往右走时渲染端翻过来');
    for (const seq of SEQS) {
      assert.deepEqual(webpSize(p.buffers[`seq-${seq}.webp`]), [2000, 2000], seq);
      assert.ok(framesOf(p.meta, seq) >= 3, seq + ' 至少 3 帧');
    }
    const c = p.meta.credit;
    assert.deepEqual(c.authors.map(a => a.name), ['ZipZipPipe', 'ApprenTice', 'Houraiji9 / ai-pet-7in1']);
    assert.match(c.note, new RegExp(`不是 ${want.owner} 官方形象`));
    assert.match(c.changes, /08f2c6f3/);
    assert.match(c.legal, /Section 3 -- License Conditions/);
  });
}

test('设置页列表：旧版本下载的「Claude 娘」包按新名显示；鲸鱼娘显示为自带、署名全文可看', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-p3-'));
  try {
    const store = R.createRolePackStore({ assetsDir: ASSETS, dataDir: dir, logger: { warn() {} } });
    store.install(JSON.parse(fs.readFileSync(path.join(DIR, '21-claude-girl-1.2.0.json'), 'utf8')));
    const list = store.listRoles();
    const claude = list.find(r => r.id === '21-claude-girl');
    assert.equal(claude.installed, true);
    assert.equal(claude.name, 'Claude', '旧包里写着「Claude 娘」，界面按新名');
    const whale = list.find(r => r.id === '19-whale-maid');
    assert.equal(whale.bundled, true);
    assert.equal(whale.installed, true);
    assert.equal(whale.credit.full, true);
    assert.match(whale.credit.legal, /ShareAlike/);
    assert.deepEqual(whale.meta.sequences, SEQS);
    assert.equal(store.meta('19-whale-maid').walkFaces, 'front');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('渲染端：每段动作的节奏；走路朝向按本条状态归一化，换形象后不残留', () => {
  for (const seq of ['happy', 'tired', 'sleep', 'drag', 'walk', 'wave', 'think']) assert.ok(M.SEQ_MS[seq] >= 80 && M.SEQ_MS[seq] <= 300, seq);
  const whale = M.mergeMainState({}, { role: '19-whale-maid', walkFaces: 'front' });
  assert.equal(whale.walkFaces, 'front');
  assert.equal(M.mergeMainState(whale, { role: '21-claude-girl' }).walkFaces, '');
});

test('渲染端接线：形象带了动作就用，没带照旧（小猫、企鹅、兔子等老形象不变）', () => {
  const pet = fs.readFileSync(path.join(ROOT, 'renderer', 'hub-pet', 'pet.js'), 'utf8');
  // 只有带了这段序列（且至少 3 帧）才换成动作，否则落回原来的静态图 / 变换动画
  assert.match(pet, /const seqOk = name => seqFrames\(name\)\.length >= 3;/);
  assert.match(pet, /if \(p === 'sleep'\) return actionSpec\('sleep'\) \|\| \{ img: 'sleep', base: true \};/);
  assert.match(pet, /if \(p === 'tired' && seqOk\('tired'\)\)/);
  assert.match(pet, /if \(lifted && p !== 'peek'\) \{ const s = actionSpec\('drag'\);/);
  assert.match(pet, /if \(walking && !lifted && p !== 'peek' && p !== 'sleep'\) \{ const s = actionSpec\('walk'\);/);
  // 开心：庆祝一次后停在开心图，不再额外跳两下
  assert.match(pet, /const cheerSeq = next === 'happy'[^\n]*actionSpec\('happy'\) : null;/);
  assert.match(pet, /if \(next === 'happy' && !cheerSeq && now\(\) >= quietEvolutionUntil\) hops\.push\(/);
  // 点一下挥手；有会话等批准时待机小动作演「思考冒泡」
  assert.match(pet, /seqOk\('wave'\)/);
  assert.match(pet, /if \(state\.waiting > 0 && seqOk\('think'\)\)/);
  // 往右走时翻过来，正面走的不翻
  assert.match(pet, /walking\.dir > 0 && state\.walkFaces !== 'front'/);
  // 三期新序列不预解码（一张 2000×2000 解码约 16 MB），第一次用到再解码
  assert.match(pet, /const EAGER_SEQ = new Set\(\['typing', 'idle-life', 'dock-right', 'stretch'\]\);/);
  // 拎起来时不再插演待机小动作
  assert.match(pet, /!walking && !lifted && !hugging && isBase\('idle'\)/);
});

test('发版刷新快照：镜像上的桌宠目录比程序里的旧，保留程序里的 1.3.0、不回退', async () => {
  const refresh = require('../scripts/refresh-bundled-manifests');
  const old = { schema: 1, version: '1.2.0', packs: [{ id: '05-rabbit', version: '1.1.0', file: '05-rabbit-1.1.0.json', bytes: 1, sha256: 'a'.repeat(64), name: '兔子' }] };
  const saved = { fetch: global.fetch, env: process.env.AI_HUB_RELEASE_MIRRORS };
  process.env.AI_HUB_RELEASE_MIRRORS = JSON.stringify(['https://mirror.example.invalid/']);
  global.fetch = async url => (String(url).endsWith('hub-update/hub-pet/catalog.json') ? new Response(JSON.stringify(old), { status: 200 }) : new Response('not found', { status: 404 }));
  try {
    const { changed, warnings } = await refresh.fetchBundledManifests();
    assert.ok(!changed.some(c => c.file === refresh.PET_FILE), '不改桌宠目录快照');
    assert.ok(warnings.some(w => /桌宠形象目录 1\.2\.0比程序里的快照旧/.test(w)), warnings.join(' | '));
  } finally {
    global.fetch = saved.fetch;
    if (saved.env === undefined) delete process.env.AI_HUB_RELEASE_MIRRORS; else process.env.AI_HUB_RELEASE_MIRRORS = saved.env;
  }
});

// 三期审查 P1-1：新序列（拎起、走路等）第一次用到时要等解码；解码期间松手、停步或拎起，
// 解完的那张不能再落地，否则桌宠会一直悬空挣扎或原地踏步。这里把 pet.js 里换画面的那段原样拿出来跑。
test('按需解码中松手 / 停步 / 拎起：在途的那张取消，不再盖上来', () => {
  const vm = require('node:vm');
  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'hub-pet', 'pet.js'), 'utf8');
  const begin = js.indexOf('  function urlOf(spec)');
  const end = js.indexOf('  function renderVisual(');
  assert.ok(begin > 0 && end > begin, '找到 pet.js 里换画面的那段');
  const make = () => {
    const pending = new Map();
    const ctx = {
      state: { role: '19-whale-maid', clipped: {} },
      ready: new Set(['img/idle.webp']),
      cel: { style: {}, classList: { toggle() {} } },
      asset: p => 'img/' + p + '.webp', sheetAsset: s => 'seq/' + s + '.webp',
      now: () => 0, wake() {},
      preload: url => new Promise(resolve => pending.set(url, () => { ctx.ready.add(url); resolve(); })),
      decodeDone: url => { const f = pending.get(url); pending.delete(url); f(); return new Promise(r => setImmediate(r)); },
    };
    const glue = '\n({ show, sheetNow, snap: () => ({ key: visual && visual.key, applyingKey }) })';
    const api = vm.runInNewContext("let visual = null, pendingSwap = null, applyToken = 0, applyingKey = '', headAnchor = null;\n" + js.slice(begin, end) + glue, ctx);
    return { ...api, decodeDone: ctx.decodeDone };
  };
  const idle = { img: 'idle', base: true };
  const drag = { sheet: 'drag', list: [{ f: 0 }, { f: 1 }, { f: 2 }], loop: true, base: true };
  const walk = { sheet: 'walk', list: [{ f: 0 }, { f: 1 }, { f: 2 }], loop: true, base: true };

  return (async () => {
    // 1. 拎起（拎起序列开始解码）→ 解完前松手：回到待机图，解完也不切成拎起
    let p = make();
    p.show(idle, { transition: 'cut' });
    p.show(drag, { transition: 'cut' });
    assert.equal(p.snap().key, 'img:idle');
    assert.ok(p.sheetNow('drag'), '解码中也算在演拎起，松手时要收回来');
    if (p.sheetNow('drag')) p.show(idle);
    await p.decodeDone('seq/drag.webp');
    assert.equal(p.snap().key, 'img:idle');
    assert.equal(p.snap().applyingKey, '');

    // 2. 走路序列解码中停步：同理
    p = make();
    p.show(idle, { transition: 'cut' });
    p.show(walk, { transition: 'cut' });
    if (p.sheetNow('walk')) p.show(idle, { transition: 'cut' });
    await p.decodeDone('seq/walk.webp');
    assert.equal(p.snap().key, 'img:idle');

    // 3. 走路序列解码中被拎起：最后落地的是拎起，不是走路
    p = make();
    p.show(idle, { transition: 'cut' });
    p.show(walk, { transition: 'cut' });
    p.show(drag, { transition: 'cut' });
    await p.decodeDone('seq/walk.webp');
    assert.equal(p.snap().key, 'img:idle', '走路那张作废');
    await p.decodeDone('seq/drag.webp');
    assert.match(p.snap().key, /^seq:drag:/);

    // 4. 正常拎住不放：解完照常切到拎起；同一张重复要不重复解码
    p = make();
    p.show(idle, { transition: 'cut' });
    p.show(drag, { transition: 'cut' });
    p.show(drag, { transition: 'cut' });
    await p.decodeDone('seq/drag.webp');
    assert.match(p.snap().key, /^seq:drag:/);
    assert.equal(p.snap().applyingKey, '');
  })();
});

// 三期审查 P2-2：老用户本地缓存的是旧目录（1.2.0），升级后程序自带快照是 1.3.0——一打开就按新目录列出新形象（大小、可下载），
// 不用先点「检查新形象」；本地缓存比快照新（以后镜像先升）时不回退；没缓存过的照旧等检查。
test('升级后本地缓存的形象目录比程序自带的旧：换成自带的新目录，不回退', () => {
  const snap = JSON.parse(fs.readFileSync(path.join(ROOT, 'core', 'hub-pet', 'catalog-snapshot.json'), 'utf8'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-p3-cat-'));
  try {
    const write = cat => { fs.mkdirSync(path.join(tmp, 'hub-pet'), { recursive: true }); fs.writeFileSync(path.join(tmp, 'hub-pet', 'catalog.json'), JSON.stringify(cat)); };
    const gemini = list => list.find(r => r.id === '25-gemini');
    // 旧缓存：1.2.0，还没有 Gemini
    write({ ...snap, version: '1.2.0', packs: snap.packs.filter(p => p.id !== '25-gemini') });
    let store = R.createRolePackStore({ assetsDir: ASSETS, dataDir: tmp, logger: { warn() {} } });
    assert.equal(gemini(store.listRoles()).available, true, '旧缓存升级后直接看到 Gemini 可下载');
    assert.ok(gemini(store.listRoles()).bytes > 0);
    // 缓存比快照新：保留缓存
    write({ ...snap, version: '9.0.0', packs: snap.packs.filter(p => p.id !== '25-gemini') });
    store = R.createRolePackStore({ assetsDir: ASSETS, dataDir: tmp, logger: { warn() {} } });
    assert.equal(gemini(store.listRoles()).available, false, '更新的缓存不被快照覆盖');
    // 没缓存：照旧等检查
    fs.rmSync(path.join(tmp, 'hub-pet', 'catalog.json'));
    store = R.createRolePackStore({ assetsDir: ASSETS, dataDir: tmp, logger: { warn() {} } });
    assert.equal(gemini(store.listRoles()).available, false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
