'use strict';
const {app,BrowserWindow} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const dir = process.env.CLAUDE_HUB_DATA_DIR;
if (!dir || process.env.CLAUDE_HUB_E2E_WINDOW_MODE !== 'hidden') throw Error('isolated app only');
app.setPath('userData',path.join(dir,'electron-userdata'));
app.on('window-all-closed', () => {});
require('../../core/e2e-desktop-sandbox').prepareBackgroundChromium(app);
app.on('browser-window-created', (_e,w) => {
  // 在屏幕外保留真实尺寸才能验证换行与底部操作，禁止激活和抢焦点。
  w.setSkipTaskbar(true);
  w.setFocusable(false);
  w.webContents.setBackgroundThrottling(false);
  w.center=()=>w.setPosition(-24000,-24000);
  w.show=()=>w.showInactive();
});
const { askHubDecision } = require('../../main/hub-decision');
const { busyQuitDialogOptions } = require('../../main/quit-guard');
const { closeChoiceDialogOptions } = require('../../main/tray-controller');
app.whenReady().then(async () => {
  const decisions = [
    {...closeChoiceDialogOptions(), dangerId:1},
    {...busyQuitDialogOptions([{title:'圆桌讨论'}],{allowTray:true}),dangerId:2},
    {title:'AI Hub',message:'打开另一个窗口？',checkboxLabel:'以后不再提示',buttons:['切过去','再开一个'],cancelId:1,defaultId:0},
    {title:'删除录像',message:'删除「<b>测试</b>」的录像？',type:'warning',buttons:['删除录像','取消'],cancelId:1,defaultId:1,dangerId:0},
  ];
  const parent = new BrowserWindow({show:false,webPreferences:{sandbox:true}});
  app.on('browser-window-created', (_e,child) => {
    if (child.getParentWindow() || child.isModal()) throw Error('hidden parent cannot own a modal');
  });
  const prompts = decisions.map(opts => askHubDecision(opts, parent));
  for (const prompt of prompts) {
    if (fs.existsSync(path.join(dir,'abort'))) break;
    const response = await prompt;
    fs.appendFileSync(path.join(dir,'choices.jsonl'),JSON.stringify(response)+'\n');
  }
  if (!parent.isDestroyed()) parent.destroy();
  setImmediate(() => app.exit(0));
}).catch(e=>{console.error(e);app.exit(1);});
