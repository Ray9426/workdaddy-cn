'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { createQuotaResumeStore } = require('../quota-resume.js');
const { selectRotationCandidate } = require('../rotation-plan.js');
const limitCodes = require('../model-limit-codes.js');

function loadAutoContinueHelpers() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('// WorkBuddy 5.13.2 error-code semantics');
  const end = source.indexOf('// Cap statistics have their own read-only subscription.', start);
  assert.ok(start > 0 && end > start, 'normalizeAutoContinueError 源码切片失败');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end), sandbox, { filename: 'inject-quota-codes.js' });
  return sandbox;
}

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

test('5.13.2 错误码：6000 频率限流不换号，模型限额码与积分/额度码都判定为耗尽', () => {
  const helpers = loadAutoContinueHelpers();
  const normalize = helpers.normalizeAutoContinueError;
  const kind = helpers.autoContinueExhaustionKind;

  const rate = normalize({ code: 429, message: '请求过于频繁，请稍候再发送', terminal: { bizCode: 6000 } });
  assert.equal(rate.code, 6000);
  assert.equal(rate.rateLimited, true);
  assert.equal(rate.usageLimited, false);
  assert.equal(rate.quotaExhausted, false);
  assert.equal(kind(rate), '');

  for (const code of [6003, 6004, 6007, 6008, 14024]) {
    const hit = normalize({
      code: 429, message: '当前模型用量已达今日上限，请切换模型或稍后重试。',
      requestModelId: 'hy3', terminal: { bizCode: code },
    });
    assert.equal(hit.code, code);
    assert.equal(hit.usageLimited, true, String(code));
    assert.equal(hit.quotaExhausted, false, String(code));
    assert.equal(hit.rateLimited, false, String(code));
    assert.equal(hit.requestModelId, 'hy3');
    assert.equal(kind(hit), 'model-usage-limited', String(code));
  }
  for (const code of [14001, 14012, 14013, 14014, 14018, 14019, 14022, 14023, 11145]) {
    const hit = normalize({ code: 429, message: '积分已用完', terminal: { bizCode: code } });
    assert.equal(hit.code, code);
    assert.equal(hit.quotaExhausted, true, String(code));
    assert.equal(hit.usageLimited, false, String(code));
    assert.equal(hit.rateLimited, false, String(code));
    assert.equal(kind(hit), 'quota-exhausted', String(code));
  }
  // 纯 429 仍按频率限流处理，不会被误当成耗尽去换号
  const generic429 = normalize({ code: 429, message: 'Too Many Requests' });
  assert.equal(generic429.rateLimited, true);
  assert.equal(kind(generic429), '');
  // 没有业务码时按官方文案兜底
  assert.equal(normalize({ code: 429, message: '当前模型用量已达今日上限，请切换模型或稍后重试。' }).usageLimited, true);
  assert.equal(normalize({ code: 429, message: '积分已用完' }).quotaExhausted, true);
  assert.equal(normalize({ code: 429, message: '该模型已到达使用限额，请切换其他模型或联系企业管理员调整额度。' }).usageLimited, true);
  // 常量与 daemon 侧共享模块保持一致
  const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const setBlock = inject.match(/var AUTO_CONTINUE_MODEL_LIMIT_CODES = \{([^}]+)\};/);
  assert.ok(setBlock, 'AUTO_CONTINUE_MODEL_LIMIT_CODES 必须存在');
  const injectCodes = (setBlock[1].match(/\d+/g) || []).map(Number).sort((a, b) => a - b);
  assert.deepEqual(injectCodes, [...limitCodes.MODEL_RATE_LIMIT_REASON_CODES].sort((a, b) => a - b));
});

test('5.13.2 限额模型耗尽续跑：观察者/两种监控/轮换都放行，并带 modelId 与 resumeKind', () => {
  const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(inject, /function autoContinueExhaustionKind\(snapshot\)/);
  assert.match(inject, /if \(!autoContinueExhaustionKind\(snapshot\)\) return;/);
  assert.match(inject, /if \(\(normalized\.quotaExhausted \|\| normalized\.usageLimited\) && !normalized\.rateLimited &&/);
  assert.match(inject, /kind: normalized\.usageLimited \? 'model-usage-limited' : 'quota-exhausted'/);
  assert.match(inject, /limitType: normalized\.usageLimited \? 'usage' : \(normalized\.rateLimited \? 'frequency' : ''\)/);
  assert.match(inject, /if \(!AUTO_CONTINUE_MODEL_LIMIT_CODES\[code\]\) return;/);
  assert.match(inject, /var candidateBody = \{ currentUid: uid \};/);
  assert.match(inject, /if \(limitModelId\) candidateBody\.modelId = limitModelId;/);
  assert.match(inject, /resumeKind: exhaustedKind/);
  assert.match(inject, /function quotaResumeKindLabel\(kind\)/);
  assert.match(inject, /'当前模型已用完限额，正在选择可用账号…'/);
  // 语义修正：频率/用量不能再按旧版写反
  assert.match(inject, /function modelLimitIsFrequency\(record\)/);
  assert.match(inject, /return code === 6000;/);

  const daemon = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(daemon, /computeQuotaRotationCandidate\(currentUid, \{ modelId: requestedModelId \}\)/);
  assert.match(daemon, /CREDIT_USAGE_STORE\.listModelRateLimits\(accounts\.map\(\(account\) => account\.uid\), Date\.now\(\)\)/);
  assert.match(daemon, /if \(hit\) account\.modelLimited = true;/);
  assert.match(daemon, /isSupportedModelRateLimitCode\(reasonCode\)/);
});

test('限额模型候选避让：同一模型已限额的账号让位，全部避让时回退完整候选池', () => {
  const accounts = [
    { uid: 'cur', credits: 0 },
    { uid: 'model-blocked', credits: 90, modelLimited: true },
    { uid: 'backup', credits: 40 },
  ];
  const plan = selectRotationCandidate(accounts, 'cur', { threshold: 0 });
  assert.equal(plan.candidate.uid, 'backup');
  assert.equal(plan.candidate.modelLimited, false);
  assert.equal(plan.modelLimitedExcluded, 1);

  const allBlocked = selectRotationCandidate([
    { uid: 'cur', credits: 0 },
    { uid: 'blocked', credits: 90, modelLimited: true },
  ], 'cur', { threshold: 0 });
  assert.equal(allBlocked.candidate.uid, 'blocked');
  assert.equal(allBlocked.candidate.modelLimited, true);
  assert.equal(allBlocked.modelLimitedExcluded, 1);
});

test('限额模型待续跑记录保留 kind，重启后可读回', (t) => {
  const ctx = tempStore(t);
  const created = ctx.store.create({
    sourceUid: 'a', targetUid: 'b', targetName: 'B', sessionId: 's-1', status: 'ready',
    targetSessionId: 's-1', kind: 'model-usage-limited',
  });
  assert.equal(created.kind, 'model-usage-limited');
  assert.equal(ctx.store.get().kind, 'model-usage-limited');
  assert.equal(ctx.reopen().get().kind, 'model-usage-limited');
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