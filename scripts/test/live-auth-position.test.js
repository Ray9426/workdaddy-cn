'use strict';

// [wd-5.13] 登录位迁移回归。WorkBuddy 5.13 起把登录态写进「数据根/auth/workbuddy-desktop.info」
// 并且只读这一份；扩展目录那份变成镜像。继续只维护镜像位会造成两类线上故障：
//   1) 在客户端里新登录的账号不进账号池，面板列表里看不到新号；
//   2) 面板点切换只写镜像位，客户端重启后读回旧账号，表现为“切号假成功”。
// 这里用隔离 HOME 的子进程锁定三件事：新号能被发现、两处都有时以客户端位为准、
// 切换时两处一起写。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const LIB = path.join(__dirname, '..', 'lib.js');

function isolatedRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-live-auth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function runProbe(t, root, source) {
  const script = path.join(root, 'probe.js');
  fs.writeFileSync(script, source, 'utf8');
  const env = {
    ...process.env,
    USERPROFILE: root,
    HOME: root,
    LOCALAPPDATA: path.join(root, 'LocalAppData'),
    APPDATA: path.join(root, 'AppData'),
    WBSWITCH_DATA_DIR: path.join(root, 'WorkDaddy'),
    WBSWITCH_PROFILE: 'workbuddy-cn',
  };
  delete env.WBSWITCH_AUTH_FILE;
  const result = spawnSync(process.execPath, [script, LIB], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, (result.stderr || '').trim() || '子进程执行失败');
  const lines = String(result.stdout || '').trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

const PRELUDE = `
const fs = require('fs');
const path = require('path');
const LIB = process.argv[2];
const root = process.env.USERPROFILE;
function jwt(iss) {
  const payload = { iss, exp: Math.floor(Date.now() / 1000) + 3600 };
  return 'h.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.s';
}
function authJson(uid, nickname) {
  return JSON.stringify({
    auth: { accessToken: jwt('https://www.workbuddy.cn'), domain: 'https://www.workbuddy.cn' },
    account: { uid, nickname, type: 'personal' },
    accounts: [],
    allAccounts: [],
  });
}
const dataDir = path.join(root, 'WorkDaddy');
const mirrorFile = path.join(root, 'LocalAppData', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info');
const liveFile = path.join(root, '.workbuddy', 'auth', 'workbuddy-desktop.info');
function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
function uidOf(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).account.uid;
}
`;

test('只在客户端登录位里的新账号也能被发现，并作为当前账号', (t) => {
  const root = isolatedRoot(t);
  const out = runProbe(t, root, PRELUDE + `
    write(liveFile, authJson('live0001', '新号'));
    const lib = require(LIB);
    console.log(JSON.stringify({
      uids: lib.listAuthRecords().map((r) => r.accountId),
      current: (lib.resolveCurrentAuth().record || {}).accountId || '',
      currentFile: lib.resolveCurrentAuth().file || '',
    }));
  `);
  assert.deepEqual(out.uids, ['live0001'], '新登录的账号必须进账号池，否则面板看不到它');
  assert.equal(out.current, 'live0001', '当前账号要按客户端实际读的那份算');
  assert.equal(out.currentFile, path.join(root, '.workbuddy', 'auth', 'workbuddy-desktop.info'));
});

test('两处都存在同一账号时只算一条，且以客户端位为准', (t) => {
  const root = isolatedRoot(t);
  const out = runProbe(t, root, PRELUDE + `
    write(mirrorFile, authJson('dup0001', '镜像'));
    write(liveFile, authJson('dup0001', '客户端'));
    const lib = require(LIB);
    const records = lib.listAuthRecords();
    console.log(JSON.stringify({
      count: records.length,
      files: records.map((r) => r.file),
      nickname: records.length ? records[0].nickname : '',
    }));
  `);
  assert.equal(out.count, 1, '同一账号不能因为两处文件而重复出现在账号池');
  assert.deepEqual(out.files, [path.join(root, '.workbuddy', 'auth', 'workbuddy-desktop.info')]);
  assert.equal(out.nickname, '客户端', '镜像位可能滞后，冲突时用客户端位');
});

test('切换账号时客户端位与镜像位一起写', (t) => {
  const root = isolatedRoot(t);
  const out = runProbe(t, root, PRELUDE + `
    fs.mkdirSync(path.join(dataDir, 'accounts'), { recursive: true });
    write(path.join(dataDir, 'accounts', 'tgt0001.info'), authJson('tgt0001', '目标'));
    write(mirrorFile, authJson('old0001', '旧号'));
    write(liveFile, authJson('old0001', '旧号'));
    const lib = require(LIB);
    const result = lib.switchTo(dataDir, 'tgt0001', () => {});
    console.log(JSON.stringify({
      mirror: uidOf(mirrorFile),
      live: uidOf(liveFile),
      liveAuthWritten: result.liveAuthWritten === true,
      liveAuthFile: result.liveAuthFile,
    }));
  `);
  assert.equal(out.mirror, 'tgt0001');
  assert.equal(out.live, 'tgt0001', '只写镜像位会让客户端重启后读回旧账号');
  assert.equal(out.liveAuthWritten, true);
  assert.equal(out.liveAuthFile, path.join(root, '.workbuddy', 'auth', 'workbuddy-desktop.info'));
});

test('切换账号时两处登录位的退出标记一起清（否则 5.13 客户端停在登录欢迎页）', (t) => {
  const root = isolatedRoot(t);
  const out = runProbe(t, root, PRELUDE + `
    fs.mkdirSync(path.join(dataDir, 'accounts'), { recursive: true });
    write(path.join(dataDir, 'accounts', 'tgt0003.info'), authJson('tgt0003', '目标'));
    write(mirrorFile, authJson('old0003', '旧号'));
    write(liveFile, authJson('old0003', '旧号'));
    // 客户端在客户端位写登出标记；老逻辑只清扩展目录那处，切完号客户端仍按未登录取。
    write(liveFile + '.logged-out', '{"loggedOut":true}');
    write(mirrorFile + '.logged-out', '{"loggedOut":true}');
    const lib = require(LIB);
    const result = lib.switchTo(dataDir, 'tgt0003', () => {});
    console.log(JSON.stringify({
      live: uidOf(liveFile),
      liveMarker: fs.existsSync(liveFile + '.logged-out'),
      mirrorMarker: fs.existsSync(mirrorFile + '.logged-out'),
      liveAuthWritten: result.liveAuthWritten === true,
    }));
  `);
  assert.equal(out.live, 'tgt0003');
  assert.equal(out.liveAuthWritten, true);
  assert.equal(out.liveMarker, false, '客户端位登出标记必须清掉，否则 WorkBuddy 5.13 忽略刚写入的登录文件');
  assert.equal(out.mirrorMarker, false, '扩展目录登出标记保持原有清理行为');
});

test('客户端登录目录不存在时保持旧行为，只写镜像位且不报错', (t) => {
  const root = isolatedRoot(t);
  const out = runProbe(t, root, PRELUDE + `
    fs.mkdirSync(path.join(dataDir, 'accounts'), { recursive: true });
    write(path.join(dataDir, 'accounts', 'tgt0002.info'), authJson('tgt0002', '目标'));
    write(mirrorFile, authJson('old0002', '旧号'));
    const lib = require(LIB);
    const result = lib.switchTo(dataDir, 'tgt0002', () => {});
    console.log(JSON.stringify({
      mirror: uidOf(mirrorFile),
      liveExists: fs.existsSync(liveFile),
      liveAuthWritten: result.liveAuthWritten === true,
    }));
  `);
  assert.equal(out.mirror, 'tgt0002');
  assert.equal(out.liveExists, false, '旧版客户端没有该目录，不能凭空创建登录位');
  assert.equal(out.liveAuthWritten, false);
});
