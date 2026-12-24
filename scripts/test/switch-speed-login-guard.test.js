'use strict';

// 2026-12-24 回归：无感登录「第一遍不识别」与冷切换慢。
//  - 登录弹窗的透明遮罩覆盖整个面板，点面板任意处都会误关弹窗并把无感登录轮询取消；
//    浏览器随后显示「登录成功」也不会被识别。弹窗只能通过「取消」显式关闭。
//  - 冷切换慢在两条路径：quitWorkBuddy 每个 PID 重新做一次 2–6s 的 CIM 全量枚举 +
//    每 200ms 冷启 PowerShell；relaunchWorkBuddy 5 轮窗口恢复阻塞约 13s。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
function read(file) {
  return fs.readFileSync(path.join(root, file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

const daemon = read('daemon.js');
const inject = read('inject.js');

function between(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.notEqual(start, -1, `找不到 ${startNeedle}`);
  const end = source.indexOf(endNeedle, start);
  assert.notEqual(end, -1, `找不到 ${endNeedle}`);
  return source.slice(start, end);
}

function loadWindowBridgeBlock() {
  const block = between(daemon, '// __wbsWindowBridgeBlockStart', '// __wbsWindowBridgeBlockEnd');
  const sandbox = { PROFILE_BINARY_NAMES: new Set(['WorkBuddy.exe']) };
  return vm.runInNewContext(
    block + '\n;({ buildRestoreWorkBuddyWindowCommand, buildWaitRestoreWorkBuddyWindowCommand, buildShowRunningWorkBuddyWindowCommand })',
    sandbox
  );
}

function loadWindowsPidHelpers() {
  const block = between(daemon, 'function windowsPidAlive(pid) {', 'async function quitWorkBuddyInternal');
  const sandbox = {
    process: {
      kill(pid) {
        if (pid === 424242) { const e = new Error('not found'); e.code = 'ESRCH'; throw e; }
        if (pid === 4) { const e = new Error('denied'); e.code = 'EPERM'; throw e; }
      },
    },
    sleep: () => Promise.resolve(),
    Date,
    Number,
    Array,
    Set,
  };
  return vm.runInNewContext(block + '\n;({ windowsPidAlive, waitForWindowsPidsExit })', sandbox);
}

test('重启后的窗口恢复改为单次 PowerShell 轮询，不再阻塞切换接口', () => {
  const bridge = loadWindowBridgeBlock();
  const command = bridge.buildWaitRestoreWorkBuddyWindowCommand([11544, 11545], 6000);
  assert.match(command, /\[WorkDaddyWindowBridge\]::Restore\(\[uint32\[\]\]@\(11544,11545\)\)/, '必须复用已验证 pid 的窗口桥');
  assert.match(command, /Add-Type -TypeDefinition/, '窗口桥只应编译一次');
  assert.equal((command.match(/Add-Type/g) || []).length, 1, '轮询必须在同一个 PowerShell 进程里完成');
  assert.match(command, /AddMilliseconds\(6000\)/, '必须带总等待上限');
  assert.match(command, /Start-Sleep -Milliseconds 250/, '未出现主窗口时短间隔轮询');
  assert.match(command, /restored=1/, '恢复成功后立刻退出');
  assert.equal(bridge.buildWaitRestoreWorkBuddyWindowCommand([], 6000), '', '空 pid 不生成命令');
  assert.match(bridge.buildWaitRestoreWorkBuddyWindowCommand([11544], 999999), /AddMilliseconds\(20000\)/, '等待上限必须夹取');
});

test('relaunchWorkBuddy 后台触发窗口恢复，不再 5 轮 sleep 阻塞', () => {
  const relaunch = between(daemon, 'function relaunchWorkBuddy() {', '通过 CDP 在 WorkBuddy 渲染进程里查找');
  assert.match(relaunch, /restoreWorkBuddyWindowWhenReady\(child\.pid\)/, '必须使用单次轮询窗口恢复');
  assert.doesNotMatch(relaunch, /for \(let attempt = 0; attempt < 5; attempt\+\+\)/, '旧的 5 轮阻塞循环必须移除');
  assert.doesNotMatch(relaunch, /await restoreWorkBuddyWindow\(child\.pid\)/, '不得 await 窗口恢复阻塞切换返回');
  assert.match(daemon, /async function restoreWorkBuddyWindowWhenReady\(/, '缺少单次轮询窗口恢复入口');
});

test('quitWorkBuddy 用 PID 探活等待退出，单轮只做一次进程枚举', () => {
  const helpers = loadWindowsPidHelpers();
  assert.equal(helpers.windowsPidAlive(424242), false, '已退出 PID 必须判为不存活');
  assert.equal(helpers.windowsPidAlive(4), true, 'EPERM（存在但无权限）必须按存活处理');
  assert.equal(helpers.windowsPidAlive(9999), true, '普通存活 PID 为 true');

  const quit = between(daemon, 'async function quitWorkBuddyInternal', 'async function quitWorkBuddy(options');
  assert.match(quit.slice(0, quit.indexOf('第一轮：普通退出')), /verifiedWindowsWorkBuddyProcesses\(binary\)/, '普通退出前必须做一次已验证快照');
  const graceful = between(quit, '第一轮：普通退出', 'PID 探活只看进程是否已退出');
  assert.doesNotMatch(graceful, /revalidateWindowsWorkBuddyProcess\(/, '普通退出循环不得逐 PID 重新枚举 CIM');
  assert.match(quit, /waitForWindowsPidsExit\(processes\.map\(\(process\) => process\.ProcessId\), 8000\)/, '等待普通退出必须走 PID 探活');
  assert.match(quit, /if \(!windowsPidAlive\(process\.ProcessId\)\) continue;/, '强制轮遇到已退出 PID 不得再做 CIM 复验');
  assert.match(quit, /return \{ wasRunning: false \}/, '未运行必须返回 wasRunning=false 以便调用方区分');
  assert.match(quit, /return \{ wasRunning: true \}/, '退出成功必须返回 wasRunning=true');
  const winBranch = between(quit, 'if (IS_WIN) {', 'if (!workBuddyRunning()) return { wasRunning: false };');
  assert.doesNotMatch(winBranch, /waitForWorkBuddyExit\(/, 'Windows 分支不得再走每 200ms CIM 枚举的等待');
});

test('waitForWindowsPidsExit 到期按存活返回 false', async () => {
  const helpers = loadWindowsPidHelpers();
  assert.equal(await helpers.waitForWindowsPidsExit([424242], 50), true, '全部退出立即返回 true');
  assert.equal(await helpers.waitForWindowsPidsExit([], 50), true, '空列表视为已退出');
  assert.equal(await helpers.waitForWindowsPidsExit([4], 30), false, '仍有存活 PID 时超时返回 false');
});

test('切换账号不再重复 safeClientRunning 枚举，并保留缓存失效顺序', () => {
  const block = between(daemon, 'async function switchAccountForProfile(uid) {', '\nfunction scheduleBackup(');
  const cold = block.slice(0, block.indexOf('await syncCodeBuddyAuth()'));
  assert.doesNotMatch(cold, /safeClientRunning\(\)/, '切换前不得额外调用 safeClientRunning 重复枚举');
  assert.match(cold, /await quitWorkBuddy\(\{/, '冷退出必须复用 quitWorkBuddy 的快照');
  assert.match(cold, /onWillQuit: \(\) => log\(`\[switch\] 切换前冷退出客户端 \(目标 \$\{uid\}\)`\)/, '冷退出日志必须保留');
  const switchAt = block.indexOf('await switchTo(DATA_DIR, uid, log)');
  assert.ok(switchAt > 0, '缺少冷切换调用');
  assert.match(block.slice(switchAt), /invalidateCurrentAccountCache\(\)/, '写登录位后必须立即失效账号缓存');
});

test('无感登录弹窗只能点「取消」关闭，遮罩点击不再误取消轮询', () => {
  const loginChoice = between(inject, 'function openLoginChoice() {', 'function startSeamlessLogin(');
  assert.doesNotMatch(loginChoice, /ev\.target === mask/, '登录弹窗不得再用遮罩点击关闭');
  assert.doesNotMatch(loginChoice, /mask\.addEventListener\('click'/, '登录弹窗遮罩不得绑定关闭事件');
  assert.match(loginChoice, /#wbs-login-cancel'\)\.addEventListener\('click', function \(\) \{ closeLoginModal\(mask\); \}\)/, '必须保留显式「取消」按钮');
  const seamless = between(inject, 'function startSeamlessLogin(', '// ===== 主题系统');
  assert.match(seamless, /若出现「选择登录账号」点「上次登录」即可/, '等待文案必须告诉用户在浏览器点哪里');
  assert.match(seamless, /请不要关闭本弹窗/, '等待文案必须提示不要关闭弹窗');
  assert.match(inject, /'已在系统浏览器打开授权页：按页面提示登录（若出现「选择登录账号」点「上次登录」即可）；登录成功后会自动识别并切换，请不要关闭本弹窗': '/, '新文案必须同步进英文词典');
});

test('冷退出失败必须回滚共享个性化投影，避免切号卡在「当前账号已变化」', () => {
  const block = between(daemon, 'async function switchAccountForProfile(uid) {', '\nfunction scheduleBackup(');
  const quitCatch = between(block, 'quitResult = await quitWorkBuddy({', 'clientStopped = !!(quitResult');
  assert.match(quitCatch, /catch \(error\)/, '冷退出必须单独兜底');
  assert.match(quitCatch, /sharing\.rollback\(\)/, '冷退出失败时 persona 已应用，必须回滚');
  const boundaryPs = read('windows-process-boundary.ps1');
  assert.match(boundaryPs, /找不到\(\?!路径\)/, '中文 CIM 的「找不到」必须识别为进程已消失，但不能吞掉「找不到路径」');
});

test('无感登录轮询补诊断日志且不重复拉取', () => {
  const poll = between(daemon, 'async function oauthPollOnce(loginId)', '// 从 dmg 中解出 WorkDaddy.app');
  assert.match(poll, /if \(info\.fetching\) return \{ done: false \};/, '并发轮询不得重复拉账号');
  assert.match(poll, /\[oauth\] 授权已确认，正在拉取账号信息/, '必须在拿到 token 时写日志');
  assert.match(poll, /\[oauth\] 保存无感登录账号失败/, '入库失败必须写原因日志');
  assert.match(poll, /\[oauth\] 拉取账号信息失败/, '拉账号失败必须写日志');
  assert.match(poll, /throw e;/, '网络失败必须继续抛出让面板重试，不能把登录请求锁死');
});