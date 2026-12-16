'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createQuotaResumeStore } = require('../quota-resume.js');
const { selectRotationCandidate } = require('../rotation-plan.js');

function tempStore(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-quota-resume-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let current = options.now || 1000000;
  const file = path.join(dir, 'quota-resume.json');
  const store = createQuotaResumeStore(file, Object.assign({}, options, { now: () => current }));
  return {
    dir,
    file,
    store,
    advance(ms) { current += ms; },
    reopen() { return createQuotaResumeStore(file, Object.assign({}, options, { now: () => current })); },
  };
}

test('待续跑记录：普通模式 pending-sync → 复制完成后 ready → sending → sent', (t) => {
  const ctx = tempStore(t);
  const created = ctx.store.create({
    sourceUid: 'uid-a', targetUid: 'uid-b', targetName: '备用号', sessionId: 'sess-a', status: 'pending-sync',
  });
  assert.equal(created.status, 'pending-sync');
  assert.equal(created.targetSessionId, '');
  assert.equal(ctx.store.get().status, 'pending-sync');

  assert.equal(ctx.store.attachJob(created.id, 'job-1').ok, true);
  const ready = ctx.store.attachTarget(created.id, 'sess-b').record;
  assert.equal(ready.status, 'ready');
  assert.equal(ready.targetSessionId, 'sess-b');

  // 账号不匹配时拒绝进入发送阶段
  assert.equal(ctx.store.markSending(created.id, 'uid-other').ok, false);
  assert.equal(ctx.store.get().status, 'ready');

  const sending = ctx.store.markSending(created.id, 'uid-b');
  assert.equal(sending.ok, true);
  assert.equal(sending.record.status, 'sending');
  // 正在发送时再次标记必须失败，防止重载/并发重复发送
  assert.equal(ctx.store.markSending(created.id, 'uid-b').ok, false);

  const sent = ctx.store.complete(created.id, 'sent', '');
  assert.equal(sent.ok, true);
  assert.equal(sent.record.status, 'sent');
  assert.equal(ctx.store.complete(created.id, 'sent', '').ok, false);
});

test('待续跑记录：复制完成后找不到目标会话 → failed；共享池可直接 ready', (t) => {
  const ctx = tempStore(t);
  const created = ctx.store.create({ sourceUid: 'a', targetUid: 'b', sessionId: 's-1', status: 'pending-sync' });
  const failed = ctx.store.attachTarget(created.id, '').record;
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /未找到目标会话/);

  const direct = ctx.store.create({
    sourceUid: 'a', targetUid: 'b', targetName: 'B', sessionId: 's-1', status: 'ready', targetSessionId: 's-1',
  });
  assert.equal(direct.status, 'ready');
  assert.equal(direct.targetSessionId, 's-1');
  // 新记录覆盖旧记录
  assert.notEqual(ctx.store.get().id, created.id);
});

test('待续跑记录：持久化到磁盘并可在 daemon 重启后恢复', (t) => {
  const ctx = tempStore(t);
  const created = ctx.store.create({
    sourceUid: 'a', targetUid: 'b', targetName: 'B', sessionId: 's-1', status: 'pending-sync',
  });
  ctx.store.attachTarget(created.id, 's-2');
  const reopened = ctx.reopen();
  const record = reopened.get();
  assert.equal(record.id, created.id);
  assert.equal(record.status, 'ready');
  assert.equal(record.targetSessionId, 's-2');
  assert.equal(record.targetName, 'B');
});

test('待续跑记录：ready 等待超时自动失败，发送中超时失败，终态过期自动清理', (t) => {
  const ctx = tempStore(t, { idleTtlMs: 1000, sendingTtlMs: 500, terminalTtlMs: 300 });
  const first = ctx.store.create({ sourceUid: 'a', targetUid: 'b', sessionId: 's-1', status: 'pending-sync' });
  ctx.store.attachTarget(first.id, 's-2');
  ctx.advance(1001);
  assert.equal(ctx.store.get().status, 'failed');

  const second = ctx.store.create({
    sourceUid: 'a', targetUid: 'b', sessionId: 's-3', status: 'ready', targetSessionId: 's-4',
  });
  ctx.store.markSending(second.id, 'b');
  ctx.advance(501);
  const timedOut = ctx.store.get();
  assert.equal(timedOut.status, 'failed');
  assert.match(timedOut.error, /发送结果未确认/);

  ctx.advance(301);
  assert.equal(ctx.store.get(), null);
});

test('待续跑记录：非法会话 ID 与错误状态被拒绝', (t) => {
  const ctx = tempStore(t);
  assert.throws(() => ctx.store.create({ sourceUid: 'a', targetUid: 'b', sessionId: '../x', status: 'pending-sync' }));
  assert.throws(() => ctx.store.create({ sourceUid: 'a', targetUid: 'b', sessionId: 's-1', status: 'ready' }));
  assert.throws(() => ctx.store.create({ sourceUid: 'a', targetUid: 'b', sessionId: 's-1', status: 'sent' }));
});

test('积分轮换候选：阈值 0 时选择余额最多的账号（无限额度优先）', () => {
  const accounts = [
    { uid: 'cur', credits: 0 },
    { uid: 'low', credits: 12 },
    { uid: 'mid', credits: 60 },
    { uid: 'high', credits: 85 },
    { uid: 'dead', credits: 999, expired: true },
  ];
  const plan = selectRotationCandidate(accounts, 'cur', { threshold: 0 });
  assert.equal(plan.candidate.uid, 'high');
  assert.equal(plan.candidate.credits, 85);

  const withUnlimited = accounts.concat([{ uid: 'unl', credits: null, creditUnlimited: true }]);
  assert.equal(selectRotationCandidate(withUnlimited, 'cur', { threshold: 0 }).candidate.uid, 'unl');
  // 0 积分账号不满足 > 0，不会被选中
  assert.equal(selectRotationCandidate([accounts[0], { uid: 'zero', credits: 0 }], 'cur', { threshold: 0 }).candidate, null);
});

test('daemon：切换接口携带 resumeSessionId 时强制同步并回写待续跑记录', () => {
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(daemon, /body\.resumeSessionId/);
  assert.match(daemon, /SELECT id, user_id FROM sessions WHERE id = \? AND deleted_at IS NULL LIMIT 1/);
  assert.match(daemon, /resumeSessionId \|\| autoCopyOpenSessionId/);
  assert.match(daemon, /quotaResumeId: quotaResume \? quotaResume\.id : ''/);
  assert.match(daemon, /settleQuotaResumeForJob\(job\)/);
  const helper = daemon.match(/function settleQuotaResumeForJob\(job\) \{[\s\S]*?\n\}/);
  assert.ok(helper, 'settleQuotaResumeForJob 必须存在');
  assert.match(helper[0], /quotaResumeStore\.attachTarget\(resumeId, targetId\)/);
  assert.match(daemon, /p === '\/api\/accounts\/quota-rotation-candidate'/);
  assert.match(daemon, /computeQuotaRotationCandidate/);
  assert.match(daemon, /p === '\/api\/quota-resume'/);
  assert.match(daemon, /p === '\/api\/quota-resume\/mark-sending'/);
  assert.match(daemon, /p === '\/api\/quota-resume\/complete'/);
  // 共享会话池错误必须落成 failed，不能继续等待
  assert.match(daemon, /共享会话池迁移失败/);
});

test('inject：观察者上报积分耗尽，两种监控路径与常驻观察者都能触发轮换', () => {
  const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(inject, /options\.onQuotaExhausted\(\{/);
  // 观察者原有的模型限流记录逻辑不能因插入积分回调而丢掉 modelId 声明
  assert.match(inject, /var modelId = normalized\.requestModelId \|\| String\(state\.model \|\| state\.modelId \|\| ''\);/);
  assert.match(inject, /onQuotaExhausted: function \(info\)/);
  assert.match(inject, /if \(quotaStopped\) handleQuotaExhaustedSnapshot\(snap, 'controller'\)/);
  assert.match(inject, /if \(quotaStoppedMulti\) \{\s*handleQuotaExhaustedSnapshot\(snapshot, 'multi'\)/);
  assert.match(inject, /function maybeQuotaExhaustedRotate\(snapshot, source\)/);
  assert.match(inject, /\/api\/accounts\/quota-rotation-candidate/);
  assert.match(inject, /resumeSessionId: resumeId/);
  assert.match(inject, /smartRotationBusy \|\| quotaRotationBusy\) return;/);
});

test('inject：重载后轮询待续跑记录，打开会话→标记发送→发送继续执行→回写结果', () => {
  const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = inject.indexOf('function quotaResumeTick(run) {');
  assert.notEqual(start, -1, 'quotaResumeTick 必须存在');
  const block = inject.slice(start, inject.indexOf('function finishQuotaResume(run, status, error)', start));
  assert.match(block, /openCopiedSession\(run\.targetSessionId/);
  assert.match(block, /\/api\/quota-resume\/mark-sending/);
  assert.match(block, /controller\.sendPrompt\(\{ blocks: \[\{ type: 'text', text: AC_CONTINUE_TEXT \}\] \}/);
  assert.match(block, /workdaddy-quota-resume/);
  assert.match(inject, /quotaResumePollTimer = setBuildInterval\(pollQuotaResume, 2000\)/);
  assert.match(inject, /\/api\/quota-resume\/complete/);
  // 发送结果未确认时不得重试，避免重复消息
  assert.match(block, /发送结果未确认，为避免重复消息已停止重试/);
  // 普通「完成后的账号轮换」不得与积分耗尽轮换抢切
  const check = inject.slice(inject.indexOf('function maybeSmartRotate(reason) {'));
  assert.match(check, /quotaRotationBusy/);
});