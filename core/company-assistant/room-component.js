'use strict';
// Reuse the secretary's signed shell and code-update contract. No new booking engine.
const fs = require('node:fs'), path = require('node:path');
const crypto = require('node:crypto'), { execFile, spawn } = require('node:child_process');
const BUNDLE = path.join(__dirname, 'room-component');
const PUBLIC_KEY = crypto.createPublicKey({ key: Buffer.from('302a300506032b6570032100484b4c7e2085c284d6a569b95c8defd152dec09a2f3015a9be18c5df8ec2bed4', 'hex'), format: 'der', type: 'spki' });
const ordered = value => Array.isArray(value) ? value.map(ordered) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(k => [k, ordered(value[k])])) : value;
const version = v => String(v).split('.').map(Number).reduce((n, v) => n * 1000 + v, 0);
// 验签结果按清单原文记住（2026-11-25 R40b）：同一份字节验签结果必然相同，15 秒巡检和会议室页每 3 秒的状态读取不再每次都做 Ed25519。
// 文件内容一变（升级、被改）就按新原文重新验签；只记验过的，失败的不记。
const verifiedManifests = new Map();
function manifest(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const hit = verifiedManifests.get(file);
  if (hit && hit.raw === raw) return JSON.parse(raw);
  const m = JSON.parse(raw), { signature, ...body } = m;
  if (m.app !== 'mishu-terminator' || !/^\d+\.\d+\.\d+$/.test(m.version)
      || !crypto.verify(null, Buffer.from(JSON.stringify(ordered(body)), 'utf8'), PUBLIC_KEY, Buffer.from(signature || '', 'hex'))) throw new Error('秘书组件签名不正确，未安装');
  for (const a of [m.code, m.exe].filter(Boolean)) {
    if (!/^[A-Za-z0-9_.-]+$/.test(a.file) || !Number.isSafeInteger(a.size) || a.size < 1 || !/^[a-f0-9]{64}$/.test(a.sha256)) throw new Error('秘书组件清单格式不正确');
  }
  verifiedManifests.set(file, { raw });
  return m;
}
function verified(file, asset) {
  return fs.existsSync(file) && fs.statSync(file).size === asset.size
    && crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') === asset.sha256;
}
const exec = (file, args, options = {}) => new Promise((resolve, reject) => {
  execFile(file, args, { windowsHide: true, timeout: 10000, encoding: 'utf8', maxBuffer: 1024 * 1024, ...options }, (error, stdout) => error ? reject(error) : resolve(stdout));
});
// The version probe of a PyInstaller one-file exe is a bootloader plus an inner
// Python process; a cold start on a busy office PC can take well over 10 s.
const PROBE_TIMEOUT_MS = 120000;
const NEED_CONNECT = '请先在左侧「会议室」里接通';
const RUNTIME_MISSING = '会议室组件还没下载到这台电脑；请在左侧「会议室」里点「下载会议室组件」，不需要另装秘书终结者';
// Ends only the process tree this module started (by PID), never by name.
function killTree(child) {
  return new Promise(resolve => {
    if (!child?.pid || child.exitCode != null) { resolve(); return; }
    if (process.platform !== 'win32') { try { child.kill('SIGKILL'); } catch {} resolve(); return; }
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', e => { console.warn('[company-assistant] 结束秘书检测进程树失败', e.message); try { child.kill(); } catch {} resolve(); });
    killer.on('close', () => resolve());
  });
}
// Replace only a stopped helper that Hub itself launched. The standalone secretary and any active browser job remain untouched.
// 认 Hub 拉起的组件：程序路径和本次组件是同一个文件（取真实路径比），或命令行带 --hub-control——换过助理数据目录或升级后，
// 自家组件可能还在从旧路径跑（R51 审查）。单文件程序外面还有一层同路径的引导进程，连它一起结束；最多等 5 秒确认都退了再返回。
function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
async function queryProcess(pid) {
  const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; @(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine) | ConvertTo-Json -Compress`;
  const raw = JSON.parse((await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])).trim() || '[]');
  const p = (Array.isArray(raw) ? raw : [raw])[0];
  return p ? { pid: Number(p.ProcessId), parent: Number(p.ParentProcessId) || 0, path: p.ExecutablePath || '', commandLine: String(p.CommandLine || '') } : null;
}
async function stopManagedHelper(helper, exe, { query = queryProcess, kill = killTree, alive = pidAlive, waitMs = 5000 } = {}) {
  if (!helper?.pid || helper.running || helper.loginBusy || helper.controlBusy) throw new Error('请先停止会议室任务，待浏览器退出后重新接通');
  if (process.platform !== 'win32' && query === queryProcess) throw new Error('此平台请退出旧会议室组件后重新接通');
  const pid = Number(helper.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('会议室进程编号无效');
  const self = await query(pid);
  if (!self) return;
  if (!samePath(self.path, exe) && !/--hub-control/.test(self.commandLine)) throw new Error('旧进程不属于 Hub 管理的会议室组件，请从原程序退出后重试');
  const parent = self.parent ? await query(self.parent) : null;
  const top = parent && parent.pid !== process.pid && samePath(parent.path, self.path) ? parent.pid : pid;
  await kill({ pid: top });
  const pids = [...new Set([pid, top])];
  for (const end = Date.now() + waitMs; pids.some(alive) && Date.now() < end;) await new Promise(r => setTimeout(r, 200));
  const left = pids.filter(alive);
  if (left.length) throw new Error(`会议室组件进程 ${left.join('、')} 没有结束，请在任务管理器里结束后重新接通`);
}
// Issue #650（2026-12-08）：会议室组件是 PyInstaller 单文件程序，启动时先在 TEMP 下建 _MEIxxxx 解压目录；
// 用户 TEMP 指向不存在、没写权限或写满的目录时，引导程序直接弹「Could not create temporary directory!」。
// 照 PPT Doctor 的先例（ppt-doctor.js runtimeEnv），子进程的 TEMP/TMP 一律指向 Hub 自家数据目录下的 room-temp，
// 目录先建好并试写一次；建不了就在这里给出人话原因和下一步，不让组件去弹英文报错框。
function runtimeEnv(a, base = process.env, extra = {}) {
  const temp = path.join(a.dir, 'room-temp');
  try {
    fs.mkdirSync(temp, { recursive: true });
    const probe = path.join(temp, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, ''); fs.rmSync(probe, { force: true });
  } catch (error) {
    throw new Error(`会议室组件的临时目录 ${temp} 建不了或写不进（${error.code || error.message}）；请确认这个盘还有空间、文件夹没被设为只读，处理后再点一次「接通」`);
  }
  // 助手自己会调 welink-cli：隔离 Hub 里换成测试自己的用户目录，平时原样返回。
  return { ...require('./welink-home').guardEnv(base), ...extra, TEMP: temp, TMP: temp, TMPDIR: temp };
}
// Ask the secretary shell for its version against a throwaway MSZ_HOME so the
// user's data and boot-retry counter stay untouched; the temp dir is always removed.
async function probe(a, exe, { spawnFn = spawn, timeoutMs = PROBE_TIMEOUT_MS, kill = killTree } = {}) {
  fs.mkdirSync(a.dir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(a.dir, 'mishu-probe-')), output = path.join(dir, 'version.json');
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const child = spawnFn(exe, ['--version-json', output], { windowsHide: true, stdio: 'ignore', env: runtimeEnv(a, process.env, { MSZ_HOME: dir }) });
      const fail = async error => { if (settled) return; settled = true; clearTimeout(timer); await kill(child); reject(error); };
      const timer = setTimeout(() => { void fail(new Error(`秘书程序 ${Math.round(timeoutMs / 1000)} 秒内没有回报版本，已结束这次检测；请稍后再点「接通秘书」`)); }, timeoutMs);
      child.on('error', error => { void fail(error); });
      // A one-file bootloader exits only after its inner process, so a normal exit leaves no tree;
      // the PID is not killed afterwards because Windows may already have reused it.
      child.on('exit', code => {
        if (settled) return; settled = true; clearTimeout(timer);
        if (code === 0) resolve(); else reject(new Error(`秘书版本检测没有完成（退出码 ${code}）`));
      });
    });
    return JSON.parse(fs.readFileSync(output, 'utf8'));
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
    catch (error) { console.warn('[company-assistant] 秘书检测临时目录未能删除', dir, error.message); }
  }
}
function fileKey(exe) { const st = fs.statSync(exe); return { exe: path.resolve(exe), size: st.size, mtimeMs: st.mtimeMs }; }
// 打包后 __dirname 是 ...\resources\app.asar\core\company-assistant。3.1.3 起安装包的 asar 里不再有
// runtime/，但 3.1.2 及更早装过的机器上，旧副本还留在 app.asar.unpacked 下；asar 路径下已经没有条目，
// 只有换成 unpacked 才找得到。老的安装包只是没用过会议室的那批人，不该为这 77MB 重下一遍。
function runtimeSourcePaths(bundle, file) {
  const primary = path.join(bundle, 'runtime', file), paths = [primary], asar = `app.asar${path.sep}`;
  if (primary.includes(asar)) paths.push(primary.replace(asar, `app.asar.unpacked${path.sep}`));
  return paths;
}
function bundledRuntime(bundle = BUNDLE) {
  const baseline = manifest(path.join(bundle, 'baseline.json'));
  const sources = runtimeSourcePaths(bundle, baseline.exe.file);
  const source = sources.find(file => fs.existsSync(file)) || sources[0];
  return { baseline, source, sources };
}
// Keep running executables outside the installation tree: Windows must be able to
// replace app.asar.unpacked during a Hub update, including while a booking runs.
function runtimeCachePath(a, baseline) { return path.join(a.dir, 'room-runtime', baseline.exe.sha256, baseline.exe.file); }
// 本机现状：数据目录缓存（下载或从旧安装包拷来的）、安装目录自带的旧副本、都没有。
// 这里只比字节数：状态几秒刷一次，不能每次都把 77MB 全读一遍算哈希；真要启动前
// prepareRuntime 会完整核对 sha256。
const sizeOk = (file, asset) => { try { return fs.statSync(file).size === asset.size; } catch { return false; } };
function runtimeInfo(a, { bundle = BUNDLE } = {}) {
  const { baseline, sources } = bundledRuntime(bundle);
  const cached = runtimeCachePath(a, baseline);
  return { bytes: baseline.exe.size, sha256: baseline.exe.sha256,
    cached: sizeOk(cached, baseline.exe), bundled: sources.some(file => sizeOk(file, baseline.exe)), baseline };
}
// 2026-10-22：安装包不再默认带 76.8MB 的运行时。顺序是 本机缓存（下载过的 / 旧安装包拷过来的）→
// 安装目录里的旧副本（3.1.2 及更早装的）→ 按签名清单现下（downloader 由 rooms 传入）。
async function prepareRuntime(a, { bundle = BUNDLE, downloader = null } = {}) {
  const { baseline, sources } = bundledRuntime(bundle);
  const exe = runtimeCachePath(a, baseline);
  if (fs.existsSync(exe)) {
    // 缓存被改过/传坏了：删掉重来（可能重新下载）。删不掉说明正被占用，照旧报错不硬来。
    if (verified(exe, baseline.exe)) return { exe, baseline };
    try { fs.rmSync(exe, { force: true }); }
    catch (_) { throw new Error('本机会议室组件校验失败，未启动'); }
  }
  const copies = sources.filter(file => fs.existsSync(file));
  if (copies.length) {
    const good = copies.find(file => verified(file, baseline.exe));
    // 有旧副本但内容不对：既不能跑，也不该拿它当「没下载」去悄悄联网。
    if (!good) throw new Error('随包会议室组件校验失败，请修复 Hub 安装包');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    const temp = exe + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.copyFileSync(good, temp);
      if (!verified(temp, baseline.exe)) throw new Error('会议室组件复制后校验失败');
      fs.renameSync(temp, exe);
    } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
    return { exe, baseline };
  }
  if (downloader) {
    await downloader.ensure();
    if (!verified(exe, baseline.exe)) throw new Error('会议室组件下载后校验失败，未启动');
    return { exe, baseline };
  }
  throw Object.assign(new Error(RUNTIME_MISSING), { code: 'runtime-missing' });
}
// 本机同一登录会话里、Hub 当前组件之外的秘书终结者进程（2026-11-27 R51）。
// 每条带上进程号、程序路径、命令行和父进程号：命令行里有 --hub-control 的是 Hub 早先拉起的组件（不带托盘，
// 换过助理数据目录或升级前留下的），没有的才是单独安装的旧秘书终结者；--version-json 是 Hub 自己的版本检测，几秒就退，不算。
// 路径先取真实路径再比（短文件名、大小写、目录链接都可能让同一个文件写法不同）。
function samePath(a, b) {
  if (!a || !b) return false;
  const real = value => { try { return fs.realpathSync.native(value); } catch { return path.resolve(value); } };
  return real(a).toLowerCase() === real(b).toLowerCase();
}
async function foreignInstances(exe, { listProcesses } = {}) {
  if (!listProcesses && (process.platform !== 'win32' || process.env.MSZ_HUB_TEST_INSTANCE)) return [];
  const script = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; $sid=[Diagnostics.Process]::GetCurrentProcess().SessionId; @((Get-CimInstance Win32_Process -Filter "Name LIKE \'MishuTerminator%\' OR Name = \'秘书终结者.exe\'") | Where-Object { $_.SessionId -eq $sid } | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine) | ConvertTo-Json -Compress';
  const result = listProcesses ? await listProcesses() : JSON.parse((await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])).trim() || '[]');
  // 同一个 exe 的也返回（same: true），由调用方判断它是不是在线的那份；版本探测进程不算。
  return (Array.isArray(result) ? result : [result]).filter(Boolean)
    .filter(p => !/--version-json/.test(String(p.CommandLine || '')))
    .map(p => ({ ...p, pid: Number(p.ProcessId), parent: Number(p.ParentProcessId) || 0, path: p.ExecutablePath || '',
      managed: /--hub-control/.test(String(p.CommandLine || '')), same: samePath(p.ExecutablePath, exe) }));
}
// 按进程号结束（连同子进程）；调用方先按上面的名单核对过，这里不按名字杀。
async function stopProcesses(pids) {
  for (const pid of pids) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
    await killTree({ pid });
  }
}
// A pre-existing connected user's data directory stays where it is. Only managed
// execution preferences change; rules, history and browser login files are retained.
function initializeHome(home) {
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, 'config.json');
  const exists = fs.existsSync(file), config = exists ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('会议室配置格式不正确，原文件已保留');
  const next = { ...config, 系统: { ...config['系统'], 自动检查更新: false, 开机自动启动守护: false }, 高级: { ...config['高级'], 无界面: true } };
  if (!exists) next['会后动作'] = { 模式: '不动作', 小鲁班ID: '' };
  if (JSON.stringify(config) !== JSON.stringify(next)) {
    const temp = file + '.hub.tmp'; fs.writeFileSync(temp, JSON.stringify(next, null, 2), 'utf8'); fs.renameSync(temp, file);
  }
}
// Compatibility IPC aliases; these no longer search for another installed app.
async function discover(a, options) {
  // 只返回真能用的路径：缓存优先；只有安装目录里的旧副本时返回那份旧副本，不报一个还不存在的缓存路径。
  try {
    const info = runtimeInfo(a, options);
    if (info.cached) return runtimeCachePath(a, info.baseline);
    return info.bundled ? bundledRuntime(options?.bundle).source : '';
  } catch { return ''; }
}
async function install(a, options) { return (await prepareRuntime(a, options)).exe; }
async function stage(a, exe, home, { probe: allowProbe = false, probeOptions, baseline, bundle = BUNDLE, retry = false } = {}) {
  const m = manifest(path.join(bundle, 'control.json')), source = path.join(bundle, m.code.file);
  if (!verified(source, m.code)) throw new Error('秘书控制组件校验不通过');
  const updates = path.join(home, 'updates'), currentFile = path.join(updates, 'current.json');
  let current = null;
  try { current = JSON.parse(fs.readFileSync(currentFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw new Error('秘书更新记录读不了，请在秘书里检查更新状态'); }
  if (current && version(current.version) > version(m.version)) {
    if (baseline) throw new Error('会议室数据目录已有较新组件，已保留原版本；请升级 Hub 后继续');
    return { newer: true };
  }
  const same = current?.version === m.version && current.sha256 === m.code.sha256;
  if (same && current.bad)
    throw new Error('此控制组件启动失败后已回退，未再次启用；请保留秘书现有版本，待修复组件后再接通');
  // 只是启动计数到了 3、还没真的回退（2026-12-08）：多半是旧组件还占着位置，新起的那份秒退没来得及报到。
  // 后台自动启动不再硬起；用户亲手点「重新接通」时清零计数再试一次（真起不来，秘书启动器照样会退回内置版本）。
  if (same && Number(current.boots) >= 3) {
    if (!retry) throw new Error('会议室组件连续 3 次没能启动成功，已暂停自动启动；点「重新接通」再试一次');
    current = { ...current, boots: 0 };
    fs.writeFileSync(currentFile + '.hub.tmp', JSON.stringify(current), 'utf8'); fs.renameSync(currentFile + '.hub.tmp', currentFile);
  }
  if (current?.version === m.version && current.sha256 === m.code.sha256 && !current.bad && verified(path.join(updates, m.code.file), m.code)) return { ready: true };
  // The version probe runs only when the user clicks connect; background starts reuse
  // the recorded result while the exe file is unchanged.
  const key = fileKey(exe), cached = a.state?.().roomProbe;
  let info;
  if (baseline && verified(exe, baseline.exe)) info = { exe_shell: baseline.shell, exe_version: baseline.version };
  else if (cached && cached.exe === key.exe && cached.size === key.size && cached.mtimeMs === key.mtimeMs) info = cached;
  else if (!allowProbe) throw new Error(NEED_CONNECT);
  else {
    const found = await probe(a, exe, probeOptions);
    info = { exe_shell: found.exe_shell, exe_version: found.exe_version };
    a.saveState?.({ roomProbe: { ...key, ...info } });
  }
  if (info.exe_shell !== m.shell) throw new Error('现有秘书运行环境不兼容，请更新秘书后再接通');
  if (version(info.exe_version) >= version(m.version)) return { bundled: true };
  fs.mkdirSync(updates, { recursive: true });
  const dest = path.join(updates, m.code.file);
  if (fs.existsSync(dest) && !verified(dest, m.code)) throw new Error('已有同名秘书组件内容不同，未覆盖；请先在秘书里检查更新');
  if (!fs.existsSync(dest)) fs.copyFileSync(source, dest);
  if (current && !fs.existsSync(path.join(updates, 'before-hub-control.json'))) fs.writeFileSync(path.join(updates, 'before-hub-control.json'), JSON.stringify(current), 'utf8');
  const next = { version: m.version, file: m.code.file, sha256: m.code.sha256, shell: m.shell, boots: 0, bad: false, installed: Date.now() / 1000 };
  fs.writeFileSync(currentFile + '.hub.tmp', JSON.stringify(next), 'utf8'); fs.renameSync(currentFile + '.hub.tmp', currentFile);
  return { installed: true, version: m.version };
}
module.exports = { runtimeEnv, manifest, verified, discover, install, stage, probe, killTree, stopManagedHelper, PROBE_TIMEOUT_MS, NEED_CONNECT,
  bundledRuntime, runtimeSourcePaths, runtimeInfo, runtimeCachePath, prepareRuntime, foreignInstances, stopProcesses, samePath, initializeHome, RUNTIME_MISSING };
