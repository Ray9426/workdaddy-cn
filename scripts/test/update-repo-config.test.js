'use strict';

// 更新源与仓库链接必须来自本地配置（环境变量或 App 目录旁 update-repo.txt），
// 不能回落到任何写死的仓库：否则用户会被提示升级到别人发布的版本，
// 关于页/反馈按钮也会把用户带到别人的仓库。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

function readSource(...segments) {
  return fs.readFileSync(path.join(root, ...segments), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

const daemon = readSource('daemon.js');
const inject = readSource('inject.js');

function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-update-repo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const fnBlock = daemon.match(/function readConfiguredUpdateRepo\(\) \{[\s\S]*?\n\}/);
assert.ok(fnBlock, 'readConfiguredUpdateRepo 必须存在于 daemon.js');

// 在隔离沙箱里跑真实的函数实现：__dirname 指向临时 App 的 scripts 目录。
function loadResolver(appRoot, env) {
  const sandbox = {
    fs,
    path,
    log: () => {},
    process: { env },
    __dirname: path.join(appRoot, 'scripts'),
  };
  const fn = vm.runInNewContext('(' + fnBlock[0] + ')', sandbox);
  return fn;
}

test('更新源缺省为空：未配置时不指向任何仓库', (t) => {
  const appRoot = temporaryDir(t);
  fs.mkdirSync(path.join(appRoot, 'scripts'), { recursive: true });
  assert.equal(loadResolver(appRoot, {})(), '');
});

test('update-repo.txt 从 App 根目录读取 owner/name', (t) => {
  const appRoot = temporaryDir(t);
  fs.mkdirSync(path.join(appRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'update-repo.txt'), 'someone/WorkDaddy\n');
  assert.equal(loadResolver(appRoot, {})(), 'someone/WorkDaddy');
});

test('环境变量优先于 update-repo.txt', (t) => {
  const appRoot = temporaryDir(t);
  fs.mkdirSync(path.join(appRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'update-repo.txt'), 'file/Repo');
  assert.equal(loadResolver(appRoot, { WBSWITCH_UPDATE_REPO: 'env/Repo' })(), 'env/Repo');
});

test('格式非法或含多段斜杠的地址被拒绝', (t) => {
  const appRoot = temporaryDir(t);
  fs.mkdirSync(path.join(appRoot, 'scripts'), { recursive: true });
  for (const bad of ['just-owner', 'a/b/c', 'https://github.com/a/b', '']) {
    fs.writeFileSync(path.join(appRoot, 'update-repo.txt'), bad);
    assert.equal(loadResolver(appRoot, {})(), '', '不应接受：' + JSON.stringify(bad));
  }
});

test('checkUpdateWindows 在未配置更新源时直接返回、不发网络请求', () => {
  const check = daemon.match(/function checkUpdateWindows\(force\) \{[\s\S]*?\n\}/);
  assert.ok(check, 'checkUpdateWindows 必须存在');
  const guard = check[0].indexOf('if (!UPDATE_REPO)');
  const firstRequest = check[0].indexOf('fetchRelease()');
  assert.ok(guard > 0, '缺少未配置更新源的短路分支');
  assert.ok(firstRequest === -1 || guard < firstRequest, '短路必须发生在任何网络请求之前');
  assert.match(check[0], /未配置更新源/, '短路分支要给出可操作提示');
});

test('关于页 repository 由配置派生，脚本里不再写死上游仓库', () => {
  assert.ok(!/M87shaonv/i.test(daemon), 'daemon.js 不应再出现上游仓库 owner');
  assert.ok(!/M87shaonv/i.test(inject), 'inject.js 不应再出现上游仓库 owner');
  assert.match(daemon, /repository: UPDATE_REPO \? 'https:\/\/github\.com\/' \+ UPDATE_REPO : ''/);
});

test('关于页在未配置仓库时隐藏反馈入口而不是留下死链', () => {
  const block = inject.match(/var repo = aboutPane\.querySelector\('#wbs-about-repo'\);[\s\S]*?\n {6}\}/);
  assert.ok(block, '关于页仓库链接填充逻辑必须存在');
  assert.match(block[0], /if \(d\.repository\)/, '有配置时才写 href');
  assert.match(block[0], /style\.display = 'none'/, '无配置时要隐藏入口');
  // 模板默认 href 不能指向上游
  assert.ok(!/id="wbs-about-repo" href="https?:/.test(inject), '默认 href 不应是外链');
  assert.ok(!/id="wbs-about-issues" href="https?:/.test(inject), '默认 href 不应是外链');
});
