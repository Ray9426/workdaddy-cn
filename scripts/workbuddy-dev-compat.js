'use strict';

// [wd-5.14] WorkBuddy 5.14.2+ 开发态兼容（Windows 官方版）
//
// 5.14.2 起打包版启动时会剥离 --remote-debugging-port / --inspect 等调试参数，
// 仅当 isOfficeDevToolsEnabled() 为真才放行；打包版唯一可控杠杆是给客户端进程设
// NODE_ENV=development（同时设 WORKBUDDY_REMOTE_DEBUGGING_PORT 更稳妥）。
// 但 NODE_ENV=development 会让客户端把登录凭据读写位置从
//   workbuddy-desktop.info    / workbuddy-desktop-ai.info
// 切到
//   workbuddy-desktop-dev.info / workbuddy-desktop-ai-dev.info
// 因此必须同时：
//   1) 在启动环境里注入 NODE_ENV=development（workbuddy-launch-env.js 调用本模块）；
//   2) 让 WorkDaddy 的登录位 AUTH_FILE 跟随带 -dev 后缀的文件名（lib.js 调用）；
//   3) 首次迁移：把旧的正式登录文件复制到 -dev 文件（两处登录位），并把旧文件
//      改名移出 *.info 扫描范围，避免旧账号残影被当成当前登录或被"假退出"复活。
//
// 仅 Windows 官方 workbuddy-cn / workbuddy-ai 且已安装版本 >= 5.14.2 时启用；
// 低版本保持原行为，不改变 ≤5.13.x 用户的登录文件位置与启动环境。

const fs = require('fs');
const path = require('path');

const DEVTOOLS_COMPAT_VERSION = [5, 14, 2];
const DEVTOOLS_COMPAT_PROFILES = new Set(['workbuddy-cn', 'workbuddy-ai']);
const PROD_AUTH_FILE_PATTERN = /^workbuddy-desktop(?:-ai)?\.info$/i;
const PROD_BACKUP_SUFFIX = '.wd-prod-backup';
const MIGRATION_MARKER = 'workbuddy-dev-auth-migration.json';

function parseVersionParts(value) {
  const match = String(value == null ? '' : value).trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersionParts(left, right) {
  for (let index = 0; index < 3; index++) {
    const diff = (left[index] || 0) - (right[index] || 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

function installedVersionParts(profile) {
  const parts = [];
  const installRoot = profile && profile.appPath ? path.dirname(profile.appPath) : '';
  if (installRoot) {
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(installRoot, 'versions'), { withFileTypes: true });
    } catch (_) { entries = []; }
    for (const entry of entries) {
      if (!entry || !entry.isDirectory() || String(entry.name).startsWith('.')) continue;
      const version = parseVersionParts(entry.name);
      if (version) parts.push(version);
    }
  }
  // versions 目录缺失（例如便携/降级残留）时退回客户端自己写的 last-launch.json。
  if (!parts.length && profile && profile.dataRoot) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(profile.dataRoot, 'last-launch.json'), 'utf8'));
      const version = parseVersionParts(parsed && parsed.version);
      if (version) parts.push(version);
    } catch (_) {}
  }
  return parts;
}

function detectWorkBuddyDevToolsCompat(profile, platform = process.platform) {
  if (platform !== 'win32' || !profile || profile.kind !== 'workbuddy') return false;
  if (profile.customTarget || !DEVTOOLS_COMPAT_PROFILES.has(profile.id)) return false;
  const versions = installedVersionParts(profile);
  if (!versions.length) return false;
  const newest = versions.reduce((max, cur) => (compareVersionParts(cur, max) > 0 ? cur : max), versions[0]);
  return compareVersionParts(newest, DEVTOOLS_COMPAT_VERSION) >= 0;
}

function isWorkBuddyDevToolsCompat(profile, platform = process.platform) {
  if (!profile) return false;
  if (typeof profile.devToolsCompat === 'boolean') return profile.devToolsCompat;
  return detectWorkBuddyDevToolsCompat(profile, platform);
}

function devAuthFileName(baseName) {
  const name = String(baseName || '');
  if (!name || /-dev\.info$/i.test(name) || !PROD_AUTH_FILE_PATTERN.test(name)) return name;
  return name.replace(/\.info$/i, '-dev.info');
}

function devAuthFileForPath(file) {
  if (!file) return file;
  return path.join(path.dirname(file), devAuthFileName(path.basename(file)));
}

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch (_) { return false; }
}

function samePath(a, b) {
  return !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

// 首次把正式登录文件迁移到开发态登录位（每个安装/数据目录只做一次）。
// 返回 { migrated, reason, devBase, source }；任何失败不抛出，由调用方兜底。
function ensureWorkBuddyDevAuthMigrated(profile, dataDir, log = () => {}) {
  if (!isWorkBuddyDevToolsCompat(profile)) return { migrated: false, reason: 'not-compat' };
  if (!profile.authFile || !profile.dataRoot || !dataDir) return { migrated: false, reason: 'missing-paths' };
  const markerPath = path.join(dataDir, MIGRATION_MARKER);
  if (isFile(markerPath)) return { migrated: false, reason: 'already' };

  const extDir = path.dirname(profile.authFile);
  const mirrorProd = path.join(extDir, path.basename(profile.authFile));
  const liveDir = path.join(profile.dataRoot, 'auth');
  const liveProd = path.join(liveDir, path.basename(profile.authFile));
  const baseName = path.basename(profile.authFile);
  const devBase = devAuthFileName(baseName);
  if (!devBase || devBase === baseName) return { migrated: false, reason: 'not-official-name' };

  // 客户端真正读取的 live 文件优先作为种子（扩展目录镜像可能更旧）。
  const source = [liveProd, mirrorProd].find(isFile);
  if (!source) return { migrated: false, reason: 'no-prod-auth' };

  const positions = [
    { dir: extDir, prod: mirrorProd, dev: path.join(extDir, devBase) },
    { dir: liveDir, prod: liveProd, dev: path.join(liveDir, devBase) },
  ];
  for (const position of positions) {
    try {
      if (!fs.existsSync(position.dir)) fs.mkdirSync(position.dir, { recursive: true, mode: 0o700 });
      if (!isFile(position.dev)) {
        const temp = `${position.dev}.tmp-${process.pid}`;
        fs.copyFileSync(source, temp);
        try { fs.chmodSync(temp, 0o600); } catch (_) {}
        fs.renameSync(temp, position.dev);
      }
      // 旧的正式登录位连带的退出标记/退出来源一起改名到开发态文件名，
      // 保持"已退出"语义不丢；正式登录文件本身改名移出 *.info 扫描范围。
      for (const sidecar of ['.logged-out', '.logout-origin.json']) {
        const from = `${position.prod}${sidecar}`;
        const to = `${position.dev}${sidecar}`;
        if (isFile(from) && !fs.existsSync(to)) {
          try { fs.renameSync(from, to); } catch (_) {}
        }
      }
      if (isFile(position.prod)) {
        const backup = `${position.prod}${PROD_BACKUP_SUFFIX}`;
        try {
          if (fs.existsSync(backup)) fs.unlinkSync(backup);
          fs.renameSync(position.prod, backup);
        } catch (error) {
          log(`[wd-5.14] 隐藏旧登录文件失败（不影响使用）: ${path.basename(position.prod)} ${error && error.message || error}`);
        }
      }
    } catch (error) {
      log(`[wd-5.14] 迁移开发态登录位失败（不改动原登录文件）: ${error && error.message || error}`);
      return { migrated: false, reason: 'io-error' };
    }
  }
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(markerPath, JSON.stringify({
      version: 1,
      migratedAt: new Date().toISOString(),
      profileId: profile.id,
      devAuthFile: devBase,
      prodBackupSuffix: PROD_BACKUP_SUFFIX,
    }, null, 2) + '\n', 'utf8');
  } catch (error) {
    log(`[wd-5.14] 写入开发态登录位迁移标记失败: ${error && error.message || error}`);
  }
  log(`[wd-5.14] 已迁移开发态登录位 ${baseName} -> ${devBase}（旧文件改名为 ${baseName}${PROD_BACKUP_SUFFIX}）`);
  return { migrated: true, reason: 'migrated', devBase, source };
}

module.exports = {
  DEVTOOLS_COMPAT_VERSION,
  PROD_BACKUP_SUFFIX,
  MIGRATION_MARKER,
  parseVersionParts,
  compareVersionParts,
  detectWorkBuddyDevToolsCompat,
  isWorkBuddyDevToolsCompat,
  devAuthFileName,
  devAuthFileForPath,
  ensureWorkBuddyDevAuthMigrated,
  // 测试用：清理 marker 便于重复验证
  _internals: { installedVersionParts, samePath },
};
