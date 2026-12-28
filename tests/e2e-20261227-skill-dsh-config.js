'use strict';
// 用正式 DSH 组件核对目录、扫描、读取和移除。临时主目录，无登录、无模型、无个人配置。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const result = { stage: 'preflight' };
const temp = fs.realpathSync(os.tmpdir());
const root = fs.mkdtempSync(path.join(temp, 'hubh-dsh-'));
const inside = value => {
  const rel = path.relative(root, path.resolve(value));
  return rel && !path.isAbsolute(rel) && !rel.startsWith('..');
};
async function main() {
  const components = path.resolve(process.argv[2]);
  const index = JSON.parse(fs.readFileSync(path.join(components, 'components.json'), 'utf8'));
  const meta = index.components.find(c => c.id === 'dsh');
  const asset = meta.files[0];
  assert(meta && /^[a-z0-9.+-]+$/i.test(meta.version));
  assert(/^[a-z0-9.+-]+\.tgz$/i.test(asset.name));
  const file = path.join(components, 'dsh', meta.version, asset.name);
  result.version = meta.version;
  assert.equal(fs.statSync(file).size, asset.bytes);
  const h = crypto.createHash('sha256');
  for await (const bytes of fs.createReadStream(file)) h.update(bytes);
  result.hash = h.digest('hex') === asset.sha256;
  assert(result.hash);
  const homeDir = path.join(root, 'user'), dataDir = path.join(root, 'app');
  const paths = { HOME: homeDir, USERPROFILE: homeDir, TEMP: path.join(root, 'temp'), TMP: path.join(root, 'temp'),
    APPDATA: path.join(root, 'roaming'), LOCALAPPDATA: path.join(root, 'local'), CLAUDE_HUB_DATA_DIR: dataDir,
    CLAUDE_HUB_HOME_DIR: homeDir, AI_HUB_CLI_TOOLS_DIR: path.join(dataDir, 'tools'),
    DSH_HOME: path.join(homeDir, '.dsh'), XDG_CONFIG_HOME: path.join(homeDir, '.config') };
  for (const dir of Object.values(paths)) { assert(inside(dir)); fs.mkdirSync(dir, { recursive: true }); }
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(?:pathext|windir|systemroot|comspec|systemdrive|os|processor_architecture|number_of_processors)$/i.test(k)) clean[k] = v;
    else delete process.env[k];
  }
  const env = { ...clean, ...paths, PATH: [path.dirname(process.execPath), path.join(clean.SystemRoot || clean.SYSTEMROOT || 'C:\\Windows', 'System32')].join(path.delimiter), CI: 'true' };
  Object.assign(process.env, env);
  const tools = paths.AI_HUB_CLI_TOOLS_DIR;
  const rel = path.join('dsh', meta.version), runtime = path.join(tools, rel);
  result.stage = 'extract';
  fs.mkdirSync(runtime, { recursive: true });
  await require('../core/cli-tools/tar').extractTgz(file, runtime, { strip: meta.install.strip || '' });
  for (const entry of meta.install.check) assert(fs.existsSync(path.join(runtime, entry)));
  const registry = require('../core/cli-tools/registry');
  registry.writeInstalled(tools, { tools: { dsh: { version: meta.version, dir: rel, pathDirs: [] } } });
  const { SkillPlazaService } = require('../core/skill-plaza/service');
  const { invoke } = require('../core/skill-plaza/agent');
  const source = path.join(homeDir, '.config/weclaw/opencode/skills/company-team');
  fs.mkdirSync(source, { recursive: true });
  const bundled = require('../core/codeagent-bundled-skills').BUNDLE_FILE;
  fs.copyFileSync(bundled, path.join(source, 'SKILL.md'));
  const service = new SkillPlazaService({ dataDir, homeDir, findInstall: () => false,
    locateInstall: async () => ({}), inline: true, log() {}, compatEnv: {}, expertsReader: { listCodeAgentExperts: () => ({ items: [] }) } });
  result.stage = 'detect';
  const target = service.targets().find(x => x.id === 'dsh');
  result.present = !!target?.present;
  assert(target?.present && inside(target.dir));
  result.stage = 'find';
  const req = { sid: 'catalog-test', kind: 'codeagent', check() {} };
  const find = () => invoke(service, { ...req, action: 'skill-find', args: { query: '给 DSH 安装员工助手的 company-team 技能' } });
  const first = await find();
  assert.equal(first.target, 'dsh');
  assert(first.results[0]?.ticket);
  result.stage = 'write';
  const written = await invoke(service, { ...req, action: 'skill-install', args: { ticket: first.results[0].ticket } });
  const dest = path.join(target.dir, written.entry);
  assert(inside(dest) && written.status === 'written' && written.target === 'dsh');
  assert((await find()).results[0]?.installed);
  assert(fs.statSync(path.join(dest, 'SKILL.md')).size > 0);
  assert.equal(written.entry, 'weclaw-company-team');
  result.written = true;
  result.stage = 'profile';
  const profile = require('../core/dsh-cli-profile');
  const config = { acp: { nodePath: process.execPath, apiKey: 'offline-configuration-placeholder',
    providers: { 'deepseek-acp': { cliRoot: runtime, model: 'deepseek-v4-flash' } } } };
  const { launch } = profile.buildDshCliOptions('deepseek-acp', { id: 'skill-check', cwd: homeDir }, config, dataDir, env);
  const args = launch.args.map(a => /dsh-cli-launch\.mjs$/i.test(a) ? launch.env.AI_HUB_DSH_CLI_ENTRY : a).concat(['--dump-config']);
  assert(inside(launch.env.DSH_HOME) && args.includes('--patch'));
  const fname = args[args.indexOf('--patch') + 1];
  assert(inside(fname));
  const patch = JSON.parse(fs.readFileSync(fname, 'utf8'));
  result.patched = patch.some(row => row.id === 'skill-filesystem' && row.config.customSkillDirs?.includes(target.dir));
  assert(result.patched);
  result.stage = 'dump';
  const answer = spawnSync(launch.command, args, { cwd: homeDir, env: launch.env, windowsHide: true,
    timeout: 90000, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  result.exit = answer.status;
  const output = String(answer.stdout || '').replace(/\\+/g, '/').toLowerCase();
  result.loaded = output.includes('skill-filesystem') && output.includes(target.dir.replace(/\\/g, '/').toLowerCase());
  // --dump-config 输出的是合并后的插件配置。包名来自此次命令实际选择的 profile。
  const selected = args[args.indexOf('--profile') + 1];
  assert.equal(selected, 'hub-cli');
  const profilePath = path.join(launch.env.DSH_HOME, 'profiles', selected);
  const manifest = JSON.parse(fs.readFileSync(path.join(profilePath, 'package.json'), 'utf8'));
  const names = manifest.dsh.profile.bundles;
  const readManifest = moduleName => {
    const location = path.join(profilePath, 'node_modules', moduleName, 'package.json');
    assert(inside(fs.realpathSync(location)));
    const pkg = JSON.parse(fs.readFileSync(location, 'utf8'));
    assert.equal(pkg.name, moduleName);
    return pkg;
  };
  const versions = names.map(n => readManifest(n).version);
  result.configMarkers = { base: output.includes('dsh-base'), tui: output.includes('dsh-tui'),
    root: output.includes('customskilldirs'), provider: output.includes('skill-filesystem') };
  result.bundles = names[0] === '@deepseek-ai/dsh-base' && names[1]?.endsWith('/dsh-tui')
    && versions[0] + '+tui.' + versions[1] === result.version;
  result.loaded = result.loaded && result.configMarkers.root;
  result.versions = versions;
  const plugin = path.join(runtime, 'node_modules/@deepseek-ai/dsh-skill-filesystem');
  result.skillVersion = JSON.parse(fs.readFileSync(path.join(plugin, 'package.json'), 'utf8')).version;
  const at = output.lastIndexOf('customskilldirs');
  if (at >= 0) {
    const context = output.slice(Math.max(at - 230, 0), at);
    result.providerDisabled = /disabled['"]?\s*:\s*true/.test(context);
    result.providerEnabled = !result.providerDisabled && context.includes('skill-filesystem');
  }
  if (answer.status === 0 && result.bundles && result.loaded && !result.providerDisabled) {
    result.stage = 'provider';
    // 只询问帮助与缺少操作参数时的提示，不传包名或安装动作，避免调用包管理器。
    const cli = path.join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
    assert(inside(fs.realpathSync(cli)));
    const probe = args => {
      const ret = spawnSync(process.execPath, [cli, 'plugin', ...args], {
        cwd: homeDir, env, windowsHide: true, timeout: 60000, encoding: 'utf8', maxBuffer: 1024 * 1024,
      });
      return { code: ret.status, text: String(ret.stdout || '') + String(ret.stderr || '') };
    };
    const help = probe(['--help']);
    const desktop = probe(['--profile', 'desktop']);
    const tui = probe(['--profile', 'tui']);
    result.pluginProfiles = {
      help: help.code === 0 && /--profile/.test(help.text) && /pnpm/i.test(help.text),
      desktop: desktop.code, desktopRejected: !!desktop.code && /desktop|electron/i.test(desktop.text) && !/needs pnpm arguments/.test(desktop.text),
      tui: tui.code, tuiRecognized: !!tui.code && /needs pnpm arguments/.test(tui.text),
    };
    const moduleFile = path.join(plugin, 'lib/index.js');
    assert(inside(fs.realpathSync(moduleFile)));
    const { FileSystemSkillProvider } = await import(require('node:url').pathToFileURL(moduleFile).href);
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const cfg = patch.find(row => row.id === 'skill-filesystem').config;
    assert(cfg.customSkillDirs.includes(target.dir));
    let warnings = 0;
    const ctx = { inject() {}, get() {}, logger: { warn() { warnings++; } } };
    // 使用发行包原有的本机文件读写适配器。隔离监听器与其他默认搜索路径，不调用模型或执行技能。
    const provider = new FileSystemSkillProvider(ctx, { ...options, invalidate() {} },
      { ...cfg, watch: false, includeDefaultRoots: false, customSkillDirs: [target.dir] });
    const locate = async () => {
      const scan = await provider.list(options);
      const candidates = Array.isArray(scan) ? scan : scan.candidates;
      result.scanCount = candidates.length;
      return candidates.find(row => !path.relative(path.resolve(row.locator.path), path.join(dest, 'SKILL.md')));
    };
    try {
      result.stage = 'list';
      const item = await locate();
      result.discovered = item?.name === 'weclaw-company-team' && item.source === 'custom';
      result.pathMatched = !!item;
      assert(result.discovered);
      result.stage = 'read';
      const full = await provider.get(item, options);
      const normalize = t => String(t || '').replace(/\r\n/g, '\n').trim();
      const sourceBody = normalize(fs.readFileSync(bundled, 'utf8')).replace(/^---\n[\s\S]*?\n---\n/, '').trim();
      const entryBody = normalize(fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8')).replace(/^---\n[\s\S]*?\n---\n/, '').trim();
      result.bodyMatched = full?.name === 'weclaw-company-team' && sourceBody.length > 0 && sourceBody === normalize(full.content);
      result.entryMatched = entryBody.length > 0 && entryBody === normalize(full?.content);
      assert(result.entryMatched);
      assert(result.bodyMatched);
      result.stage = 'rescan';
      await service.remove({ id: 'weclaw:company-team', targets: ['dsh'] });
      result.removed = !fs.existsSync(dest);
      result.rescanClear = !(await locate());
      assert(result.removed && result.rescanClear);
    } finally {
      controller.abort();
      await provider.dispose();
      result.warnings = warnings;
    }
  } else {
    result.failureClass = (String(answer.stderr || '') + ' ' + output).match(/MODULE_NOT_FOUND|ENOENT|EACCES|SyntaxError|RangeError|TypeError|ERR_\w+/i)?.[0] || 'overlay';
    throw Error('dump');
  }
  result.stage = 'done';
}
main().catch(error => {
  result.error = error.code || error.name;
  result.line = String(error.stack).match(/skill-dsh-config\.js:(\d+)/)?.[1];
  process.exitCode = 1;
}).finally(() => {
  try {
    assert(path.dirname(root) === temp && path.basename(root).startsWith('hubh-dsh-') && fs.realpathSync(root) === root);
    fs.rmSync(root, { recursive: true, maxRetries: 4, retryDelay: 500 });
    result.cleaned = !fs.existsSync(root);
  } catch { result.cleaned = false; process.exitCode = 1; }
  console.log(JSON.stringify(result));
});
