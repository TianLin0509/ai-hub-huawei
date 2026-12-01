'use strict';
// 「Hub 工作文件根目录」扩到搜索索引、聊天记录 md、粘贴图片（2026-12-01，降 C 盘占用）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const roots = require('../core/work-file-root');
const dataDir = require('../core/data-dir');

test.afterEach(() => roots.configure());

function withDataDir(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-relocated-data-'));
  const saved = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = path.join(tmp, 'data');
  t.after(() => {
    if (saved === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = saved;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return tmp;
}

test('未设根目录：索引、聊天记录、粘贴图片逐字沿用数据目录旧路径', t => {
  const tmp = withDataDir(t);
  roots.configure();
  const data = path.join(tmp, 'data');
  assert.equal(dataDir.getHubSearchCacheDir(), path.join(data, 'cache'));
  assert.equal(dataDir.getHubTranscriptDir(), path.join(data, 'transcripts'));
  assert.equal(dataDir.getHubImageDir(), path.join(data, 'images'));
});

test('设了根目录：三类新数据放到根目录下，首建标记跟索引同目录', t => {
  const tmp = withDataDir(t);
  const root = path.join(tmp, 'D-drive', 'HubFiles');
  roots.configure(root);
  assert.equal(dataDir.getHubSearchCacheDir(), path.join(root, 'cache'));
  assert.equal(dataDir.getHubTranscriptDir(), path.join(root, 'transcripts'));
  assert.equal(dataDir.getHubImageDir(), path.join(root, 'images'));
  // main.js 用索引目录的上一级作首建标记的 base：标记必须落在新索引旁边，换盘后第一次重建仍等电脑空闲。
  const firstBuild = require('../core/session-search-first-build');
  const base = path.dirname(dataDir.getHubSearchCacheDir());
  assert.equal(path.dirname(firstBuild.markerPath(base)), dataDir.getHubSearchCacheDir());
  assert.equal(firstBuild.firstBuildDone(base), false, '旧数据目录里的标记不算新位置建好了');
});

test('搬到根目录的图片和聊天记录仍可被手机等读取，索引缓存不对外开放', t => {
  const tmp = withDataDir(t);
  const root = path.join(tmp, 'root');
  roots.configure(root);
  const trusted = require('../core/storage-roots').trustedFileRoots({ dataDir: path.join(tmp, 'data'), env: {}, home: path.join(tmp, 'home') })
    .map(p => p.toLowerCase());
  assert.ok(trusted.includes(path.join(root, 'images').toLowerCase()));
  assert.ok(trusted.includes(path.join(root, 'transcripts').toLowerCase()));
  assert.ok(!trusted.includes(path.join(root, 'cache').toLowerCase()));
  assert.ok(!trusted.includes(root.toLowerCase()), '不信任整个根目录');
});

test('新位置的粘贴图片跟原 images 目录一样算产物，换过的旧根也认', t => {
  const tmp = withDataDir(t);
  const { hasDeliverySignal } = require('../core/completion-artifacts');
  const first = path.join(tmp, 'first'), second = path.join(tmp, 'second');
  roots.configure(second, [first]);
  const candidate = { start: 0 };
  assert.equal(hasDeliverySignal('', candidate, path.join(second, 'images', 'a.png')), true);
  assert.equal(hasDeliverySignal('', candidate, path.join(first, 'images', 'b.png')), true);
  assert.equal(hasDeliverySignal('', candidate, path.join(second, 'images-lookalike', 'c.png')), false);
  assert.equal(hasDeliverySignal('', candidate, path.join(second, 'cache', 'd.png')), false);
});

test('main.js 在建搜索索引服务和取图片目录之前就定好根目录', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  // 拼出来比对，免得公开版引用检查把字符串当成真实 require。
  const CALL = ['req', "uire('./core/", "work-file-root').configureAtStartup("].join('');
  const configure = src.indexOf(CALL);
  assert.ok(configure > 0, '启动时要配置根目录');
  assert.equal(src.indexOf(CALL, configure + 1), -1, '只配置一次');
  for (const marker of ['new SessionSearchService(', 'getHubImageDir()', 'getHubSearchCacheDir()']) {
    const at = src.indexOf(marker);
    assert.ok(at > configure, `${marker} 必须在 configureAtStartup 之后`);
  }
  assert.ok(!/path\.join\(getHubDataDir\(\), 'images'\)/.test(src), '粘贴图片目录走 getHubImageDir');
  assert.ok(!/path\.join\(getHubDataDir\(\), 'cache', 'session-search/.test(src), '索引目录走 getHubSearchCacheDir');
});

test('助理的历史检索读「昨日之我」索引的实际位置（独立审查发现：曾固定读数据目录 cache）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const at = src.indexOf('historyDatabasePath:');
  const ret = src.indexOf("return path.join(searchCacheDir, 'session-search-v3.sqlite')", at);
  assert.ok(at > 0 && ret > at && ret - at < 800, '正常运行时传入根目录下的索引文件');
});

test('侧栏预览认得新位置的粘贴图片路径，普通项目里的 images 不误删', () => {
  const { HUB_IMG_PATH_RE } = require('../renderer/path-candidates');
  const strip = text => text.replace(HUB_IMG_PATH_RE, ' ').replace(/\s+/g, ' ').trim();
  assert.equal(strip('看图 D:\\HubFiles\\images\\20261201123456-a1b2c3.png 好'), '看图 好');
  assert.equal(strip('C:\\Users\\u\\.ai-hub-community\\images\\any.png'), '');
  assert.equal(strip('D:\\proj\\images\\logo.png'), 'D:\\proj\\images\\logo.png');
  // 审查 P1：网址里的 /images/<时间>-<hex>.png 不能被当成本地粘贴图片吞掉；一段话里只去掉路径本身。
  const url = '见 https://cdn.example.com/images/20261201123456-a1b2c3.png 这张';
  assert.equal(strip(url), url);
  assert.equal(strip('前文 E:\\a b\\x D:\\Hub\\images\\20261201123456-a1b2c3.png 后文'), '前文 E:\\a b\\x 后文');
  assert.equal(strip('对比E:\\foo\\bar.txt、D:\\Hub\\images\\20261201123456-a1b2c3.png请看'), '对比E:\\foo\\bar.txt、 请看');
});

test('搬到根目录的聊天记录与索引不当产物外发；粘贴图片仍可当产物', t => {
  const tmp = withDataDir(t);
  const root = path.join(tmp, 'root');
  roots.configure(root);
  const { isSensitiveArtifactPath } = require('../core/completion-artifacts');
  assert.equal(isSensitiveArtifactPath(path.join(root, 'transcripts', 'abc.md')), true);
  assert.equal(isSensitiveArtifactPath(path.join(root, 'cache', 'x.html')), true);
  assert.equal(isSensitiveArtifactPath(path.join(root, 'images', '20261201123456-a1b2c3.png')), false);
  assert.equal(isSensitiveArtifactPath(path.join(root, 'artifacts', 'report.html')), false);
});

test('索引所在盘不在时不起搜索子进程（不反复崩溃重启），报一句人话', t => {
  const tmp = withDataDir(t);
  const blocker = path.join(tmp, 'not-a-dir');
  fs.writeFileSync(blocker, 'file');
  const { SessionSearchService } = require('../core/session-search-service');
  let forks = 0;
  const svc = new SessionSearchService({ cachePath: path.join(blocker, 'cache', 'session-search-v2.json'), fork: () => { forks += 1; throw new Error('should not fork'); } });
  t.after(() => { try { svc.close?.(); } catch {} });
  assert.throws(() => svc._ensureChild(), /历史索引所在目录暂时不可用/);
  assert.equal(forks, 0);
});

test('运行中拔盘：常驻子进程也不收写请求，后台同步不再每 10 秒重试、只记一次日志', async t => {
  const tmp = withDataDir(t);
  const blocker = path.join(tmp, 'gone');
  fs.writeFileSync(blocker, 'file');
  const { SessionSearchService } = require('../core/session-search-service');
  const svc = new SessionSearchService({ cachePath: path.join(blocker, 'cache', 'session-search-v2.json'), syncMinIntervalMs: 0,
    fork: () => { throw new Error('should not fork'); } });
  t.after(() => { try { svc.close?.(); } catch {} });
  svc._child = { send() { throw new Error('常驻子进程不该收到写请求'); }, on() {}, once() {}, kill() {} };
  await assert.rejects(svc._request('refresh', {}), err => err.code === 'INDEX_DIR_UNAVAILABLE');
  svc._child = null;
  const warns = [];
  t.mock.method(console, 'warn', (...a) => warns.push(a.join(' ')));
  let snapshots = 0;
  for (let i = 0; i < 3; i += 1) {
    svc._queuedSnapshot = () => { snapshots += 1; return {}; };
    await svc._flushRefreshQueue();
    assert.equal(svc._queuedSnapshot, null, '盘不在时不回填队列');
  }
  assert.equal(snapshots, 3);
  assert.equal(warns.filter(w => /background sync failed/.test(w)).length, 1, '连续失败只记一次');
});

test('Claude 附加目录：聊天记录目录建不出来（盘不在）就不加，免得 --add-dir 指向不存在的目录', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  const at = src.indexOf('function claudeNativeAddDirs(');
  assert.ok(at > 0 && /if \(!fs\.existsSync\(dir\)\) continue;/.test(src.slice(at, at + 1200)));
});

test('搜索子进程经环境变量认得同一个根目录（只显式传给子进程）', t => {
  withDataDir(t);
  const root = path.join(os.tmpdir(), 'hub-child-root-x');
  roots.configure(root, [path.join(os.tmpdir(), 'hub-old-root-x')]);
  const state = roots.stateForChild();
  roots.configure();
  assert.equal(roots.current(), '');
  assert.equal(roots.adoptFromEnv({ [roots.STATE_ENV]: state }), true);
  assert.equal(roots.current(), path.resolve(root));
  assert.deepEqual(roots.previousDirectories('images', null), [path.join(os.tmpdir(), 'hub-old-root-x', 'images')]);
  assert.equal(roots.adoptFromEnv({}), false, '没带就不动');
  assert.equal(process.env[roots.STATE_ENV], undefined, '不写进全局环境');
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-search-child.js'), 'utf8');
  assert.match(src, /adoptFromEnv\(\)/);
});
