'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { W3Reader } = require('../core/w3-reader/service');
const { runInEdge, PAGE_STATE } = require('../main/company-edge-capture');
const { guardW3Session } = require('../main/w3-builtin-browser');

test('登录画面之后被截住的明文跳转，不误报给登录中心触发重新登录', async () => {
  let observed, checked = 0, decide, extracted = 0, blocked;
  const center = {
    async withPage({ readerHome }, run) {
      const ses = { webRequest: { onBeforeRequest(_filter, fn) { decide = fn; } } };
      guardW3Session(ses, { portalUrl: () => 'https://w3.corp.example/', readerHome });
      observed = await run({ signal: new AbortController().signal,
        async send(method, params) {
          if (method !== 'Runtime.evaluate') return { result: {} };
          if (params.expression !== PAGE_STATE) { extracted++; return { closed: true }; }
          checked++;
          if (checked === 1) return { result: { result: { value: {
            host: 'login.corp.example', href: 'https://login.corp.example/login/',
            ready: 'complete', hasPassword: true,
          } } } };
          decide({ url: 'http://3ms.corp.example/start/?ticket=ignored', method: 'GET', resourceType: 'mainFrame' },
            response => { blocked = response.cancel; });
          return { closed: true };
        },
      });
      return observed;
    },
  };
  const reader = new W3Reader({ logger: { log() {} }, domain: () => 'corp.example', center: () => center,
    runInEdge: args => runInEdge({ ...args, logger: { log() {} }, firstPollMs: 50, pollMs: 50, timeoutMs: 1500, copyLoginState: false }) });
  const result = await reader.read({ url: 'https://3ms.corp.example/' });
  assert.equal(checked, 2);
  assert.equal(blocked, true);
  assert.equal(extracted, 0);
  assert.equal(result.code, 'insecure-redirect');
  assert(!result.text && !result.url && !JSON.stringify(result).includes('ignored'));
  assert.equal(observed.needsLogin, false);
  assert.equal(observed.ok, false);
  assert.equal(observed.aborted, true);
});
