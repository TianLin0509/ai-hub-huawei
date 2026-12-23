'use strict';
// 新旧写法交替跑 slow-disk-scenarios-cdp.js：每组 --repeat 次（可按 --fsync 各档分别写，如 5,2），先后顺序逐轮对调，汇总各段的最长、p95、p99 和写盘次数。
// 用法：node tests/perf/slow-disk-ab.js --fsync 30,300 --repeat 5 --out-dir <目录> [其余参数原样传给场景脚本]
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const argv = process.argv.slice(2);
const take = (name, fallback) => { const i = argv.indexOf('--' + name); return i < 0 ? fallback : argv.splice(i, 2)[1]; };
const repeats = String(take('repeat', 5)).split(',').map(Number), dir = path.resolve(take('out-dir', '.')), delays = String(take('fsync', '30')).split(',').map(Number);
fs.mkdirSync(dir, { recursive: true });
// 只报磁盘类型和盘符对应关系，用来判断有没有真机械盘可测。
const disks = spawnSync('powershell', ['-NoProfile', '-Command', "Get-PhysicalDisk | % { $d=$_; $l=(Get-Partition -DiskNumber $d.DeviceId -ErrorAction SilentlyContinue | ? DriveLetter | % DriveLetter) -join ','; \"$($d.DeviceId) $($d.MediaType) $($d.BusType) $l\" }"], { windowsHide: true, encoding: 'utf8', timeout: 60_000 });
const runs = [];
rounds: for (const fsync of delays) for (let i = 0; i < (repeats[delays.indexOf(fsync)] ?? repeats.at(-1)); i++) for (const old of i % 2 ? [false, true] : [true, false]) {
  const out = path.join(dir, `run-${fsync}-${i}-${old ? 'old' : 'new'}.json`), from = Date.now();
  const done = spawnSync(process.execPath, [path.join(__dirname, 'slow-disk-scenarios-cdp.js'), '--fsync', String(fsync), '--out', out, ...(old ? ['--old-flush'] : []), ...argv],
    { windowsHide: true, encoding: 'utf8', timeout: 15 * 60_000, maxBuffer: 32 * 1024 * 1024 });
  let data = null; try { data = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* 没跑到写结果 */ }
  runs.push({ fsync, old, i, exit: done.status, data });
  const why = data?.error || String(done.stderr || '').slice(-300);
  for (const [name, p] of Object.entries(data?.phases || {})) if (p.progress && i === 0) console.log(`群聊进度 ${JSON.stringify(p.progress).slice(0, 1500)}`); else if (p.notShown) console.log(`最后一段没显示 ${name}：${JSON.stringify(p.notShown).slice(0, 500)}`); else if (p.error) console.log(`段失败 ${name}：${p.error.replace(/[A-Za-z]:[\\/][^\s'"]+/g, '[路径]').slice(0, 300)}`);
  console.log(`${fsync}ms #${i} ${old ? '旧' : '新'} 退出码 ${done.status} 用时 ${Math.round((Date.now() - from) / 1000)} 秒${done.status ? ' ' + why.replace(/\s+/g, ' ').replace(/[A-Za-z]:[\\/][^\s'"]+/g, '[路径]').slice(0, 260) : ''}`);
  // 头两次都没有完整结果，多半是场景没搭对：立刻停，不白占机器。
  if (runs.length === 2 && runs.every(r => !r.data || Object.values(r.data.phases || {}).some(p => p.error))) { console.log('头两次都失败，提前停止'); break rounds; }
}
const median = list => { const a = list.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? a[a.length >> 1] : null; };
const worst = list => { const a = list.filter(Number.isFinite); return a.length ? Math.max(...a) : null; };
const table = [];
for (const fsync of delays) for (const old of [true, false]) {
  const group = runs.filter(r => r.fsync === fsync && r.old === old && r.data);
  for (const name of new Set(group.flatMap(r => Object.keys(r.data.phases)))) {
    const p = group.map(r => r.data.phases[name]).filter(Boolean), pick = fn => p.map(x => { try { return fn(x); } catch { return undefined; } });
    table.push({ fsync, 写法: old ? '旧' : '新', 段: name, 次数: p.length, 失败: p.filter(x => x.error).length, 没显示完: p.filter(x => x.notShown).length,
      最长卡顿: worst(pick(x => x.stall.max)), 点击等待p95: median(pick(x => x.waitP95)), 点击等待p99: median(pick(x => x.waitP99)), 卡顿合计中位: median(pick(x => x.stallMs)),
      落盘中位: median(pick(x => x.fsyncs)), 检查点中位: median(pick(x => x.checkpoints)), 写次数中位: median(pick(x => x.writes)), 写文件KB中位: median(pick(x => x.fileKB)), 群文件KB: median(pick(x => x.stateKB)), CPU毫秒中位: median(pick(x => x.cpuMs)), 内存MB中位: median(pick(x => x.rssMB)),
      打字p95: median(pick(x => x.typing.p95)), 打字最长: worst(pick(x => x.typing.max)), 切会话p95: median(pick(x => x.switching.p95)), 切会话最长: worst(pick(x => x.switching.max)),
      进群毫秒: median(pick(x => median(x.openMs))), 界面长任务最长: worst(pick(x => x.rendererLong.max)), 完成毫秒: median(pick(x => x.finishMs)), 就绪毫秒: median(pick(x => x.readyMs)), 退出毫秒: median(pick(x => x.quitMs)) });
  }
}
fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(table));
// 绿区只回传日志尾部几 KB：每段一行、省掉空值，完整数据在 summary.json。
const cols = ['fsync', '写法', '段', '次数', '失败', '没显示完', '最长卡顿', '点击等待p95', '点击等待p99', '卡顿合计中位', '落盘中位', '检查点中位', '写次数中位', '写文件KB中位', '群文件KB', 'CPU毫秒中位', '内存MB中位', '打字p95', '打字最长', '切会话p95', '切会话最长', '进群毫秒', '界面长任务最长', '完成毫秒', '就绪毫秒', '退出毫秒'];
console.log(cols.join('|'));
for (const row of table) if (row.段 !== '空闲 15 秒') console.log(cols.map(k => row[k] ?? '').join('|'));
console.log('磁盘 ' + String(disks.stdout || '').trim().split(/\r?\n/).join(' | '));
process.exit(runs.every(r => r.data) ? 0 : 1);
