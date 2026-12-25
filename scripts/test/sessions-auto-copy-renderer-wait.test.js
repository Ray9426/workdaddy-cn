'use strict';

// 2026-12-25 回归：冷切换（耗尽重续自动换号）后客户端刚重启，自动会话复制紧跟着启动；
// CDP 连上后注入脚本还要 1–2 秒才挂好 __wbsSessionsBusy。旧实现只重试 2.25 秒，
// 把「渲染器还没加载完」当终态失败：当前会话没复制过去、quota-resume 状态 failed。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const daemon = fs.readFileSync(path.join(root, 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function loadWaitProbe(env) {
  const start = daemon.indexOf('async function waitForSessionIdleProbe(');
  assert.notEqual(start, -1, 'daemon.js 缺少 waitForSessionIdleProbe');
  const end = daemon.indexOf('async function assertSessionSyncIdle(', start);
  assert.notEqual(end, -1, '找不到 assertSessionSyncIdle 边界');
  const context = { Date, setTimeout: (fn, ms) => setTimeout(fn, ms), ...env };
  return vm.runInNewContext(daemon.slice(start, end) + '\n;({ waitForSessionIdleProbe })', context).waitForSessionIdleProbe;
}

test('CDP 未连接时直接超时返回 false，不调用 cdpSend', async () => {
  let calls = 0;
  const wait = loadWaitProbe({ cdp: { connected: false }, cdpSend: () => { calls++; return Promise.resolve({}); } });
  assert.equal(await wait(0), false);
  assert.equal(calls, 0);
});

test('CDP 已连接但注入探针未挂好时轮询等待，挂好后返回 true', async () => {
  let calls = 0;
  const wait = loadWaitProbe({
    cdp: { connected: true },
    cdpSend: async () => {
      calls++;
      if (calls === 1) return { result: { value: false } };
      if (calls === 2) return { result: { value: undefined } };
      if (calls === 3) throw new Error('Execution context was destroyed');
      return { result: { value: true } };
    },
  });
  assert.equal(await wait(3000), true);
  assert.equal(calls, 4, '必须持续轮询直到探针可用');
});

test('探针始终不可用时在上限内返回 false，不无限阻塞', async () => {
  const wait = loadWaitProbe({ cdp: { connected: true }, cdpSend: async () => ({ result: { value: false } }) });
  const started = Date.now();
  assert.equal(await wait(120), false);
  assert.ok(Date.now() - started >= 120, '必须等满上限再放弃');
});

test('自动复制任务计划非空且为 WorkBuddy 时，复制前等待探针就绪', () => {
  const start = daemon.indexOf('const run = async () => {');
  const end = daemon.indexOf('const processNext = async () => {', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const block = daemon.slice(start, end);
  const planAt = block.indexOf('job.plan = await buildAutoCopyPlan');
  const waitAt = block.indexOf('await waitForSessionIdleProbe(20000)');
  assert.notEqual(waitAt, -1, '复制前必须等待渲染器与注入探针');
  assert.ok(waitAt > planAt, '必须在规划之后等待，空计划不阻塞');
  assert.match(block, /if \(job\.plan\.length && PROFILE\.kind === 'workbuddy'\)/, '仅 WorkBuddy 且有会话要复制时等待');
});