'use strict';
// 在装有托管 DSH 的测试机验证一个实际内源包。原运行时只读，所有用户目录和启动设置均在本次临时目录内。
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { managedDshRoot } = require('../../core/cli-tools/registry');
const { buildDshCliOptions } = require('../../core/dsh-cli-profile');

function setup(tools, dataDir, homeDir, info) {
  const inside = (parent, child) => {
    const p = path.relative(parent, child);
    return p && !path.isAbsolute(p) && !p.startsWith('..');
  };
  const clean = Object.create(null);
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(?:pathext|windir|systemroot|comspec|systemdrive|os|processor_architecture|number_of_processors)$/i.test(name)) clean[name] = value;
    else delete process.env[name];
  }
  const paths = { HOME: homeDir, USERPROFILE: homeDir, APPDATA: path.join(homeDir, 'roam'),
    LOCALAPPDATA: path.join(homeDir, 'local'), TEMP: path.join(homeDir, 'temp'), TMP: path.join(homeDir, 'temp'),
    CLAUDE_HUB_DATA_DIR: dataDir, CLAUDE_HUB_HOME_DIR: homeDir, DSH_HOME: path.join(homeDir, '.dsh'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config') };
  for (const dir of Object.values(paths)) fs.mkdirSync(dir, { recursive: true });
  const env = { ...clean, ...paths, AI_HUB_CLI_TOOLS_DIR: fs.realpathSync(tools),
    PATH: [path.dirname(process.execPath), path.join(clean.SystemRoot || clean.SYSTEMROOT || 'C:\\Windows', 'System32')].join(path.delimiter),
    CI: 'true', npm_config_offline: 'true' };
  Object.assign(process.env, env);
  const runtime = fs.realpathSync(managedDshRoot(env));
  assert(inside(env.AI_HUB_CLI_TOOLS_DIR, runtime));
  const modules = path.join(runtime, 'node_modules');
  const local = name => {
    const filename = fs.realpathSync(path.join(modules, name));
    assert(inside(runtime, filename));
    return filename;
  };
  const version = name => {
    const m = JSON.parse(fs.readFileSync(local(name + '/package.json'), 'utf8'));
    assert.equal(m.name, name);
    return m.version;
  };
  const plugin = '@deepseek-ai/dsh-skill-filesystem';
  const installed = version('@deepseek-ai/dsh') + '+tui.' + version('@deepseek-harness-tui/dsh-tui');
  assert.equal(installed, '0.2.1-rc.2+tui.0.16.1');
  assert.equal(version(plugin), '0.2.1-rc.2');
  info.version = installed;
  return async function verify(dest, remove, originalText, expectedName) {
    const dir = path.dirname(dest);
    const config = { acp: { nodePath: process.execPath, apiKey: 'offline-configuration-placeholder',
      providers: { 'deepseek-acp': { cliRoot: runtime, model: 'deepseek-v4-flash' } } } };
    let cfg;
    const entry = local('@deepseek-ai/dsh/lib/bin.js');
    for (const card of [false, true]) {
      const key = card ? 'acp' : 'hub-cli';
      info.stage = key;
      const { launch } = buildDshCliOptions('deepseek-acp', { id: 'skill-' + key, cwd: homeDir, dshCardAcp: card }, config, dataDir, env);
      const link = path.join(launch.env.DSH_HOME, 'profiles', 'hub-cli', 'node_modules');
      try {
        const args = launch.args.map(a => /dsh-cli-launch\.mjs$/i.test(a) ? launch.env.AI_HUB_DSH_CLI_ENTRY : a);
        assert(args.includes('--patch') && args.includes('--profile') && args.some(a => path.isAbsolute(a) && !path.relative(entry, a)));
        const filename = args[args.indexOf('--patch') + 1];
        assert(inside(dataDir, filename) && inside(dataDir, launch.env.DSH_HOME));
        assert.equal(args[args.indexOf('--profile') + 1], key);
        const added = JSON.parse(fs.readFileSync(filename, 'utf8')).flatMap(p => p.insert || []).find(p => p.name === plugin);
        assert(added?.id === 'hub-market-skills' && added.config.includeDefaultRoots === false);
        assert.deepEqual(added.config.customSkillDirs, [dir]);
        if (cfg) assert.deepEqual(added.config, cfg);
        cfg = added.config;
        info[key] = { overlay: true };
        const child = spawnSync(launch.command, args.concat('--dump-config'), {
          cwd: homeDir, env: launch.env, windowsHide: true, timeout: 45000, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024,
        });
        const text = String(child.stdout || '').replace(/\\+/g, '/').toLowerCase();
        const loaded = text.includes('hub-market-skills') && text.includes('customskilldirs')
          && text.includes(dir.replace(/\\/g, '/').toLowerCase());
        Object.assign(info[key], { loaded, exit: child.status });
        if (child.status !== 0) info[key].issue = (String(child.stderr || '') + text).match(/MODULE_NOT_FOUND|ENOENT|EACCES|SyntaxError|RangeError|TypeError|ERR_\w+|unknown option/i)?.[0] || 'overlay';
      } finally {
        if (!card) {
          assert(inside(dataDir, link) && fs.lstatSync(link).isSymbolicLink() && !path.relative(fs.realpathSync(link), modules));
          fs.unlinkSync(link);
          assert(!fs.existsSync(link) && fs.existsSync(entry));
        }
      }
    }
    info.stage = 'provider';
    const { FileSystemSkillProvider } = await import(pathToFileURL(local(plugin + '/lib/index.js')).href);
    const controller = new AbortController(), options = { signal: controller.signal };
    const means = message => {
      const text = String(message || '');
      const forms = ['invalid skill name', 'frontmatter requires', 'missing YAML', 'invalid YAML',
        'invalid invocation', 'failed to', 'skill root', 'cannot read', 'not a function', 'ENOENT', 'EACCES'];
      return forms.find(hint => text.toLowerCase().includes(hint.toLowerCase())) || 'other';
    };
    let section = 'actual';
    const ctx = { inject() {}, get() {}, logger: { warn(message) {
      info.warnings = (info.warnings || 0) + 1;
      if (info.warnings < 9) (info.causes ||= []).push([section, means(message)]);
    } } };
    const probe = async (id, text) => {
      section = id;
      const parent = path.join(dataDir, 'control', id);
      const folder = path.join(parent, id);
      fs.mkdirSync(folder, { recursive: true });
      const filename = path.join(folder, 'SKILL.md');
      fs.writeFileSync(filename, text, { flag: 'wx' });
      const testProvider = new FileSystemSkillProvider(ctx, { ...options, invalidate() {} },
        { ...cfg, watch: false, customSkillDirs: [parent] });
      try {
        const scan = await testProvider.list(options);
        const items = Array.isArray(scan) ? scan : scan.candidates;
        const hit = items.find(x => x.locator?.path && !path.relative(x.locator.path, filename));
        const body = hit && await testProvider.get(hit, options);
        return { count: items.length, found: !!hit, expectedName: hit?.name === id,
          body: !!body?.content && text.replace(/\r\n/g, '\n').trim().endsWith(body.content.replace(/\r\n/g, '\n').trim()) };
      } finally {
        await testProvider.dispose();
        section = 'actual';
      }
    };
    const provider = new FileSystemSkillProvider(ctx, { ...options, invalidate() {} }, { ...cfg, watch: false });
    const file = path.join(dest, 'SKILL.md');
    const locate = async () => {
      const rows = await provider.list(options);
      const items = Array.isArray(rows) ? rows : rows.candidates;
      (info.scans ||= []).push(items.length);
      return items.find(c => c.locator?.path && !path.relative(c.locator.path, file));
    };
    try {
      info.stage = 'list';
      const item = await locate();
      info.discovered = !!item?.name && item.source === 'custom';
      info.nameMatchesDir = item?.name === path.basename(dest);
      if (expectedName) assert(item?.name === expectedName);
      if (!info.discovered || process.argv.includes('--compare-dsh')) {
        info.stage = 'control';
        const { isSkillName } = await import(pathToFileURL(local('@deepseek-ai/dsh-skill/lib/index.js')).href);
        const text = originalText || fs.readFileSync(file, 'utf8');
        const name = require('../../core/skill-plaza/rules').parseFrontmatter(text).fm.name || '';
        const tests = ['abc', 'A', 'a_b', 'a.b', 'a--b', '0-x', '-abc', 'abc-', 'a'.repeat(64),
          'b'.repeat(65), 'c'.repeat(128), '技能', 'two words', 'a/b', '@a/x', 'x:2'];
        info.names = { valid: isSkillName(name), dir: isSkillName(path.basename(dest)), length: name.length,
          upper: /[A-Z]/.test(name), space: /\s/.test(name), dot: name.includes('.'), under: name.includes('_'),
          flags: tests.map(v => Number(isSkillName(v))).join('') };
        const original = fs.readFileSync(path.join(__dirname, '../../core/codeagent-skills/find-skill/SKILL.md'), 'utf8');
        info.reference = await probe('find-skill', original);
        info.unmodified = await probe('original-sample', text);
        const title = 'sample-skill';
        const converted = text.replace(/^name:[^\r\n]*/m, 'name: ' + title);
        if (converted !== text) info.alternate = await probe(title, converted);
        if (expectedName) {
          assert(!info.names.valid && !info.unmodified.found && info.unmodified.count === 0);
          assert(info.alternate?.found && info.alternate?.body && info.reference?.found);
          assert(!info.causes?.some(([key]) => key === 'actual'));
        }
        info.stage = 'list';
      }
      assert(info.discovered);
      info.stage = 'read';
      const skill = await provider.get(item, options);
      const norm = t => String(t || '').replace(/\r\n/g, '\n').trim();
      const body = norm(fs.readFileSync(file, 'utf8')).replace(/^---\n[\s\S]*?\n---\n/, '').trim();
      info.bodyMatched = body.length > 0 && skill.name === item.name && norm(skill.content) === body;
      assert(info.bodyMatched);
      info.stage = 'remove';
      await remove();
      info.rescanClear = !(await locate());
      assert(info.rescanClear && fs.existsSync(entry));
    } finally {
      controller.abort();
      await provider.dispose();
    }
    info.stage = 'config';
    for (const name of ['hub-cli', 'acp']) assert(info[name].loaded && info[name].exit === 0);
    info.stage = 'done';
  };
}
module.exports = { setup };
