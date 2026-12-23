'use strict';

// 账号被服务端吊销（refresh token revoked）后的状态回归：
//   每日保活 / 面板刷新会用备份里的 refresh token 调官方刷新接口；一旦返回
//   invalid_grant（refresh token revoked），这份备份不可能再续期，但旧实现只写日志：
//   - /api/accounts 里该账号仍是 authValid=true（面板显示正常），用户看不出要重新登录；
//   - 轮换 / 耗尽续跑还会把它当有效账号反复尝试。
// 现在把「已吊销」记进 token-refresh-state.json（带备份签名），面板按 authValid=false
// 展示「需重新登录」；备份文件被重新写入（重新登录）后签名变化，标记自动失效。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function readSource(name) {
  return fs.readFileSync(path.join(__dirname, '..', name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

const daemon = readSource('daemon.js');

test('刷新失败分类：只有明确的吊销 / invalid_grant 才算失效，普通网络失败不算', () => {
  const match = daemon.match(/function isRefreshTokenRevokedError\(error\) \{\n([\s\S]*?)\n\}/);
  assert.ok(match, '必须声明 isRefreshTokenRevokedError');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext('function isRefreshTokenRevokedError(error) {\n' + match[1] + '\n}', ctx);
  const isRevoked = ctx.isRefreshTokenRevokedError;
  // 实测线上返回的错误文案
  assert.equal(isRevoked('12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)'), true);
  assert.equal(isRevoked('invalid_grant'), true);
  assert.equal(isRevoked('refresh token revoked'), true);
  // 普通失败不能误标成吊销，否则会把只是临时超时的账号标成「需重新登录」
  assert.equal(isRevoked('timeout'), false);
  assert.equal(isRevoked('HTTP 500'), false);
  assert.equal(isRevoked(''), false);
  assert.equal(isRevoked(null), false);
});

test('刷新返回吊销错误时记录 revoked 状态（带备份签名）', () => {
  const failBranch = daemon.slice(daemon.indexOf('const result = await refreshAuthToken(auth, { apiHost: PROFILE.apiHost'), daemon.indexOf('const nextRoot = Object.assign({}, root, { auth: result.auth });'));
  assert.match(failBranch, /if \(isRefreshTokenRevokedError\(result\.error\)\) rememberTokenRefreshRevoked\(uid, file, result\.error\);/,
    '刷新失败分支必须把吊销记进状态文件');
  const remember = daemon.match(/function rememberTokenRefreshRevoked\(uid, file, error\) \{\n([\s\S]*?)\n\}/);
  assert.ok(remember, '必须声明 rememberTokenRefreshRevoked');
  assert.match(remember[1], /revoked: true/, '记录要带 revoked 标记');
  assert.match(remember[1], /signature,/, '记录要带当前备份签名');
  assert.match(remember[1], /credentialsPersisted: false/, '吊销记录不能冒充「凭据已落盘」');
  assert.match(remember[1], /saveTokenRefreshState\(\);/, '吊销状态要即时落盘');
});

test('账号列表：吊销记录签名与备份一致时 authValid=false', () => {
  const listBlock = daemon.slice(daemon.indexOf('function listAccountsWithRuntimeTokenCache() {'), daemon.indexOf('async function refreshAccountBackupToken('));
  assert.match(listBlock, /stateRecord\.revoked === true && stateRecord\.signature === signature/,
    '只有签名匹配当前备份时才认定吊销（备份被重写后自动失效）');
  assert.match(listBlock, /return Object\.assign\(\{\}, account, \{ authValid: false, tokenRevoked: true \}\);/,
    '吊销账号在 /api/accounts 里必须呈现 authValid=false');
  // 成功刷新后 rememberTokenRefreshSuccess 整条覆盖旧记录 → revoked 被清掉
  const success = daemon.match(/function rememberTokenRefreshSuccess\(uid, file, auth\) \{\n([\s\S]*?)\n\}/);
  assert.ok(success, '必须保留 rememberTokenRefreshSuccess');
  assert.doesNotMatch(success[1], /revoked/, '成功记录不带 revoked（整条覆盖旧状态）');
});