'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { executeTask, validateTask } = require('../automation.js');
const {
  MODEL_ROLE_PREFIX,
  normalizeAutomationModelId,
  parseAutomationModelRole,
  resolveAutomationModelRole,
  describeModelRoles,
  listAutomationModelsInPage,
  verifyAutomationModel,
} = require('../automation-model.js');
const { summarizeAutomationLedger, evaluateAutomationOutcome } = require('../automation-ledger.js');
const { createRunHistoryStore } = require('../automation-run-store.js');
const { buildCompatReport, summarizeCompatReport, collectTaskModelRoles } = require('../automation-compat.js');
const { compactInjectSource } = require('../inject-optimizer.js');

function makeTask(steps) {
  return validateTask({
    schemaVersion: 3,
    id: 'optimization-behavior-test',
    name: '优化行为测试',
    enabled: true,
    trigger: { type: 'manual' },
    steps,
    onSuccess: [],
    onFailure: [],
  });
}

test('账号台账：logic.catch 仅在 markFailed 时计入失败，forEach 汇总 success/skipped/failed 并给出 partial', async () => {
  const accounts = [{ uid: 'a', nickname: '账号A' }, { uid: 'b', nickname: '账号B' }, { uid: 'c', nickname: '账号C' }];
  const run = await executeTask(makeTask([{
    op: 'account.forEach', accounts: 'all', switch: false,
    condition: { left: '{{account.uid}}', operator: 'notEquals', right: 'c' },
    steps: [{
      op: 'logic.catch', markFailed: true,
      steps: [{ op: 'logic.if', condition: { left: '{{account.uid}}', operator: 'equals', right: 'a' },
        then: [{ op: 'logic.assert', condition: { left: false, operator: 'truthy' }, message: '发送失败' }] }],
      onError: [{ op: 'log.write', message: '已记录失败' }],
    }],
  }]), {
    listAccounts: async () => accounts,
    currentAccount: async () => accounts[0],
  });
  assert.equal(run.ok, true);
  assert.deepEqual(run.ledger.summary, {
    total: 3, success: 1, skipped: 1, failed: 1, loopIndex: 0, switched: false, status: 'partial',
    failedAccounts: [{ uid: 'a', nickname: '账号A', error: '发送失败' }],
  });
  assert.equal(evaluateAutomationOutcome(run, null), 'partial');
  const loop = run.ledger.loops[0];
  assert.deepEqual(loop.accounts.map((item) => [item.uid, item.status]), [['a', 'failed'], ['b', 'success'], ['c', 'skipped']]);
  assert.ok(loop.accounts.every((item) => item.durationMs >= 0));

  // 旧语义：没有 markFailed 的 catch 仍是吞掉错误并记为成功，不改变已有任务。
  const legacy = await executeTask(makeTask([{
    op: 'account.forEach', accounts: 'all', switch: false,
    steps: [{
      op: 'logic.catch',
      steps: [{ op: 'logic.assert', condition: { left: false, operator: 'truthy' }, message: '旧任务失败' }],
      onError: [{ op: 'log.write', message: '已忽略' }],
    }],
  }]), { listAccounts: async () => [{ uid: 'a' }], currentAccount: async () => ({ uid: 'a' }) });
  assert.equal(legacy.ledger.summary.failed, 0);
  assert.equal(legacy.ledger.summary.success, 1);
  assert.equal(evaluateAutomationOutcome(legacy, null), 'success');
});

test('账号台账：全部账号失败判定 failed；未捕获异常也携带已有账号台账', async () => {
  const run = await executeTask(makeTask([{
    op: 'account.forEach', accounts: 'all', switch: false,
    steps: [{ op: 'logic.catch', markFailed: true, steps: [{ op: 'logic.assert', condition: { left: false, operator: 'truthy' }, message: '失败' }] }],
  }]), { listAccounts: async () => [{ uid: 'a' }, { uid: 'b' }], currentAccount: async () => ({ uid: 'a' }) });
  assert.equal(run.ledger.summary.status, 'failed');
  assert.equal(run.ledger.summary.failed, 2);
  assert.equal(evaluateAutomationOutcome(run, null), 'failed');

  await assert.rejects(
    executeTask(makeTask([{
      op: 'account.forEach', accounts: 'all', switch: false,
      steps: [{ op: 'logic.assert', condition: { left: false, operator: 'truthy' }, message: '未捕获失败' }],
    }]), { listAccounts: async () => [{ uid: 'a' }], currentAccount: async () => ({ uid: 'a' }) }),
    (error) => {
      assert.equal(error.message, '未捕获失败');
      assert.equal(error.automationLedger.summary.failed, 1);
      assert.equal(evaluateAutomationOutcome(null, error), 'failed');
      return true;
    }
  );
});

test('session.wait：mode=accepted 立即接受回执并返回，不等待回复；非法 mode 在校验阶段拒绝', async () => {
  const calls = [];
  const run = await executeTask(makeTask([
    { op: 'session.create', message: '1+1=', model: 'role:daily-flash', saveAs: 'receipt' },
    { op: 'session.wait', mode: 'accepted', receipt: '{{receipt}}' },
  ]), {
    currentAccount: async () => ({ uid: 'a' }),
    sessionAction: async (op, detail) => {
      calls.push([op, detail]);
      if (op === 'session.create') {
        assert.equal(detail.model, 'role:daily-flash');
        return { ok: true, userMessageId: 'u1', conversationId: 'c1', accountUid: 'a', requestId: 'r1' };
      }
      if (op === 'session.wait') return { ok: true, accepted: true, conversationId: 'c1', userMessageId: 'u1' };
      throw new Error('unexpected ' + op);
    },
  });
  assert.equal(run.ok, true);
  assert.deepEqual(run.result, { ok: true, accepted: true, conversationId: 'c1', userMessageId: 'u1' });
  assert.equal(calls.filter(([op]) => op === 'session.wait').length, 1);
  assert.equal(calls[1][1].mode, 'accepted');
  assert.throws(() => validateTask({
    schemaVersion: 3, id: 'bad-wait', name: 'bad', enabled: true, trigger: { type: 'manual' },
    steps: [{ op: 'session.wait', mode: 'later' }], onSuccess: [], onFailure: [],
  }), /mode 仅支持 complete 或 accepted/);
  assert.throws(() => validateTask({
    schemaVersion: 3, id: 'bad-catch', name: 'bad', enabled: true, trigger: { type: 'manual' },
    steps: [{ op: 'logic.catch', markFailed: 'yes', steps: [] }], onSuccess: [], onFailure: [],
  }), /markFailed 必须是布尔值/);
});

test('模型角色：规范化、优先 ID、显示名回退、禁用跳过与不可用报错', () => {
  assert.equal(parseAutomationModelRole('role:daily-flash'), 'daily-flash');
  assert.equal(parseAutomationModelRole('hy4.1-flash'), null);
  assert.equal(normalizeAutomationModelId('role:Daily-Flash'), 'role:daily-flash');
  assert.throws(() => normalizeAutomationModelId('role:not-a-role'), /未知模型角色/);

  const preferred = resolveAutomationModelRole(MODEL_ROLE_PREFIX + 'daily-flash', [
    { id: 'hy4flash-exp', name: 'Hy4.1 flash', disabled: false },
    { id: 'hy4.1-flash', name: 'Hy4.1 flash', disabled: false },
  ]);
  assert.deepEqual(preferred, { role: 'daily-flash', model: 'hy4.1-flash', displayName: 'Hy4.1 flash', matchedBy: 'preferred' });

  const skippedDisabled = resolveAutomationModelRole('daily-flash', [
    { id: 'hy4.1-flash', name: 'Hy4.1 flash', disabled: true },
    { id: 'hy4flash-exp', name: 'Hy4.1 flash', disabled: false },
  ]);
  assert.equal(skippedDisabled.model, 'hy4flash-exp');

  const renamed = resolveAutomationModelRole('role:daily-flash', [
    { id: 'brand-new-id', name: 'Hy4.2 flash', disabled: false },
  ]);
  assert.equal(renamed.model, 'brand-new-id');
  assert.equal(renamed.matchedBy, 'name');

  assert.throws(() => resolveAutomationModelRole('role:daily-flash', [{ id: 'deep-model', name: '深度思考' }]), /当前不可用/);
  const roles = describeModelRoles([{ id: 'hy4.1-flash', name: 'Hy4.1 flash' }, { id: 'fast-model', name: 'Fast' }]);
  assert.equal(roles.find((item) => item.role === 'daily-flash').ok, true);
  assert.equal(roles.find((item) => item.role === 'deep').ok, false);
});

test('假 WorkBuddy DOM：verify 以渲染名称为准，listAutomationModelsInPage 能读取菜单并关闭', async (t) => {
  const models = [{ id: 'hy4.1-flash', name: 'Hy4.1 flash' }, { id: 'deep-model', name: '深度思考', disabled: true }];
  let popoverOpen = false;
  const trigger = {
    innerText: 'Hy4.1 flash',
    getBoundingClientRect: () => ({ width: 100, height: 30 }),
    click() { popoverOpen = !popoverOpen; },
  };
  const items = models.map((model) => {
    const el = {};
    el['__reactFiber$test'] = { memoizedProps: { option: model, isSelected: model.id === 'hy4.1-flash', onSelect() {} }, return: null };
    return el;
  });
  const doc = {
    querySelectorAll(selector) {
      if (selector === 'button.cr-model-selector__trigger') return [trigger];
      if (selector === '.cr-model-selector__item') return popoverOpen ? items : [];
      if (selector === 'button.conversation-list-tab-button.active') return [{ getAttribute: () => '新建任务', textContent: '新建任务' }];
      return [];
    },
    querySelector(selector) {
      if (selector === '.cr-model-selector__popover') return popoverOpen ? {} : null;
      if (selector === 'button.conversation-list-tab-button.active') return { getAttribute: () => '新建任务', textContent: '新建任务' };
      return null;
    },
    dispatchEvent() {},
  };
  const win = { localStorage: { getItem: () => JSON.stringify({ id: 'hy4flash-free' }) } };
  const originalDocument = global.document;
  const originalWindow = global.window;
  const originalMessageChannel = global.MessageChannel;
  t.after(() => { global.document = originalDocument; global.window = originalWindow; global.MessageChannel = originalMessageChannel; });
  global.document = doc;
  global.window = win;
  if (typeof global.MessageChannel === 'undefined') {
    global.MessageChannel = class { constructor() { this.port1 = {}; this.port2 = { postMessage: () => setTimeout(() => this.port1.onmessage && this.port1.onmessage(), 0) }; } };
  }
  assert.equal((verifyAutomationModel.toString().includes('renderedName')), true);
  const evaluateVerify = (args) => new Function('document', 'window', 'return (' + verifyAutomationModel.toString() + ')(' + JSON.stringify(args) + ')')(doc, win);
  assert.equal(evaluateVerify({ model: 'hy4.1-flash', accountUid: 'u1', displayName: 'Hy4.1 flash' }), true, '渲染名称匹配即确认，不因旧 localStorage 拒绝');
  trigger.innerText = '深色模式';
  assert.equal(evaluateVerify({ model: 'hy4.1-flash', accountUid: 'u1', displayName: 'Hy4.1 flash' }), false, '渲染名称不匹配时不确认');
  trigger.innerText = 'Hy4.1 flash';
  const listed = await new Function('document', 'window', 'return (' + listAutomationModelsInPage.toString() + ')()'.replace('()()', ')()'))(doc, win).catch(async () => {
    return await listAutomationModelsInPage();
  });
  assert.deepEqual(listed.map((item) => [item.id, item.disabled]), [['hy4.1-flash', false], ['deep-model', true]]);
  assert.equal(popoverOpen, false, '读取后要关闭模型菜单');
});

test('模型选择页函数：listAutomationModelsInPage 在最小假 DOM 上可直接执行', async (t) => {
  const models = [{ id: 'hy4.1-flash', name: 'Hy4.1 flash' }];
  let open = false;
  const trigger = { innerText: 'Hy4.1 flash', getBoundingClientRect: () => ({ width: 100, height: 30 }), click() { open = !open; } };
  const items = [{ __reactFiber$test: { memoizedProps: { option: models[0], isSelected: true, onSelect() {} }, return: null } }];
  const doc = {
    querySelectorAll: (selector) => selector === 'button.cr-model-selector__trigger' ? [trigger] : selector === '.cr-model-selector__item' ? (open ? items : []) : [],
    querySelector: (selector) => selector === '.cr-model-selector__popover' ? (open ? {} : null) : null,
    dispatchEvent() {},
  };
  const originalDocument = global.document;
  const originalMessageChannel = global.MessageChannel;
  t.after(() => { global.document = originalDocument; global.MessageChannel = originalMessageChannel; });
  global.document = doc;
  if (typeof global.MessageChannel === 'undefined') {
    global.MessageChannel = class { constructor() { this.port1 = {}; this.port2 = { postMessage: () => setTimeout(() => this.port1.onmessage && this.port1.onmessage(), 0) }; } };
  }
  const result = await listAutomationModelsInPage();
  assert.deepEqual(result, [{ id: 'hy4.1-flash', name: 'Hy4.1 flash', disabled: false, isSelected: true }]);
  assert.equal(open, false);
});

test('运行历史：原子持久化、截断、日志结构、清空任务与损坏文件容错', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-run-history-'));
  const file = path.join(dir, 'history.json');
  try {
    const store = createRunHistoryStore({ filePath: file, maxRuns: 3, maxLogs: 20 });
    for (let i = 0; i < 4; i++) {
      store.append({
        id: 'r' + i, taskId: 't1', taskName: '任务', status: i === 1 ? 'partial' : 'success',
        startedAt: 1000 + i, finishedAt: 1100 + i, error: '', logs: Array.from({ length: 25 }, (_, j) => ({ at: j, message: 'line ' + j })),
        summary: { total: 2, success: 1, skipped: 0, failed: 1, status: 'partial', failedAccounts: [{ uid: 'a', nickname: 'A', error: 'x' }] },
        result: { ok: true, result: 'large-ignored', context: { vars: { big: 'x'.repeat(1000) } }, ledger: { loops: [{ index: 0, accounts: [] }], summary: { total: 2, success: 1, skipped: 0, failed: 1, status: 'partial' } } },
      });
    }
    assert.equal(store.list().length, 3);
    assert.deepEqual(store.list().map((run) => run.id), ['r1', 'r2', 'r3']);
    const partial = store.get('r1');
    assert.equal(partial.logs.length, 20);
    assert.deepEqual(partial.logs[0], { at: 5, message: 'line 5' });
    assert.equal(partial.result.context, undefined);
    assert.equal(partial.summary.failed, 1);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).runs.length, 3);
    assert.equal(store.clearTask('t1'), 3);
    assert.equal(store.list().length, 0);
    assert.equal(createRunHistoryStore({ filePath: file }).list().length, 0);

    fs.writeFileSync(file, '{broken', 'utf8');
    assert.deepEqual(createRunHistoryStore({ filePath: file }).list(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('兼容性自检：健康报告为 ok，缺 daily-flash 为 warn，CDP 断开为 fail，并汇总任务角色', () => {
  const healthy = buildCompatReport({
    version: '5.2.11', cdpConnected: true, widget: { present: true },
    models: { options: [{ id: 'hy4.1-flash', name: 'Hy4.1 flash' }, { id: 'fast-model', name: '快速' }] },
    accounts: { total: 11, invalid: 0 }, inject: { bytes: 1_300_000, files: 10 },
    taskModelRoles: ['role:daily-flash'], checkedAt: 123,
  });
  assert.equal(healthy.level, 'ok');
  assert.equal(healthy.ok, true);
  assert.equal(summarizeCompatReport(healthy), '兼容性正常');
  const warn = buildCompatReport({
    cdpConnected: true, widget: { present: true }, models: { options: [{ id: 'fast-model', name: '快速' }] },
    accounts: { total: 1, invalid: 0 }, inject: { bytes: 100, files: 1 },
  });
  assert.equal(warn.level, 'warn');
  assert.match(summarizeCompatReport(warn), /daily-flash/);
  const fail = buildCompatReport({ cdpConnected: false, widget: { present: false }, models: { options: null }, accounts: { total: 0, invalid: 0 }, inject: { bytes: 100, files: 1 } });
  assert.equal(fail.level, 'fail');
  assert.equal(fail.ok, false);
  const roles = collectTaskModelRoles([{ steps: [{ op: 'session.create', model: 'role:daily-flash' }, { op: 'logic.if', then: [{ op: 'session.send', model: 'role:deep' }] }] }]);
  assert.deepEqual(roles.sort(), ['role:daily-flash', 'role:deep']);
});

test('注入脚本减负：去缩进与整行注释，但保留模板字符串/字符串/正则原文且结果可解析', () => {
  const sample = [
    'function demo() {',
    '  // 整行注释应移除',
    '  const text = `line1',
    '    indented ${ { a: `nested',
    '      keep` } }',
    '  `;',
    '  const str = "keep // and indentation";',
    '  const re = /["\'`]/g;',
    '  /* block',
    '     keep */',
    '  return { text, str, re };',
    '}',
  ].join('\n');
  const result = compactInjectSource(sample);
  assert.ok(result.removedLines >= 1);
  assert.ok(result.removedIndentChars > 0);
  assert.equal(result.source.includes('整行注释应移除'), false);
  assert.match(result.source, /`line1\n    indented \$\{ \{ a: `nested\n      keep` \} \}\n  `/);
  assert.match(result.source, /"keep \/\/ and indentation"/);
  assert.match(result.source, /\/\["\'`\]\/g/);
  new vm.Script(result.source);
  const demo = new Function(result.source + '\nreturn demo();')();
  assert.equal(demo.text, 'line1\n    indented [object Object]\n  ');
  assert.equal(demo.str, 'keep // and indentation');

  const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8');
  const compacted = compactInjectSource(injectSource);
  assert.ok(compacted.source.length < injectSource.length);
  assert.doesNotThrow(() => new vm.Script(compacted.source));
});

test('daemon 接线：运行历史、partial 判定、并发状态预取、模型角色与 accepted 等待均已接入', () => {
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8');
  assert.match(daemon, /automationRunHistoryStore\.append\(run\)/);
  assert.match(daemon, /automationRunHistoryStore\.clearTask\(taskId\)/);
  assert.match(daemon, /const outcome = evaluateAutomationOutcome\(result, null\)/);
  assert.match(daemon, /accountStatus: runAccountStatus/);
  assert.match(daemon, /account:status:prefetch:/);
  assert.match(daemon, /resolveAutomationModelRole\(roleModel, catalog\)/);
  assert.match(daemon, /mode === 'accepted'/);
  assert.match(daemon, /\/api\/automations\/history/);
  assert.match(daemon, /\/api\/automations\/compat/);
  assert.match(daemon, /require\('\.\/inject-optimizer\.js'\)/);
});
