'use strict';
// 只为用户主动打开的搬迁页探测磁盘。映射盘、移动盘及无法判明来源的盘不作为工具目录。
const path = require('node:path').win32;
const fs = require('node:fs/promises');
const { promisify } = require('node:util');
// 不能把盘写到下次启动无法启用的阈值，给登记和小文件簇再留 64 MiB。
const reserveBytes = require('../work-file-root').MIN_FREE_BYTES + 64 * 1024 * 1024;
function requireSpace(volume, bytes = 0) {
  if (!Number.isSafeInteger(volume?.freeBytes) || volume.freeBytes < bytes + reserveBytes) {
    throw Error('目标盘空间不足，搬完需至少保留 320 MB，请换一个位置。');
  }
}
const run = promisify(require('node:child_process').execFile);

// USB 固态盘也可能报告为 Fixed，所以还要核对总线和分区。无查询权限时不猜盘符。
const probe = [
  "$ErrorActionPreference='Stop'",
  '$disks=@{}',
  'Get-Disk | ForEach-Object { $disks[[int]$_.Number]=[string]$_.BusType }',
  '$parts=@{}',
  'Get-Partition | Where-Object { $_.DriveLetter -match "^[A-Za-z]$" } | ForEach-Object { $parts[[string]$_.DriveLetter]=$disks[[int]$_.DiskNumber] }',
  '$rows=@(foreach($v in [IO.DriveInfo]::GetDrives()){',
  '  if($v.DriveType -ne "Fixed" -or !$v.IsReady){continue}',
  '  $letter=$v.Name.Substring(0,1)',
  '  if($parts.ContainsKey($letter)){ [pscustomobject]@{letter=$letter;bus=$parts[$letter];free=[string]$v.AvailableFreeSpace} }',
  '})',
  'ConvertTo-Json -InputObject $rows -Compress'
].join('\n');

function fixedVolumes(rows) {
  if (!Array.isArray(rows)) throw Error('无法读取本机磁盘列表，请重新检查。');
  return rows.filter(row => /^[a-z]$/i.test(row?.letter) && /^(ATA|SATA|NVMe|SAS|SCSI|RAID)$/i.test(row.bus)
    && /^\d+$/.test(row.free) && Number.isSafeInteger(Number(row.free)))
    .map(({ letter, free }) => ({ drive: letter.toUpperCase() + ':\\', freeBytes: Number(free) }));
}

async function listVolumes({ exec = run, platform = process.platform } = {}) {
  if (platform !== 'win32') return [];
  try {
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await exec(shell, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', probe],
      { windowsHide: true, timeout: 15000, encoding: 'utf8' });
    return fixedVolumes(JSON.parse(stdout.trim().replace(/^\uFEFF/, '')));
  } catch (cause) {
    throw Error('无法核实本机固定盘，请稍后重试。原工具仍可使用。', { cause });
  }
}

// 保存、重启后恢复和正式切换前都要重新核实，不能信任界面传来的旧列表。
async function checkDestination(dir, { list = listVolumes, lstat = fs.lstat } = {}) {
  if (typeof dir !== 'string' || !/^[a-z]:[\\/]/i.test(dir) || /[:\0]/.test(dir.slice(2))
      || dir.split(/[\\/]/).some(part => /[. ]$/.test(part))) throw Error('请选择本机固定盘上的文件夹。');
  const target = path.normalize(dir);
  const root = path.parse(target).root.toUpperCase();
  const volume = (await list()).find(item => item.drive === root);
  if (!volume) throw Error('只能搬到本机固定盘，请重新选择文件夹。');
  let parent = root;
  for (const part of target.slice(root.length).split('\\').filter(Boolean)) {
    parent = path.join(parent, part);
    let stat;
    try { stat = await lstat(parent); }
    catch (error) { if (error.code === 'ENOENT') break; throw error; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('搬迁位置不能经过目录链接或普通文件，请换一个文件夹。');
  }
  return volume;
}
module.exports = { listVolumes, checkDestination, reserveBytes, requireSpace };
