'use strict';
// 测试用取屏进程：和共享、录屏软件一样从系统取整屏画面，只把指定那一块缩成 28×34 的灰度数打出来就退出，不存图、不外发。
// 用法：electron 本文件 <空目录> x y 宽 高（DIP）。
// 不用 GDI 截屏：它拍不到透明置顶窗，保护开着关着都「看不到」，判不出来。
const { app, desktopCapturer, screen } = require('electron');
const [dir, x, y, width, height] = process.argv.slice(-5).map((v, i) => (i ? Number(v) : v));
app.setPath('userData', dir);
app.whenReady().then(async () => {
  const d = screen.getPrimaryDisplay();
  const all = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: d.size }), s = all.find(v => v.display_id === String(d.id)) || all[0];
  const size = s.thumbnail.getSize(), k = size.width / d.size.width;
  const b = s.thumbnail.crop({ x: Math.max(0, Math.round((x - d.bounds.x) * k)), y: Math.max(0, Math.round((y - d.bounds.y) * k)), width: Math.round(width * k), height: Math.round(height * k) }).resize({ width: 28, height: 34 }).toBitmap();
  const out = []; for (let i = 0; i + 3 < b.length; i += 4) out.push(Math.round((b[i] + b[i + 1] + b[i + 2]) / 3));
  console.log('cells ' + out.join(' '));
}).catch(e => console.log('error ' + e.message)).finally(() => app.exit(0));
