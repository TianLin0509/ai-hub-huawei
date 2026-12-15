'use strict';
// 可开关的本地代理（W5 真机驱动 B 用例「断网 30 秒」）：CONNECT 隧道 + 普通 HTTP 转发，不需要管理员权限。
// down() 掐断全部在途连接并拒绝新连接（模拟断网），up() 恢复；stat 记连接次数、拒绝次数、见过的主机和事件流水（证据）。
// upstream：本机本来就要走代理出网时串在后面（请求原样转给它）。
const net = require('node:net');

function startFlakyProxy(upstream = null) {
  const live = new Set();
  const stat = { connects: 0, refused: 0, hosts: new Set(), events: [] };
  let down = false;
  const note = s => { stat.events.push(`${new Date().toISOString()} ${s}`); if (stat.events.length > 500) stat.events.shift(); };
  const server = net.createServer(client => {
    client.on('error', () => {});
    client.once('data', buf => {
      const head = buf.toString('latin1');
      const conn = /^CONNECT ([^\s:]+):(\d+) HTTP\/1\.[01]/.exec(head);
      const plain = /^[A-Z]+ http:\/\/([^\/\s:]+)(?::(\d+))?(\/[^\s]*)? HTTP\/1\.[01]/.exec(head);
      if (!conn && !plain) { client.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n'); return; }
      const host = conn ? conn[1] : plain[1];
      const port = Number(conn ? conn[2] : (plain[2] || 80));
      if (down) { stat.refused++; note('REFUSE ' + host); client.destroy(); return; }
      const remote = upstream ? net.connect(Number(upstream.port), upstream.hostname) : net.connect(port, host);
      live.add(client); live.add(remote);
      const drop = () => { live.delete(client); live.delete(remote); client.destroy(); remote.destroy(); };
      remote.on('error', drop); client.on('close', drop); remote.on('close', drop);
      remote.once('connect', () => {
        stat.connects++; stat.hosts.add(host); note('CONNECT ' + host);
        if (upstream) remote.write(buf);
        // 普通 HTTP：请求行里的绝对地址改回路径再转给目标；CONNECT：回 200 后双向透传。
        else if (plain) remote.write(Buffer.from(head.replace(/^([A-Z]+) http:\/\/[^\/\s]+(\/?)/, (m, verb, slash) => `${verb} ${slash || '/'}`), 'latin1'));
        else client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        client.pipe(remote); remote.pipe(client);
      });
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port, stat,
    isDown: () => down,
    down() { down = true; note(`DOWN 掐断 ${live.size} 条`); for (const s of live) s.destroy(); },
    up() { down = false; note('UP'); },
    close() { try { server.close(); } catch {} for (const s of live) s.destroy(); },
  })));
}

module.exports = { startFlakyProxy };
