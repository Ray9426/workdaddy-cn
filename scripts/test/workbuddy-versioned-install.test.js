'use strict';

// WorkBuddy 5.13 版本化安装布局回归：
//   安装根 WorkBuddy.exe 只是启动桩，真正的 Electron 主程序在 versions\<版本>\WorkBuddy-app.exe。
//   - 进程校验允许名单必须接受 WorkBuddy-app.exe，否则 verifiedWindowsWorkBuddyProcesses 直接抛错；
//   - resolveWorkBuddyBinary 必须把「配置=安装根启动桩、运行中=versions 子目录的实体进程」认成同一安装，
//     否则 safeClientRunning() 恒为 null：冷切换不生效、一键恢复 / 共享池恢复全被 409 拒绝。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const boundary = require('../windows-process-boundary.js');

function readSource(name) {
  return fs.readFileSync(path.join(__dirname, '..', name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

const daemon = readSource('daemon.js');
const block = daemon.match(/\/\/ __wbsVersionedBinaryBlockStart([\s\S]*?)\/\/ __wbsVersionedBinaryBlockEnd/);
assert.ok(block, 'daemon versioned-binary pure-function block must exist');
const context = {
  fs, path,
  PROFILE_BINARY_NAMES: new Set(['workbuddy.exe', 'workbuddy-app.exe']),
};
vm.createContext(context);
vm.runInContext(block[1], context);

test('进程校验允许 WorkBuddy-app.exe（5.13 版本目录里的实体进程）', () => {
  const exe = 'R:\\AI工作空间\\03_工具集\\WorkBuddy\\versions\\5.13.2\\WorkBuddy-app.exe';
  const record = { ProcessId: 4321, Name: 'WorkBuddy-app.exe', ExecutablePath: exe };
  const verified = boundary.filterVerifiedWindowsProcesses(exe, [record], (p) => p);
  assert.equal(verified.length, 1, '同一版本目录的 WorkBuddy-app.exe 必须能被认领');
  // 目录仍要严格一致：别的安装目录里的同名进程不算
  const other = { ...record, ProcessId: 4322, ExecutablePath: 'D:\\Other\\WorkBuddy\\versions\\5.13.2\\WorkBuddy-app.exe' };
  assert.equal(boundary.filterVerifiedWindowsProcesses(exe, [other], (p) => p).length, 0);
  // 非 WorkBuddy 家族的可执行文件继续拒绝
  assert.throws(() => boundary.filterVerifiedWindowsProcesses('D:\\Other\\evil.exe', [record], (p) => p), /WorkBuddy-family/);
});

test('版本化安装：从配置的安装根定位 versions\\<版本>\\ 实体程序', (t) => {
  if (process.platform !== 'win32') return t.skip('Windows 版本化安装布局');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-versioned-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const install = path.win32.join(root, 'WorkBuddy');
  fs.mkdirSync(path.win32.join(install, 'versions', '5.9.9'), { recursive: true });
  fs.mkdirSync(path.win32.join(install, 'versions', '5.13.2'), { recursive: true });
  // 隐藏的 .stub 目录不是版本目录，不能参与挑选
  fs.mkdirSync(path.win32.join(install, 'versions', '.5.13.2.stub'), { recursive: true });
  const stub = path.win32.join(install, 'WorkBuddy.exe');
  const oldApp = path.win32.join(install, 'versions', '5.9.9', 'WorkBuddy-app.exe');
  const newApp = path.win32.join(install, 'versions', '5.13.2', 'WorkBuddy-app.exe');
  for (const file of [stub, oldApp, newApp]) fs.writeFileSync(file, 'stub');

  assert.equal(context.workBuddyVersionedInstallRoot(newApp), install);
  assert.equal(context.workBuddyVersionedInstallRoot(oldApp), install);
  assert.equal(context.workBuddyVersionedInstallRoot(stub), '', '安装根启动桩本身不在 versions 子目录');
  assert.equal(context.workBuddyVersionedInstallRoot('D:\\Other\\WorkBuddy-app.exe'), '');

  assert.equal(context.workBuddyVersionedBinary(stub), newApp, '版本号倒序取最新，跳过隐藏 .stub 目录');
  assert.equal(context.workBuddyVersionedBinary(path.win32.join(root, 'Legacy', 'WorkBuddy.exe')), null, '旧式无 versions 目录的安装保持原样');
});

test('进程枚举的 PowerShell 命令强制 UTF-8 输出（中文安装路径不乱码）', () => {
  // Win PS 5.1 重定向 stdout 默认按 GBK 输出，Node 按 utf8 解析会把 R:\AI工作空间\… 读成乱码，
  // realpath 验证全部落空 → safeClientRunning() 恒 null。
  const command = boundary.buildNativeProcessQuery('C:\\Tools\\WorkDaddy\\windows-process-boundary.ps1', '$names=@("workbuddy-app.exe"); Get-CimInstance Win32_Process');
  assert.ok(command.startsWith('[Console]::OutputEncoding=[Text.Encoding]::UTF8; '), '必须先切 UTF-8 再输出 JSON');
  assert.ok(command.includes(". 'C:\\Tools\\WorkDaddy\\windows-process-boundary.ps1';"));
  assert.ok(daemon.includes("'[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' + cmd"), 'resolveWorkBuddyBinary 的注册表/扫描查询同样要 UTF-8');
});

test('resolveWorkBuddyBinary 认可「配置=安装根启动桩 + 运行中=versions 实体进程」', () => {
  assert.ok(daemon.includes('workBuddyVersionedInstallRoot(runningBin)'), '配置安装根要与运行进程的 versions 根比对');
  assert.ok(daemon.includes('/-app\\.exe$/.test(runningName)'), '只对 *-app.exe 实体进程放宽版本目录');
  assert.ok(daemon.includes('if (runningBin && sameConfiguredInstall) return (wbBinaryCache = runningBin);'),
    '运行中时返回实体进程路径，进程校验按它的目录比对');
  assert.ok(daemon.includes('return (wbBinaryCache = workBuddyVersionedBinary(configuredBin) || configuredBin);'),
    '未运行时优先版本目录里的真实主程序（启动桩不应答 CDP）');
});

test('冷切换后刷新页面会等 CDP 重连，不把切好的账号误判成切换失败', () => {
  assert.ok(daemon.includes('const cdpWaitUntil = Date.now() + Math.max(0, Number(options.waitForCdpMs) || 0);'));
  assert.ok(daemon.includes('while (!cdp.connected && Date.now() < cdpWaitUntil) await sleep(200);'));
  assert.ok(daemon.includes('await reloadWorkBuddyPage({ account: acct, waitForCdpMs: 20000 });'),
    '自动化切号路径要传 waitForCdpMs');
});