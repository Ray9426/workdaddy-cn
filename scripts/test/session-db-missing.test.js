'use strict';

// 新装客户端时宿主的会话库可能还没生成（WorkDaddy 的 workbuddy.db、
// CodeDaddy 的 codebuddy.db）。node:sqlite 以只读方式打开不存在的文件只会返回
// “unable to open database file”，面板把它当成“会话加载失败”，用户会以为会话被删光。
// 这里锁定三件事：错误分类、写入时自建目录、面板显示空态而不是报错。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  createSessionDb,
  probeDbPath,
  SESSION_DB_MISSING,
  SESSION_DB_UNREADABLE,
} = require('../session-db.js');

let nodeSqlite = null;
try { nodeSqlite = require('node:sqlite'); } catch (_) { /* 老版本 Node 走 CLI 后端 */ }
const hasNodeSqlite = !!(nodeSqlite && typeof nodeSqlite.DatabaseSync === 'function');

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codedaddy-session-db-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('宿主会话库不存在时分类为 SESSION_DB_MISSING，不暴露 sqlite 原始文案', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'not-created-yet', 'workbuddy.db');
  const db = createSessionDb({ dbPath });
  await assert.rejects(() => db.all('SELECT 1 AS value;'), (error) => {
    assert.equal(error.code, SESSION_DB_MISSING, '缺库必须单独标记，前端才能显示空态');
    assert.equal(error.dbPath, dbPath, '错误必须带上真实路径，便于用户反馈与排障');
    assert.match(error.message, /尚未生成/, '文案要说明库还没生成，而不是“加载失败”');
    assert.doesNotMatch(error.message, /unable to open database file|SQLITE_CANTOPEN/,
      '不能把 sqlite 原始英文错误透给用户');
    return true;
  });
});

test('路径被目录占用时分类为 SESSION_DB_UNREADABLE', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'occupied');
  fs.mkdirSync(dbPath);
  const db = createSessionDb({ dbPath });
  await assert.rejects(() => db.all('SELECT 1 AS value;'), (error) => {
    assert.equal(error.code, SESSION_DB_UNREADABLE);
    assert.match(error.message, /占用/);
    return true;
  });
});

test('写操作会自建库目录，新装用户也能建表并读回', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'nested', 'data', 'credit-usage.db');
  const db = createSessionDb({ dbPath });
  await db.run('CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT NOT NULL);');
  await db.run('INSERT INTO t (value) VALUES (?);', ['ok']);
  const rows = await db.all('SELECT value FROM t;');
  assert.deepEqual(rows.map((row) => row.value), ['ok']);
  assert.ok(fs.existsSync(dbPath), 'run 必须真的创建库文件，而不是静默失败');
});

test('缺表等 SQL 错误保持原文案，不被误判成库缺失', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'schema.db');
  const db = createSessionDb({ dbPath });
  await db.run('CREATE TABLE present (id INTEGER);');
  await assert.rejects(() => db.all('SELECT * FROM missing;'), (error) => {
    assert.equal(error.code, undefined, '缺表不是打开失败，不能被分类成 SESSION_DB_MISSING');
    assert.match(error.message, /^sqlite 查询失败: /);
    assert.match(error.message, /no such table/);
    return true;
  });
});

test('daemon 在缺库时给会话页返回空态，并把错误翻译成可读文案', () => {
  const root = path.join(__dirname, '..');
  const daemon = fs.readFileSync(path.join(root, 'daemon.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

  const requireLine = /const \{ createSessionDb, normalizeSessionIdBatch, parameterCount, SESSION_DB_MISSING(?:, SESSION_DB_UNREADABLE)? \} = require\('\.\/session-db\.js'\)/;
  assert.match(daemon, requireLine, 'daemon 必须引用统一的缺库标记，不能自己拼字符串');

  // 会话列表：缺库是空态（200），不是 500；必须带可操作提示与真实路径。
  assert.match(daemon, /if \(e && e\.code === SESSION_DB_MISSING\) \{[\s\S]{0,600}sessionDbMissing: true,[\s\S]{0,300}sessionDbPath: e\.dbPath \|\| ''/,
    '会话列表在缺库时必须返回 200 + sessionDbMissing + 路径');
  assert.match(daemon, /sessionDbMissing: true,[\s\S]{0,400}hint: '[^']*会话数据库[^']*'/,
    '空态必须给出“客户端生成后刷新”的指引');

  // 工作区筛选同样不能把 500 抛给面板。
  assert.match(daemon, /p === '\/api\/sessions\/workspaces'[\s\S]{0,600}SESSION_DB_MISSING[\s\S]{0,200}workspaces: \[\]/,
    '工作区筛选在缺库时应返回空数组');
});

test('inject 的会话页把缺库渲染成空态而不是加载失败', () => {
  const root = path.join(__dirname, '..');
  const inject = fs.readFileSync(path.join(root, 'inject.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

  assert.match(inject, /if \(d && d\.sessionDbMissing\) \{[\s\S]{0,700}listEl\.innerHTML = '<div class="wbs-empty">'/,
    '前端必须识别 sessionDbMissing 并渲染空态说明');
  assert.match(inject, /esc\(d\.hint \|\|[^)]*\)/, '空态必须使用 daemon 返回的指引文案');
});

// ---------------------------------------------------------------------------
// 5.2.0.8 事故回归：库文件就在原地、内容完好，只是一次 stat/打开失败被无条件
// 判成 missing，面板于是显示“共 0 个会话 / 还没有找到会话数据”，用户以为会话
// 被删光（Issue #33 / #38）。以下用例把「不存在」与「读不到」彻底分开。
// ---------------------------------------------------------------------------

test('probeDbPath 只把真正不存在的路径判为 missing', (t) => {
  const root = tempRoot(t);

  const missing = path.join(root, 'not-created-yet', 'workbuddy.db');
  assert.deepEqual(probeDbPath(missing), { state: 'missing', errno: 'ENOENT' });

  const asDir = path.join(root, 'occupied');
  fs.mkdirSync(asDir);
  assert.equal(probeDbPath(asDir).state, 'blocked');

  const asFile = path.join(root, 'session.db');
  fs.writeFileSync(asFile, '');
  assert.equal(probeDbPath(asFile).state, 'file');

  const source = fs.readFileSync(path.join(__dirname, '..', 'session-db.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  assert.match(source, /MISSING_ERRNOS = new Set\(\['ENOENT', 'ENOTDIR'\]\)/,
    '只有 ENOENT/ENOTDIR 能算“库还没生成”');
  assert.doesNotMatch(source, /catch \(_\) \{\s*return 'missing';/,
    'stat 失败一律判 missing 就是 5.2.0.8 的事故写法');
});

test('只读打开瞬时失败会退避重试，不会直接渲染成缺库', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'exists.db');
  const seed = createSessionDb({ dbPath });
  await seed.run('CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT NOT NULL);');
  await seed.run('INSERT INTO t (value) VALUES (?);', ['ok']);

  let attempts = 0;
  const flakySqlite = {
    DatabaseSync: function DatabaseSync(target, options) {
      attempts += 1;
      // 模拟客户端写事务/杀软扫描期间的瞬时占用：前两次打不开，第三次恢复。
      if (attempts <= 2) throw new Error('unable to open database file');
      return new nodeSqlite.DatabaseSync(target, options);
    },
  };
  const db = createSessionDb({ dbPath, nodeSqlite: flakySqlite });
  const rows = await db.all('SELECT value FROM t;');
  assert.equal(attempts, 3, '瞬时失败必须重试，而不是第一次失败就报错');
  assert.deepEqual(rows.map((row) => row.value), ['ok'], '重试成功后必须读到真实数据');
});

test('文件存在但一直打不开时报 SESSION_DB_UNREADABLE，绝不报缺库', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'locked.db');
  const seed = createSessionDb({ dbPath });
  await seed.run('CREATE TABLE t (id INTEGER PRIMARY KEY);');

  const alwaysBusy = {
    DatabaseSync: function DatabaseSync() {
      throw new Error('unable to open database file');
    },
  };
  const db = createSessionDb({ dbPath, nodeSqlite: alwaysBusy });
  await assert.rejects(() => db.all('SELECT 1;'), (error) => {
    assert.equal(error.code, SESSION_DB_UNREADABLE, '库存在却打不开时必须报“读不到”，不能报“尚未生成”');
    assert.equal(error.dbPath, dbPath);
    assert.match(error.message, /无法打开/);
    return true;
  });
});

test('daemon 与 inject 都把「读不到」当可重试故障，不清空会话列表', () => {
  const root = path.join(__dirname, '..');
  const daemon = fs.readFileSync(path.join(root, 'daemon.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const inject = fs.readFileSync(path.join(root, 'inject.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

  assert.match(daemon, /SESSION_DB_UNREADABLE\) \{[\s\S]{0,400}sessionDbUnreadable: true,[\s\S]{0,200}retryable: true/,
    '会话列表读不到库时必须返回 503 + sessionDbUnreadable + retryable');
  assert.match(daemon, /503, \{\s*ok: false,\s*workspaces: \[\], sessionDbUnreadable: true/,
    '工作区筛选同样要区分“读不到”与“没有库”');
  assert.match(inject, /var unreadable = !!\(e && e\.payload && e\.payload\.sessionDbUnreadable\)/,
    '前端必须识别 sessionDbUnreadable 分支');
  assert.match(inject, /wbs-sess-retry[\s\S]{0,200}loadSessions\(\)/,
    '前端必须给出可点的重试入口');
});
