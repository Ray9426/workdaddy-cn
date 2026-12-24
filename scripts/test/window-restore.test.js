'use strict';

// 2026-12-24 用户报障：WorkDaddy 关闭桌面窗口（WorkBuddy 关闭主窗口后驻留托盘、主窗口隐藏）后
// 再双击快捷方式打不开。根因是 launcher 的「已在 CDP 模式」分支只注入组件就退出，
// 从不恢复/置前隐藏的 WorkBuddy 主窗口。本文件锁住修复链路：launcher → daemon 接口 → 窗口桥。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
// Windows CI 按 core.autocrlf 把仓库检出成 CRLF；源码断言统一换行后再比较。
function readSource(...segments) {
  return fs.readFileSync(path.join(root, ...segments), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

const daemon = readSource('daemon.js');
const launcher = readSource('win-launcher.js');

function loadWindowBridgeBlock() {
  const start = daemon.indexOf('// __wbsWindowBridgeBlockStart');
  const end = daemon.indexOf('// __wbsWindowBridgeBlockEnd');
  assert.ok(start !== -1 && end > start, 'daemon.js 必须保留窗口桥标记块');
  const sandbox = {
    PROFILE_BINARY_NAMES: new Set(['workbuddy.exe', 'workbuddy-app.exe']),
  };
  vm.createContext(sandbox);
  vm.runInContext(daemon.slice(start, end) + '\nthis.__bridge = {\n  buildRestoreWorkBuddyWindowCommand,\n  buildShowRunningWorkBuddyWindowCommand,\n  normalizeWindowPids,\n};', sandbox);
  return sandbox.__bridge;
}

function loadWindowBridgeRunner() {
  const block = daemon.match(/async function runWindowBridgePowerShell\(command, label\) \{[\s\S]*?\n\}\n/);
  assert.ok(block, 'daemon.js 必须声明 runWindowBridgePowerShell');
  const logs = [];
  const calls = [];
  const sandbox = {
    Buffer,
    logs,
    calls,
    log: (line) => logs.push(line),
    runCommand: async (command, args, options) => {
      calls.push({ command, args, options });
      return JSON.parse(sandbox.nextResult);
    },
    nextResult: '{}',
  };
  vm.createContext(sandbox);
  vm.runInContext(block[0] + '\nthis.__run = runWindowBridgePowerShell;', sandbox);
  return sandbox;
}

test('launcher 的「已在 CDP 模式」分支先恢复主窗口再注入（原生与 legacy 两条入口）', () => {
  assert.match(launcher, /const SHOW_WINDOW_REQUEST_TIMEOUT_MS = \d+;/, '必须声明窗口恢复请求超时');
  assert.match(launcher, /async function showWorkBuddyWindowNow\(\) \{[\s\S]*?httpPost\(UI_PORT, '\/api\/client\/show-window', SHOW_WINDOW_REQUEST_TIMEOUT_MS, localApiHeaders\(\)\)/,
    'launcher 必须调用 daemon 的 /api/client/show-window');
  assert.match(launcher, /if \(await isWorkBuddyCdp\(\)\) \{\n    await showWorkBuddyWindowNow\(\);\n    await injectNowOrPending\(\);\n    log\('WorkBuddy 已在 CDP 模式，组件注入已请求'\);/,
    '原生入口的「已在 CDP 模式」分支必须在注入前恢复主窗口');
  assert.match(launcher, /if \(await isWorkBuddyCdp\(\)\) \{\n    await showWorkBuddyWindowNow\(\);\n    if \(!\(await injectNowOrPending\(\)\)\) process\.exit\(0\);/,
    'legacy 入口的「已在 CDP 模式」分支同样必须恢复主窗口');
  assert.match(launcher, /await sleep\(1200\);\n  await showWorkBuddyWindowNow\(\);\n  await injectNowOrPending\(\);/, '原生入口冷启动后也要恢复主窗口');
  assert.match(launcher, /await sleep\(1500\);\n    await showWorkBuddyWindowNow\(\);\n    if \(!\(await injectNowOrPending\(\)\)\) process\.exit\(0\);/, 'legacy 入口冷启动后也要恢复主窗口');
  // 恢复失败不能挡住注入 / 启动。
  assert.match(launcher, /if \(response\.status === 404\) \{ log\('\[window\] daemon 无窗口恢复接口，跳过'\); return false; \}/, '旧 daemon 返回 404 时应跳过而不是报错退出');
  assert.match(launcher, /log\('\[window\] 未恢复 WorkBuddy 主窗口: ' \+ reason\);\n  return false;/, '恢复失败只记日志，不抛出');
});

test('daemon 暴露 POST /api/client/show-window 且只走已验证路径恢复窗口', () => {
  assert.match(daemon, /if \(req\.method === 'POST' && p === '\/api\/client\/show-window'\) \{\n    return showRunningWorkBuddyWindow\(\)\.then\(/,
    '必须声明 /api/client/show-window 路由');
  assert.match(daemon, /\(result\) => json\(res, 200, \{ ok: true, \.\.\.result \}\)/, '路由必须原样返回恢复结果');
  assert.match(daemon, /function showRunningWorkBuddyWindow\(\) \{\n  if \(!IS_WIN\) return Promise\.resolve\(\{ ok: true, restored: false, skipped: true \}\);\n  if \(showRunningWindowInFlight\) return showRunningWindowInFlight;/,
    'show-window 必须只挂在 Windows，并合并并发请求');
  assert.match(daemon, /try \{ binary = resolveWorkBuddyBinary\(\); \} catch \(e\) \{ log\('\[window\] 解析 WorkBuddy 路径失败: ' \+ e\.message\); \}\n    if \(!binary\) return \{ ok: false, restored: false, error: '未找到可验证的 WorkBuddy 可执行文件' \};/,
    '必须使用已验证的 WorkBuddy 路径，解析失败时不猜路径');
  assert.match(daemon, /const result = await runWindowBridgePowerShell\(command, label\);\n  return result\.restored;/, 'restoreWorkBuddyWindow 必须返回桥结果而不是盲报成功');
});

test('窗口桥只认 Electron 主窗口，隐藏窗口用 SW_SHOW、最小化用 SW_RESTORE，并实测可见才算成功', () => {
  const bridge = loadWindowBridgeBlock();
  const restoreCommand = bridge.buildRestoreWorkBuddyWindowCommand(11544);
  assert.match(restoreCommand, /Chrome_WidgetWin_1/, '必须按 Electron 主窗口类名筛选，避免误显示辅助窗口');
  assert.match(restoreCommand, /title\.Length > 0/, '必须要求主窗口标题非空');
  assert.match(restoreCommand, /if \(iconic\) ShowWindowAsync\(best, 9\);/, '最小化窗口必须 SW_RESTORE');
  assert.match(restoreCommand, /else if \(!visible\) ShowWindowAsync\(best, 5\);/, '隐藏到托盘的窗口必须 SW_SHOW；SW_RESTORE 会把最大化窗口还原成普通大小');
  assert.match(restoreCommand, /return \(IsWindowVisible\(best\) && !IsIconic\(best\)\) \? "restored=1 visible=1" : "restored=0 visible=0";/,
    '只有实测可见且不再最小化才能报告 restored=1');
  assert.match(restoreCommand, /\[WorkDaddyWindowBridge\]::Restore\(\[uint32\[\]\]@\(11544\)\)/, '单 pid 必须兼容（切换账号重启后的恢复路径）');

  const multi = bridge.buildRestoreWorkBuddyWindowCommand(['11544', '7588']);
  assert.match(multi, /\[uint32\[\]\]@\(11544,7588\)/, '多 pid 必须全部传入窗口桥');
  assert.deepEqual(Array.from(bridge.normalizeWindowPids(['12', 0, -1, 3.5, '7', null])), [12, 7], '非法 pid 必须过滤');
  assert.equal(bridge.buildRestoreWorkBuddyWindowCommand([]), '', '没有合法 pid 时不得生成命令');
});

test('运行中窗口恢复按已验证可执行路径筛选进程并转义路径中的单引号', () => {
  const bridge = loadWindowBridgeBlock();
  const binary = "R:\\AI工作空间\\03_工具集\\WorkBuddy\\versions\\5.13.2\\WorkBuddy-app.exe";
  const command = bridge.buildShowRunningWorkBuddyWindowCommand(binary);
  assert.match(command, /Get-Process -Name @\('workbuddy','workbuddy-app'\) -ErrorAction SilentlyContinue/, '必须只查询当前 profile 的允许进程名');
  assert.match(command, /\$_\.Path -and \(\$_\.Path -ieq 'R:\\AI工作空间\\03_工具集\\WorkBuddy\\versions\\5\.13\.2\\WorkBuddy-app\.exe'\)/,
    '必须按已验证可执行文件的完整路径筛选进程，不能只看进程名');
  assert.match(command, /if\(\$procs\.Count -eq 0\)\{ 'restored=0 reason=not-running'; exit 0 \};/, '进程不存在时必须直接返回 not-running');
  assert.match(command, /\[WorkDaddyWindowBridge\]::Restore\(\[uint32\[\]\]@\(\$procs \| ForEach-Object \{ \[uint32\]\$_\.Id \}\)\)/, '必须把筛选后的进程 PID 交给窗口桥');

  const quoted = bridge.buildShowRunningWorkBuddyWindowCommand("C:\\O'Brien\\WorkBuddy-app.exe");
  assert.match(quoted, /-ieq 'C:\\O''Brien\\WorkBuddy-app\.exe'/, '路径中的单引号必须按 PowerShell 规则双写转义');
});

test('runWindowBridgePowerShell 只有 stdout 明确 restored=1 才算恢复成功，失败/超时不得假成功', async () => {
  const sandbox = loadWindowBridgeRunner();
  const run = sandbox.__run;
  const command = 'Add-Type ...';

  sandbox.nextResult = JSON.stringify({ code: 0, stdout: 'restored=1 visible=1\r\n', error: null });
  const ok = await run(command, '[window]');
  assert.equal(ok.ok, true);
  assert.equal(ok.restored, true, 'stdout 明确 restored=1 才算恢复成功');
  assert.equal(ok.detail, 'restored=1 visible=1');
  assert.ok(sandbox.logs.some((line) => line.includes('[window] 已恢复并置前 WorkBuddy 窗口')));
  const call = sandbox.calls[0];
  assert.equal(call.command, 'powershell');
  assert.ok(call.args.includes('-EncodedCommand'), '窗口桥必须用 EncodedCommand 传中文路径');
  assert.equal(call.options.captureStdout, true, '必须捕获 stdout 才能验证 restored=1');
  const encodedIndex = call.args.indexOf('-EncodedCommand') + 1;
  assert.equal(Buffer.from(call.args[encodedIndex], 'base64').toString('utf16le'), command, 'EncodedCommand 必须还原出原命令');

  sandbox.nextResult = JSON.stringify({ code: 0, stdout: 'restored=0 visible=0\r\n', error: null });
  const hidden = await run(command, '[window]');
  assert.equal(hidden.ok, true);
  assert.equal(hidden.restored, false, '输出 restored=0 时不得当作成功');
  assert.ok(sandbox.logs.some((line) => line.includes('[window] 未恢复 WorkBuddy 窗口: restored=0 visible=0')));

  sandbox.nextResult = JSON.stringify({ code: 0, stdout: 'restored=0 reason=not-running\r\n', error: null });
  assert.equal((await run(command, '[window]')).restored, false, 'not-running 不得当作成功');

  sandbox.nextResult = JSON.stringify({ code: 1, stdout: '', error: null });
  const failed = await run(command, '[relaunch]');
  assert.equal(failed.ok, false);
  assert.equal(failed.restored, false);
  assert.equal(failed.error, 'powershell exit 1');
  assert.ok(sandbox.logs.some((line) => line.includes('[relaunch] 恢复 WorkBuddy 窗口失败: powershell exit 1')));

  sandbox.nextResult = JSON.stringify({ code: null, stdout: '', error: { message: 'powershell 超时' } });
  const timeout = await run(command, '[window]');
  assert.equal(timeout.ok, false);
  assert.equal(timeout.error, 'powershell 超时');
});