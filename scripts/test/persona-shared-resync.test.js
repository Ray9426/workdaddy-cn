'use strict';

// 2026-12-25 回归：用户在「退出登录」后的官方登录页登录了另一个账号（或直接在 WorkBuddy
// 客户端换号），不经过 /api/switch，persona/settings.json 的 activeUid 仍停在旧账号。
// 旧逻辑在 syncSharedPersonaForSwitch 里直接抛「当前账号已变化，请在账号设置中重新选择
// 共享来源」，导致之后所有切号与逐账号自动化任务全部失败。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const persona = require(path.join(root, 'persona.js'));

const A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const C = 'cccccccc-3333-4333-8333-cccccccccccc';
const ACCOUNTS = [{ uid: A, nickname: '账号A' }, { uid: B, nickname: '账号B' }, { uid: C, nickname: '账号C' }];
const IDENTITY = ['IDENTITY.md', 'USER.md', 'SOUL.md', 'MEMORY.md'];

function writeFiles(dir, content) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'IDENTITY.md'), 'identity:' + content);
  fs.writeFileSync(path.join(dir, 'USER.md'), 'user:' + content);
  fs.writeFileSync(path.join(dir, 'SOUL.md'), 'soul:' + content);
  fs.writeFileSync(path.join(dir, 'MEMORY.md'), 'memory:' + content);
  fs.writeFileSync(path.join(dir, 'workspace-state.json'), JSON.stringify({ version: 1, onboardingCompletedAt: '2026-12-01T00:00:00.000Z' }));
}

function setup(t, { activeUid = B, sharedFrom = B, currentContent = 'current-own' } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-persona-resync-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dataRoot = path.join(base, 'workbuddy');
  const backupRoot = path.join(base, 'workdaddy');
  fs.mkdirSync(dataRoot, { recursive: true });
  // 共享规范副本与 activeUid 的投影目录内容一致（上一次共享生效的结果）。
  writeFiles(path.join(backupRoot, 'persona', 'shared'), 'shared-v2');
  writeFiles(persona.personaDir(dataRoot, sharedFrom), 'shared-v2');
  writeFiles(persona.personaDir(dataRoot, A), currentContent);
  writeFiles(persona.personaDir(dataRoot, C), 'target-old');
  persona.writePersonaSettings(backupRoot, { mode: 'shared', noticeDismissed: true, activeUid });
  return { dataRoot, backupRoot, accounts: ACCOUNTS };
}

function readIdentity(uid, ctx) {
  return fs.readFileSync(path.join(persona.personaDir(ctx.dataRoot, uid), 'IDENTITY.md'), 'utf8');
}

test('activeUid 过期时切号不再报错：用上一份共享投影完成切换并纠正 activeUid', (t) => {
  // activeUid 停在 B，但用户已经在官方登录页登录了 A（当前账号 = A），再切到 C。
  const ctx = setup(t);
  const result = persona.syncSharedPersonaForSwitch({ ...ctx, sourceUid: A, targetUid: C });
  assert.equal(result.changed, true, '目标账号应被投影为共享内容');
  assert.equal(typeof result.rollback, 'function', '仍要返回 rollback 供冷退出失败时回滚');
  assert.equal(readIdentity(C, ctx), 'identity:shared-v2', '目标账号必须拿到上一份共享投影的内容');
  assert.equal(readIdentity(A, ctx), 'identity:current-own', '过期场景不改写切走后的旧账号目录');
  assert.equal(persona.readPersonaSettings(ctx.backupRoot).activeUid, C, 'activeUid 必须纠正为目标账号');
});

test('activeUid 目录不可用时回退到共享规范副本', (t) => {
  const ctx = setup(t);
  fs.rmSync(persona.personaDir(ctx.dataRoot, B), { recursive: true, force: true });
  persona.syncSharedPersonaForSwitch({ ...ctx, sourceUid: A, targetUid: C });
  assert.equal(readIdentity(C, ctx), 'identity:shared-v2', '必须从 persona/shared 规范副本恢复');
  assert.equal(persona.readPersonaSettings(ctx.backupRoot).activeUid, C);
});

test('上一份共享投影与规范副本都缺失时，回退用当前账号目录', (t) => {
  const ctx = setup(t, { currentContent: 'current-newer' });
  fs.rmSync(persona.personaDir(ctx.dataRoot, B), { recursive: true, force: true });
  fs.rmSync(path.join(ctx.backupRoot, 'persona', 'shared'), { recursive: true, force: true });
  persona.syncSharedPersonaForSwitch({ ...ctx, sourceUid: A, targetUid: C });
  assert.equal(readIdentity(C, ctx), 'identity:current-newer', '前两个来源都不可用时用当前账号目录');
  assert.equal(persona.readPersonaSettings(ctx.backupRoot).activeUid, C);
});

test('所有共享来源都不可用时给出可操作错误', (t) => {
  const ctx = setup(t);
  for (const uid of [A, B, C]) fs.rmSync(persona.personaDir(ctx.dataRoot, uid), { recursive: true, force: true });
  fs.rmSync(path.join(ctx.backupRoot, 'persona', 'shared'), { recursive: true, force: true });
  assert.throws(() => persona.syncSharedPersonaForSwitch({ ...ctx, sourceUid: A, targetUid: C }),
    /共享个性化来源不可用，请在账号设置中重新选择共享来源/);
});

test('reconcile：启动/备份时把共享个性化重新对齐当前账号并更新 activeUid', (t) => {
  const ctx = setup(t);
  const result = persona.reconcileSharedPersonaForCurrent({ ...ctx, currentUid: A });
  assert.equal(result.adopted, true);
  assert.equal(result.previousUid, B);
  assert.equal(result.activeUid, A);
  assert.equal(readIdentity(A, ctx), 'identity:shared-v2', '当前账号必须被投影为共享内容');
  assert.equal(persona.readPersonaSettings(ctx.backupRoot).activeUid, A, 'activeUid 必须对齐当前账号');
  const again = persona.reconcileSharedPersonaForCurrent({ ...ctx, currentUid: A });
  assert.equal(again.skipped, true, '已对齐时必须是空操作');
});

test('reconcile：独立模式、未变化或账号不存在时跳过', (t) => {
  const ctx = setup(t);
  assert.equal(persona.reconcileSharedPersonaForCurrent({ ...ctx, currentUid: B }).skipped, true, 'activeUid 与当前账号一致时跳过');
  assert.equal(persona.reconcileSharedPersonaForCurrent({ ...ctx, currentUid: 'unknown-uid' }).skipped, true, '未知账号跳过');
  persona.writePersonaSettings(ctx.backupRoot, { mode: 'independent', noticeDismissed: true, activeUid: null });
  assert.equal(persona.reconcileSharedPersonaForCurrent({ ...ctx, currentUid: A }).skipped, true, '各账号独立模式不得同步');
});

test('正常切号（activeUid 与当前账号一致）保持原有行为', (t) => {
  const ctx = setup(t);
  const result = persona.syncSharedPersonaForSwitch({ ...ctx, sourceUid: B, targetUid: C });
  assert.equal(result.changed, true);
  assert.equal(readIdentity(C, ctx), 'identity:shared-v2');
  assert.equal(persona.readPersonaSettings(ctx.backupRoot).activeUid, C);
  // 正常切号仍以当前账号目录为来源（WorkBuddy 可能改过它）
  fs.writeFileSync(path.join(persona.personaDir(ctx.dataRoot, C), 'MEMORY.md'), 'memory:edited-in-C');
  persona.syncSharedPersonaForSwitch({ ...ctx, sourceUid: C, targetUid: A });
  const sharedMemory = fs.readFileSync(path.join(ctx.backupRoot, 'persona', 'shared', 'MEMORY.md'), 'utf8');
  assert.equal(sharedMemory, 'memory:edited-in-C', '当前投影目录里的最新修改要进入共享规范副本');
  assert.equal(IDENTITY.every(n => fs.existsSync(path.join(persona.personaDir(ctx.dataRoot, A), n))), true);
});

test('daemon 在启动与登录文件变化备份后调用共享个性化对齐', () => {
  const daemon = fs.readFileSync(path.join(root, 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  assert.match(daemon, /reconcileSharedPersonaForCurrent \} = require\('\.\/persona\.js'\)/, '必须导入 reconcileSharedPersonaForCurrent');
  const backupBlock = daemon.slice(daemon.indexOf('function scheduleBackup(reason) {'), daemon.indexOf('function reconcileSharedPersonaCurrent(reason) {'));
  assert.match(backupBlock, /backupCurrent\(DATA_DIR, log\);\s*reconcileSharedPersonaCurrent\('backup:' \+ reason\)/, '登录文件变化备份后必须对齐当前账号');
  assert.match(daemon, /setTimeout\(\(\) => \{ reconcileSharedPersonaCurrent\('startup'\); \}, 2500\)/, '启动 2.5 秒后必须对齐一次');
  const helper = daemon.slice(daemon.indexOf('function reconcileSharedPersonaCurrent(reason) {'), daemon.indexOf('function reconcileSharedPersonaCurrent(reason) {') + 1200);
  assert.match(helper, /PROFILE\.kind !== 'workbuddy' \|\| codeBuddyNative/, '仅 WorkBuddy 国内版 CDP 模式执行');
  assert.match(helper, /log\(`\[persona\] 当前账号/, '对齐成功要写日志');
});