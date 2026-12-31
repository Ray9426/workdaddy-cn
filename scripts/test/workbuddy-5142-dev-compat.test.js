'use strict';

// [wd-5.14] WorkBuddy 5.14.2 兼容回归：
//   1) NODE_ENV=development 才能让打包版保留/启用 CDP，启动环境必须注入；
//   2) 客户端在开发态把登录位切到带 -dev 后缀的文件名，WorkDaddy 的 AUTH_FILE /
//      liveAuthFile 必须跟随；首次迁移把旧登录文件复制为 -dev 并移出 *.info 扫描；
//   3) 5.14.2 常驻根目录激活托盘子进程 WorkBuddy.exe（--wb-activation-tray-host），
//      与 versions\<版本>\WorkBuddy-app.exe 同属一个安装根，进程验证与运行目标选择
//      不能再把它当成「多个安装目录」或「目录不匹配」而 409。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const compat = require('../workbuddy-dev-compat.js');
const boundary = require('../windows-process-boundary.js');
const { getWorkBuddyLaunchEnv } = require('../workbuddy-launch-env.js');

function tempRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function fakeRecord(pid, name, executable) {
  return { ProcessId: pid, Name: name, ExecutablePath: executable };
}

test('5.14.2 兼容检测：仅 win32 官方 workbuddy-cn/ai 且安装版本 >= 5.14.2 启用', (t) => {
  const root = tempRoot(t, 'workdaddy-compat-detect-');
  const install = path.win32.join(root, 'WorkBuddy');
  const createVersion = (name) => fs.mkdirSync(path.win32.join(install, 'versions', name), { recursive: true });
  createVersion('5.13.2');
  const profile = {
    id: 'workbuddy-cn', kind: 'workbuddy', customTarget: false,
    appPath: path.win32.join(install, 'WorkBuddy.exe'),
    dataRoot: path.win32.join(root, '.workbuddy'),
  };
  assert.equal(compat.detectWorkBuddyDevToolsCompat(profile, 'win32'), false, '5.13.2 保持旧行为');
  createVersion('5.14.2');
  assert.equal(compat.detectWorkBuddyDevToolsCompat(profile, 'win32'), true, '5.14.2 起启用开发态兼容');
  assert.equal(compat.detectWorkBuddyDevToolsCompat(profile, 'darwin'), false, '非 Windows 不启用');
  assert.equal(compat.detectWorkBuddyDevToolsCompat({ ...profile, customTarget: true }, 'win32'), false, '自定义目标不启用');
  assert.equal(compat.detectWorkBuddyDevToolsCompat({ ...profile, id: 'codebuddy-cn' }, 'win32'), false, 'CodeBuddy 不启用');

  // 没有 versions 目录时退回 last-launch.json 的版本
  const other = path.win32.join(root, 'Portable', 'WorkBuddy.exe');
  fs.mkdirSync(path.win32.join(root, '.workbuddy'), { recursive: true });
  fs.writeFileSync(path.win32.join(root, '.workbuddy', 'last-launch.json'), JSON.stringify({ version: '5.14.2' }));
  assert.equal(compat.detectWorkBuddyDevToolsCompat({ ...profile, appPath: other }, 'win32'), true);
  fs.writeFileSync(path.win32.join(root, '.workbuddy', 'last-launch.json'), JSON.stringify({ version: '5.14.1' }));
  assert.equal(compat.detectWorkBuddyDevToolsCompat({ ...profile, appPath: other }, 'win32'), false);
});

test('登录位文件名派生：只给官方固定名加 -dev 后缀', () => {
  assert.equal(compat.devAuthFileName('workbuddy-desktop.info'), 'workbuddy-desktop-dev.info');
  assert.equal(compat.devAuthFileName('workbuddy-desktop-ai.info'), 'workbuddy-desktop-ai-dev.info');
  assert.equal(compat.devAuthFileName('workbuddy-desktop-dev.info'), 'workbuddy-desktop-dev.info');
  assert.equal(compat.devAuthFileName('workbuddy-desktop-custom.info'), 'workbuddy-desktop-custom.info');
});

test('开发态启动环境注入 NODE_ENV=development，低版本不注入', (t) => {
  const root = tempRoot(t, 'workdaddy-launch-env-');
  const profile = {
    id: 'workbuddy-cn', kind: 'workbuddy', customTarget: false,
    dataRoot: path.join(root, '.workbuddy'),
    devToolsCompat: true,
  };
  const env = getWorkBuddyLaunchEnv(profile, path.join(root, 'data'), 'win32', { NODE_ENV: 'production' });
  assert.equal(env.NODE_ENV, 'development');
  assert.equal(env.WORKBUDDY_CONFIG_DIR, profile.dataRoot);

  const legacy = getWorkBuddyLaunchEnv({ ...profile, devToolsCompat: false }, path.join(root, 'data'), 'win32', {});
  assert.notEqual(legacy.NODE_ENV, 'development');
});

test('首次迁移：live 优先复制到两处 -dev 登录位，旧文件改名移出 *.info 扫描，退出标记跟随', (t) => {
  const root = tempRoot(t, 'workdaddy-dev-migrate-');
  const dataDir = path.join(root, 'data');
  const extDir = path.join(root, 'LocalAppData', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  const liveDir = path.join(root, '.workbuddy', 'auth');
  fs.mkdirSync(extDir, { recursive: true });
  fs.mkdirSync(liveDir, { recursive: true });
  const profile = {
    id: 'workbuddy-cn', kind: 'workbuddy', customTarget: false, devToolsCompat: true,
    authFile: path.join(extDir, 'workbuddy-desktop.info'),
    dataRoot: path.join(root, '.workbuddy'),
  };
  fs.writeFileSync(path.join(extDir, 'workbuddy-desktop.info'), '{"account":{"uid":"old-mirror"}}');
  fs.writeFileSync(path.join(liveDir, 'workbuddy-desktop.info'), '{"account":{"uid":"live-new"}}');
  fs.writeFileSync(path.join(extDir, 'workbuddy-desktop.info.logout-origin.json'), '{"origin":"manual"}');

  const result = compat.ensureWorkBuddyDevAuthMigrated(profile, dataDir);
  assert.equal(result.migrated, true);
  const extDev = path.join(extDir, 'workbuddy-desktop-dev.info');
  const liveDev = path.join(liveDir, 'workbuddy-desktop-dev.info');
  assert.equal(fs.readFileSync(liveDev, 'utf8'), '{"account":{"uid":"live-new"}}');
  assert.equal(fs.readFileSync(extDev, 'utf8'), '{"account":{"uid":"live-new"}}', '两处都应以客户端实际读取的 live 文件为种子');
  assert.equal(fs.existsSync(path.join(liveDir, 'workbuddy-desktop.info')), false, '旧 live 登录文件应改名移出 *.info');
  assert.equal(fs.existsSync(path.join(liveDir, 'workbuddy-desktop.info.wd-prod-backup')), true);
  assert.equal(fs.existsSync(path.join(extDir, 'workbuddy-desktop.info')), false);
  assert.equal(fs.existsSync(path.join(extDir, 'workbuddy-desktop.info.wd-prod-backup')), true);
  assert.equal(fs.existsSync(path.join(extDir, 'workbuddy-desktop.info.logout-origin.json')), false);
  assert.equal(fs.existsSync(path.join(extDir, 'workbuddy-desktop-dev.info.logout-origin.json')), true, '退出标记跟随开发态文件名');

  // 第二次调用（以及退出登录删除 dev 文件后）不得复活已登出的账号
  assert.equal(compat.ensureWorkBuddyDevAuthMigrated(profile, dataDir).reason, 'already');
  fs.unlinkSync(extDev);
  fs.unlinkSync(liveDev);
  assert.equal(compat.ensureWorkBuddyDevAuthMigrated(profile, dataDir).migrated, false);
  assert.equal(fs.existsSync(extDev), false);
  assert.equal(fs.existsSync(liveDev), false);
});

test('lib 在 5.14.2 安装下把 AUTH_FILE / liveAuthFile 指向 -dev 登录位', (t) => {
  const root = tempRoot(t, 'workdaddy-dev-lib-');
  const localAppData = path.join(root, 'LocalAppData');
  fs.mkdirSync(path.join(localAppData, 'Programs', 'WorkBuddy', 'versions', '5.14.2'), { recursive: true });
  fs.mkdirSync(path.join(root, 'AppData'), { recursive: true });
  fs.mkdirSync(path.join(root, '.workbuddy'), { recursive: true });
  const script = path.join(root, 'probe.js');
  fs.writeFileSync(script, `
    const lib = require(process.argv[2]);
    console.log(JSON.stringify({ authFile: lib.AUTH_FILE, live: lib.liveAuthFile() }));
  `);
  const env = {
    ...process.env,
    USERPROFILE: root,
    HOME: root,
    LOCALAPPDATA: localAppData,
    APPDATA: path.join(root, 'AppData'),
    WBSWITCH_DATA_DIR: path.join(root, 'WorkDaddy'),
    WBSWITCH_PROFILE: 'workbuddy-cn',
  };
  delete env.WBSWITCH_AUTH_FILE;
  const result = spawnSync(process.execPath, [script, path.join(__dirname, '..', 'lib.js')], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, (result.stderr || '').trim() || '子进程执行失败');
  const out = JSON.parse(String(result.stdout || '').trim().split('\n').pop());
  assert.ok(out.authFile.endsWith(path.join('CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop-dev.info')), out.authFile);
  assert.ok(out.live && out.live.endsWith(path.join('.workbuddy', 'auth', 'workbuddy-desktop-dev.info')), String(out.live));
});

test('同安装根的根目录启动桩与 versions 实体进程视为一次安装（5.14.2 激活托盘共存）', () => {
  const root = 'R:\\Work\\WorkBuddy';
  const stub = path.win32.join(root, 'WorkBuddy.exe');
  const app = path.win32.join(root, 'versions', '5.14.2', 'WorkBuddy-app.exe');
  const names = new Set(['workbuddy.exe', 'workbuddy-app.exe']);
  const records = [
    fakeRecord(100, 'WorkBuddy-app.exe', app),
    fakeRecord(101, 'WorkBuddy.exe', stub),
  ];
  const identity = (p) => p;
  const verified = boundary.filterVerifiedWindowsProcesses(app, records, identity, names, { versionedInstall: true });
  assert.deepEqual(verified.map((p) => p.ProcessId).sort(), [100, 101], '根目录激活托盘子进程也要计入已验证进程');
  const targeted = boundary.filterVerifiedWindowsProcesses(stub, records, identity, names, { versionedInstall: true });
  assert.deepEqual(targeted.map((p) => p.ProcessId).sort(), [100, 101]);
  // 不带选项时保持原严格目录语义
  assert.deepEqual(boundary.filterVerifiedWindowsProcesses(app, records, identity).map((p) => p.ProcessId), [100]);

  const running = boundary.selectRunningProfileBinary(names, records, identity, { versionedInstall: true });
  assert.equal(running, app, '混合进程时应选择持有 CDP 的 versions 实体主程序');
  assert.throws(
    () => boundary.selectRunningProfileBinary(names, records, identity),
    /多个安装目录/
  );

  // 另一个安装根的同名进程仍必须拒绝 / 报错
  const foreign = fakeRecord(102, 'WorkBuddy.exe', 'D:\\Other\\WorkBuddy\\WorkBuddy.exe');
  assert.equal(boundary.filterVerifiedWindowsProcesses(app, [foreign], identity, names, { versionedInstall: true }).length, 0);
  assert.throws(
    () => boundary.selectRunningProfileBinary(names, [...records, foreign], identity, { versionedInstall: true }),
    /多个安装目录/
  );
});
