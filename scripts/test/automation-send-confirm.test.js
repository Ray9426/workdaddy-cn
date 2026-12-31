'use strict';

// 自动化发送链路回归（2026-12-23「原输入框草稿已保存到暂存」卡住事故）：
//  1. 点击发送后不能只看 2 秒内输入框是否清空：WorkBuddy 的 executeSend 先置 phase=sending
//     并保留草稿（preserveDraftUntilSuccess），切号后主进程冷启动能把 createTask 拖到数秒；
//     必须等 sending 结束，只有回到 idle/'' 且仍有内容才判「点击未生效」。
//  2. 发送没被确认时，要把本轮残留在首页输入框里的消息清掉，避免切号后被下个账号恢复成草稿。
//  3. 清空首页草稿要有重试与官方 composer store 兜底。
//  4. 模型菜单 onSelect 之后要等 popover 真正卸载再点 trigger，避免把菜单重新打开盖住输入框。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
const modelSource = fs.readFileSync(path.join(__dirname, '..', 'automation-model.js'), 'utf8').replace(/\r\n/g, '\n');

function extractTemplate(name) {
  const marker = 'const ' + name + ' = `';
  const start = daemonSource.indexOf(marker);
  assert.ok(start >= 0, 'daemon.js 缺少模板 ' + name);
  const bodyStart = start + marker.length;
  const end = daemonSource.indexOf('`;', bodyStart);
  assert.ok(end > bodyStart, '模板 ' + name + ' 未闭合');
  return daemonSource.slice(bodyStart, end);
}

function compileExpression(name) {
  // 模板里有 \\u 之类的双重转义，借一层模板字面量还原成浏览器端实际执行的源码。
  return new Function('return `' + extractTemplate(name) + '`')();
}

function fakeEditor(options = {}) {
  const text = options.text || '';
  const clone = { querySelectorAll: () => [], innerText: text, textContent: text };
  const editor = {
    tagName: options.tagName || 'DIV',
    value: text,
    parentElement: null,
    getBoundingClientRect: () => ({ width: 320, height: 40, top: 480, bottom: 520 }),
    cloneNode: () => clone,
    querySelector: () => null,
    closest: (selector) => (options.inHome && selector === '.wb-home-composer' ? {} : null),
  };
  if (options.store !== false) {
    const store = {
      getSnapshot: () => ({ status: { phase: options.phase || '' } }),
      api: { getDraft: () => ({ blocks: [] }), clear: options.clear },
    };
    editor['__reactFiber$test'] = { memoizedProps: { store }, return: null };
  }
  return editor;
}

test('composer-after-submit：发送处理中（phase=sending）即使输入框仍有内容也会如实带回 sending', () => {
  const expr = compileExpression('submittedComposerExpr');
  const run = (document) => new Function('document', 'return ' + expr)(document);

  const sending = run({ querySelectorAll: () => [fakeEditor({ text: '1+1=', phase: 'sending' })] });
  assert.deepEqual(sending, { ok: true, hasContent: true, phase: 'sending' });

  const idleWithText = run({ querySelectorAll: () => [fakeEditor({ text: '1+1=', phase: 'idle' })] });
  assert.deepEqual(idleWithText, { ok: true, hasContent: true, phase: 'idle' });

  const cleared = run({ querySelectorAll: () => [fakeEditor({ text: '', phase: 'idle' })] });
  assert.equal(cleared.hasContent, false);

  const noStore = run({ querySelectorAll: () => [fakeEditor({ text: 'x', store: false })] });
  assert.deepEqual(noStore, { ok: true, hasContent: true, phase: '' });
});

test('发送确认：phase 还是 sending 就继续等，只有非 sending 且连续有内容才判失败', () => {
  const start = daemonSource.indexOf('const submittedComposerExpr = `');
  assert.ok(start > 0, '缺少 submittedComposerExpr');
  const tail = daemonSource.slice(start, daemonSource.indexOf('const result = { sent: true', start));
  assert.match(tail, /submitState\.phase === 'sending'/, '必须识别 phase=sending 并继续等待');
  assert.match(tail, /submitDeadline = Date\.now\(\) \+ 25000/, '等待窗口必须覆盖切号后的冷启动拥塞');
  assert.match(tail, /notSendingStreak >= 10/, '非 sending 状态要有连续观察阈值，避免首帧误判');
  assert.match(tail, /发送仍在处理中（已等待 25 秒）/, 'sending 超时要给出可区分的报错');
  assert.doesNotMatch(tail, /for \(let attempt = 0; attempt < 20; attempt\+\+\)/, '旧的固定 2 秒确认窗口必须移除');
});

test('首页草稿兜底清空：走官方 composer store，仅在新建任务页生效', () => {
  const match = daemonSource.match(/function automationStoreClearComposerExpression\(\) \{\n  return `([\s\S]*?)`;\n\}/);
  assert.ok(match, '缺少 automationStoreClearComposerExpression');
  const expr = new Function('return `' + match[1] + '`')();
  const visible = () => ({ display: 'block', visibility: 'visible' });
  const run = (doc) => new Function('document', 'getComputedStyle', 'return ' + expr)(doc, visible);

  const calls = [];
  const editor = fakeEditor({ text: '1+1=', inHome: true, clear: (options) => calls.push(options) });
  const doc = {
    querySelectorAll(selector) {
      if (selector === 'button.conversation-list-tab-button.active') {
        return [{ getAttribute: () => '新建任务', innerText: '新建任务' }];
      }
      return [editor];
    },
  };
  assert.deepEqual(run(doc), { ok: true });
  assert.deepEqual(calls, [{ keepSelections: true }]);

  const notNewTask = run({
    querySelectorAll(selector) {
      if (selector === 'button.conversation-list-tab-button.active') {
        return [{ getAttribute: () => '会话', innerText: '会话' }];
      }
      return [editor];
    },
  });
  assert.deepEqual(notNewTask, { ok: false, error: 'not-new-task' });
  assert.equal(calls.length, 1, '非新建任务页不得调用 store.api.clear');

  const noClear = run({
    querySelectorAll(selector) {
      if (selector === 'button.conversation-list-tab-button.active') {
        return [{ getAttribute: () => '新建任务', innerText: '' }];
      }
      return [fakeEditor({ text: '1+1=', inHome: true })];
    },
  });
  assert.deepEqual(noClear, { ok: false, error: 'no-store' });
});

test('新建任务清空草稿：键盘命令带焦点校验并重试，失败再走 store 兜底', () => {
  const start = daemonSource.indexOf('async function ensureAutomationNewTask(options = {}) {');
  const end = daemonSource.indexOf('async function clearAutomationLeftoverMessage', start);
  assert.ok(start > 0 && end > start, '缺少 ensureAutomationNewTask 边界');
  const block = daemonSource.slice(start, end);
  assert.match(block, /let cleared = await keyClearAutomationComposer\(options\);/);
  assert.match(block, /if \(!cleared\) cleared = await keyClearAutomationComposer\(options\);/);
  assert.match(block, /storeClearAutomationComposer\(\)/, '键盘清不掉时要有官方 store 兜底');
  assert.match(block, /await sleep\(650\)/, '清空后要等防抖持久化再复核一次');

  const helperStart = daemonSource.indexOf('async function keyClearAutomationComposer(options) {');
  assert.ok(helperStart > 0, '缺少 keyClearAutomationComposer');
  const helper = daemonSource.slice(helperStart, daemonSource.indexOf('async function ensureAutomationNewTask', helperStart));
  assert.match(helper, /surface\.composerFocused/, '发键盘命令前必须确认焦点在输入框');
  assert.match(helper, /surface\.selectionInComposer/, '发键盘命令前必须确认选区在输入框');
  const surfaceFn = daemonSource.slice(daemonSource.indexOf('function automationAgentSurfaceExpression('), daemonSource.indexOf('async function readAutomationAgentSurface('));
  assert.match(surfaceFn, /composerFocused:composerFocused/);
  assert.match(surfaceFn, /selectionInComposer:selectionInComposer/);
  assert.match(surfaceFn, /composerTextarea:!!composer/);
});

test('发送未确认：session.create 在 finally 前清理本轮残留消息', () => {
  const start = daemonSource.indexOf('const sessionAction = async (op, detail) => {');
  const end = daemonSource.indexOf('const runDeps = {', start);
  assert.ok(start > 0 && end > start, '缺少 sessionAction 边界');
  const block = daemonSource.slice(start, end);
  assert.match(block, /\} catch \(error\) \{[\s\S]*if \(op === 'session\.create' && sendSubmitted && !isCancelled\(\)\)/);
  assert.match(block, /clearAutomationLeftoverMessage\(detail\.message\)/);
  assert.match(block, /session:cleanup:composer-cleared/);
  // 清理只针对与本轮消息完全一致的残留文本，不能误删用户内容
  const helperStart = daemonSource.indexOf('async function clearAutomationLeftoverMessage(expectedText) {');
  const helper = daemonSource.slice(helperStart, daemonSource.indexOf('\n}\n', helperStart) + 3);
  assert.match(helper, /before !== expected\) return \{ skipped: true/);
  assert.match(helper, /storeClearAutomationComposer\(\)/);
});

test('模型菜单关闭：onSelect 后用不受定时器节流的让出（yieldTask）等 popover 卸载，再点 trigger + Escape 兜底', () => {
  const finallyAt = modelSource.indexOf('} finally {');
  assert.ok(finallyAt > 0, '缺少 finally');
  const block = modelSource.slice(finallyAt, modelSource.indexOf('function verifyAutomationModel', finallyAt));
  const waitAt = block.indexOf('await yieldTask()');
  const clickAt = block.indexOf('trigger.click()');
  assert.ok(waitAt > 0 && clickAt > waitAt, '必须先等 React 提交并卸载 popover，再考虑点 trigger');
  assert.match(block, /Escape/);
  // 最小化/隐藏窗口下 setTimeout 被节流到 ~1s/次，finally 里再用 sleep 循环会把 CDP evaluate 拖超时
  assert.doesNotMatch(block, /await sleep\(/, 'finally 里不能用受节流的 setTimeout 等待');
  assert.match(modelSource, /const yieldTask = \(\) => new Promise\(\(resolve\) => \{[\s\S]*?MessageChannel/);
});

test('新建任务模型偏好修复：页面回退显示目标模型但 localStorage 仍是失效旧 ID 时强制重选并写回', async (t) => {
  const { selectAutomationModel } = require('../automation-model.js');
  const makeEnv = ({ storedId, uiModelId }) => {
    const key = 'cb-newtask:model:u-stale';
    const models = [
      { id: 'fast-model', name: '快速' },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
      { id: 'hy4.1-flash', name: 'Hy4.1 flash' },
    ];
    let stored = JSON.stringify({ id: storedId });
    let popoverOpen = false;
    let selectCalls = 0;
    const trigger = {
      innerText: (models.find((m) => m.id === uiModelId) || {}).name || '',
      getBoundingClientRect: () => ({ width: 100, height: 30 }),
      click() { popoverOpen = true; },
    };
    const doc = {
      querySelectorAll(selector) {
        if (selector === 'button.cr-model-selector__trigger') return [trigger];
        if (selector === 'button.conversation-list-tab-button.active') return [{ getAttribute: () => '新建任务', textContent: '新建任务' }];
        if (selector === '.cr-model-selector__item') {
          if (!popoverOpen) return [];
          return models.map((m) => {
            const element = {};
            element['__reactFiber$test'] = {
              memoizedProps: {
                option: m,
                isSelected: m.id === uiModelId,
                onSelect() {
                  selectCalls += 1;
                  stored = JSON.stringify({ id: m.id, isThinking: true });
                  trigger.innerText = m.name;
                  popoverOpen = false;
                },
              },
              return: null,
            };
            return element;
          });
        }
        return [];
      },
      querySelector(selector) {
        if (selector === '.cr-model-selector__popover') return popoverOpen ? {} : null;
        if (selector === 'button.conversation-list-tab-button.active') return { getAttribute: () => '新建任务', textContent: '新建任务' };
        return null;
      },
    };
    const win = { localStorage: {
      getItem: (k) => (k === key ? stored : null),
      setItem: (k, v) => { if (k === key) stored = v; },
      removeItem: (k) => { if (k === key) stored = null; },
    } };
    return { key, doc, win, getStored: () => stored, getSelectCalls: () => selectCalls };
  };
  const originalDocument = global.document;
  const originalWindow = global.window;
  t.after(() => { global.document = originalDocument; global.window = originalWindow; });

  const stale = makeEnv({ storedId: 'hy4flash-free', uiModelId: 'hy4.1-flash' });
  global.document = stale.doc;
  global.window = stale.win;
  const repaired = await selectAutomationModel({ model: 'hy4.1-flash', accountUid: 'u-stale' });
  assert.equal(repaired.changed, false, '界面本来就是目标模型，不应记作用户可见的切换');
  assert.equal(stale.getSelectCalls(), 1, '持久化旧 ID 与目标不一致时必须重新调用 onSelect 写回');
  assert.equal(JSON.parse(stale.getStored()).id, 'hy4.1-flash');

  const switching = makeEnv({ storedId: 'deepseek-v4.1-flash', uiModelId: 'deepseek-v4.1-flash' });
  global.document = switching.doc;
  global.window = switching.win;
  const switched = await selectAutomationModel({ model: 'hy4.1-flash', accountUid: 'u-stale' });
  assert.equal(switched.changed, true);
  assert.equal(switching.getSelectCalls(), 1);
  assert.equal(JSON.parse(switching.getStored()).id, 'hy4.1-flash');
});

test('启动骨架遮罩：窗口最小化时摘掉 #skeleton-root / #sk-overlay，不依赖 rAF', () => {
  // 1) 表达式本身在假 DOM 上可用
  const match = daemonSource.match(/function automationDismissSkeletonExpression\(\) \{\n  return `([\s\S]*?)`;\n\}/);
  assert.ok(match, '缺少 automationDismissSkeletonExpression');
  const expr = new Function('return `' + match[1] + '`')();
  let skEl = { style: { display: '' }, getClientRects: () => [{ width: 10 }] };
  const ovEl = { style: { display: 'flex' }, getClientRects: () => [{ width: 10 }] };
  skEl.parentNode = { removeChild(node) { if (node === skEl) skEl = null; } };
  const doc = { getElementById: (id) => (id === 'skeleton-root' ? skEl : id === 'sk-overlay' ? ovEl : null) };
  const seen = [];
  const win = { __removeSkeleton: (options) => seen.push(options) };
  const getComputedStyle = (el) => ({ display: el.style.display || (el === skEl ? 'block' : 'flex') });
  const run = (d, w) => new Function('document', 'getComputedStyle', 'window', 'return ' + expr)(d, getComputedStyle, w);

  const dismissed = run(doc, win);
  assert.deepEqual(dismissed, { present: true, dismissed: true });
  assert.equal(skEl, null, '骨架节点必须从 DOM 移除（rAF 被暂停时官方路径做不到）');
  assert.equal(ovEl.style.display, 'none', '「启动失败」遮罩必须隐藏');
  assert.deepEqual(seen, [{ animate: false }]);

  const none = run({ getElementById: () => null }, win);
  assert.deepEqual(none, { present: false, dismissed: false });

  // 2) 接线：surface 报告遮挡 → ensureAutomationNewTask 摘除；cdpMouseClick 点击前兜底
  const surfaceFn = daemonSource.slice(daemonSource.indexOf('function automationAgentSurfaceExpression('), daemonSource.indexOf('async function readAutomationAgentSurface('));
  assert.match(surfaceFn, /skeletonBlocking:skeletonBlocking/);
  const ensureBlock = daemonSource.slice(daemonSource.indexOf('async function ensureAutomationNewTask(options = {}) {'), daemonSource.indexOf('async function clearAutomationLeftoverMessage'));
  assert.match(ensureBlock, /await dismissAutomationSkeletonOverlay\(\);/);
  assert.match(ensureBlock, /if \(surface && surface\.skeletonBlocking\)/);
  const clickStart = daemonSource.indexOf('async function cdpMouseClick(source, x, y');
  const clickBlock = daemonSource.slice(clickStart, daemonSource.indexOf('\n}\n', clickStart));
  assert.match(clickBlock, /await dismissAutomationSkeletonOverlay\(\);/);

  // 3) inject.js 自带看门狗（页面不经过 daemon 点击也会自愈）
  const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(injectSource, /function wbsSkeletonWatchdog\(\)/);
  assert.match(injectSource, /window\.__removeSkeleton\(\{ animate: false \}\)/);
  assert.match(injectSource, /sk\.parentNode\.removeChild\(sk\)/);
  assert.match(injectSource, /window\.__wbsSkeletonDismissed/);
});