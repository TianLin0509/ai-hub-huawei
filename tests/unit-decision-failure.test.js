'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const {showFatalNotice} = require('../main/fatal-notice');
const {reportFatal} = require('../core/fatal-error-report');
test('启动早期磁盘已满也能先说明原因，不把异常原文和凭据交给提示窗', () => {
  const order = [];
  const error = Object.assign(new Error('private-debug-text'),{code:'ENOSPC'});
  reportFatal(error,{
    dataDir:'Z:/missing', fsModule:{mkdirSync(){throw error;}},
    showDialog:(_title,content)=>{
      showFatalNotice(content.split('\n\n').slice(0,2).join('\n'),(file,args,opts)=>{
        order.push({file,args,opts});return {status:0};
      });
    },exit:code=>order.push(code)
  });
  assert.equal(order.length,2);
  assert.equal(order[1],1);
  const {args,opts} = order[0];
  assert.equal(opts.windowsHide,true);
  assert.match(opts.env.HUB_FAILURE_REASON,/磁盘空间已满/);
  assert.doesNotMatch(JSON.stringify(order[0]),/private-debug-text/);
  assert.deepEqual(Object.keys(opts.env).sort(),['HUB_FAILURE_REASON','SystemRoot','TEMP','TMP']);
  assert.match(Buffer.from(args.at(-1),'base64').toString('utf16le'),/FindName\('Reason'\).Text = \$env:HUB_FAILURE_REASON/);
});
test('录像页面在确认前被关掉时不删除',async()=>{
  const handlers=require('../core/company-assistant/meeting-ipc').createMeetingHandlers({meetings:{}});
  const r=await handlers['meeting-delete-video']({id:'1'},{sender:{isDestroyed:()=>true}});
  assert.equal(r.canceled,true);
});
