'use strict';

// 仅在副本核对后、删除原件前调用。位置由主进程决定，界面不能指定命令或参数。
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { validateCatalog } = require('./catalog');
const { checkParents } = require('./move-inventory');
const { runVersion, retryBusy } = require('./installer');

async function entryFile(dir, rel) {
  const file = path.resolve(dir, rel);
  if (!file.startsWith(path.resolve(dir) + path.sep)) throw Error('工具入口不在新目录中');
  await checkParents(path.dirname(file));
  const st = await fs.lstat(file);
  if (!st.isFile() || st.nlink !== 1 || !st.size) throw Error('工具入口损坏或经过链接');
  return file;
}

async function command(item, dir, node) {
  const raw = await fs.readFile(path.join(__dirname, 'catalog-snapshot.json'), 'utf8');
  const { components } = validateCatalog(raw.replace(/^\uFEFF/, ''));
  const install = components.find(c => c.id === item.id)?.install;
  if (!install || !isDeepStrictEqual(install.versionArgs, ['--version']) ||
      item.record.bin !== install.bin || !isDeepStrictEqual(item.record.pathDirs, install.pathDirs)) {
    throw Error('工具入口与随附清单不一致，保留原工具');
  }
  const checks = [];
  for (const rel of install.check || []) checks.push(await entryFile(dir, rel));
  if (install.bin) return { file: await entryFile(dir, install.bin), args: install.versionArgs, checks };
  // Node 来自启动会话时的定位器，不从 installed.json 或界面读取可执行命令。
  if (!['dsh', 'pi', 'qwen', 'zcode'].includes(item.id) || !checks[0]?.endsWith('.js') ||
      !node || !path.isAbsolute(node)) throw Error('找不到能试运行该工具的 Node.js，保留原工具');
  return { file: node, args: [checks[0], '--version'], checks };
}

async function probeTool(item, dir, { node, signal, run = runVersion } = {}) {
  signal?.throwIfAborted();
  const { file, args, checks } = await command(item, dir, node);
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-tool-check-'));
  try {
    const env = {
      HOME: home, USERPROFILE: home, TEMP: home, TMP: home,
      APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
      XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'),
      CI: '1', NO_UPDATE_NOTIFIER: '1', PYTHONDONTWRITEBYTECODE: '1',
    };
    for (const k of ['SystemRoot', 'SystemDrive', 'WINDIR', 'ComSpec', 'PATHEXT']) {
      if (process.env[k]) env[k] = process.env[k];
    }
    env.PATH = [path.dirname(file), ...(env.SystemRoot ? [path.join(env.SystemRoot, 'System32')] : [])].join(path.delimiter);
    for (const k of ['APPDATA', 'LOCALAPPDATA', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) await fs.mkdir(env[k]);
    const opts = { env, cwd: home, signal, timeoutMs: 30000 };
    signal?.throwIfAborted();
    await retryBusy(() => run(file, args, opts), { signal });
    signal?.throwIfAborted();
    if (item.id === 'hermes') {
      // Python 能启动还不够。只编译入口，不执行会触发登录或网络请求的业务代码。
      const adapter = checks.find(p => p.endsWith(path.join('acp_adapter', '__main__.py')));
      if (!adapter) throw Error('缺少 Hermes 入口');
      await run(file, ['-I', '-S', '-B', '-c',
        'import sys; p=sys.argv[1]; compile(open(p,"rb").read(),p,"exec")', adapter], opts);
      signal?.throwIfAborted();
    }
  } finally {
    await fs.rm(home, { recursive: true, maxRetries: 3, force: true });
  }
}

module.exports = { probeTool };
