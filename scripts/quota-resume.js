'use strict';

// 积分耗尽自动轮换续跑：daemon 侧的待办记录。
// 切换账号会冷重启客户端（渲染进程销毁），因此「切换后要打开哪个会话、发了没有」
// 不能只放在页面内存里，必须由 daemon 持久化；渲染进程重载后轮询这份记录继续执行。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

const STATUSES = new Set(['pending-sync', 'ready', 'sending', 'sent', 'failed']);
const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_SENDING_TTL_MS = 90 * 1000;
const DEFAULT_TERMINAL_TTL_MS = 2 * 60 * 1000;

function safeId(value, maxLength = 200) {
  const text = String(value == null ? '' : value).trim();
  if (!text || text.length > maxLength || text === '.' || text === '..') return '';
  if (/[\\/\x00-\x1f\x7f]/.test(text) || /^[ .]|[ .]$/.test(text) || /[<>:"|?*]/.test(text)) return '';
  return text;
}

function sanitizeRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = safeId(raw.id, 80);
  const sessionId = safeId(raw.sessionId);
  const status = String(raw.status || '');
  if (!id || !sessionId || !STATUSES.has(status)) return null;
  const createdAt = Number(raw.createdAt);
  const updatedAt = Number(raw.updatedAt);
  if (!Number.isFinite(createdAt) || !Number.isFinite(updatedAt)) return null;
  return {
    id,
    kind: String(raw.kind || 'quota-exhausted').slice(0, 40),
    status,
    sourceUid: String(raw.sourceUid || '').slice(0, 128),
    targetUid: String(raw.targetUid || '').slice(0, 128),
    targetName: String(raw.targetName || '').slice(0, 120),
    sessionId,
    targetSessionId: safeId(raw.targetSessionId),
    jobId: String(raw.jobId || '').slice(0, 80),
    error: String(raw.error || '').slice(0, 240),
    createdAt,
    updatedAt,
  };
}

function publicRecord(record) {
  if (!record) return null;
  return {
    id: record.id,
    kind: record.kind,
    status: record.status,
    sourceUid: record.sourceUid,
    targetUid: record.targetUid,
    targetName: record.targetName,
    sessionId: record.sessionId,
    targetSessionId: record.targetSessionId || '',
    error: record.error || '',
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function createQuotaResumeStore(file, options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const idleTtlMs = Number.isFinite(options.idleTtlMs) ? options.idleTtlMs : DEFAULT_IDLE_TTL_MS;
  const sendingTtlMs = Number.isFinite(options.sendingTtlMs) ? options.sendingTtlMs : DEFAULT_SENDING_TTL_MS;
  const terminalTtlMs = Number.isFinite(options.terminalTtlMs) ? options.terminalTtlMs : DEFAULT_TERMINAL_TTL_MS;
  let record = load();

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return sanitizeRecord(parsed && parsed.record);
    } catch (_) {
      return null;
    }
  }

  function persist() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      replaceFileWithRetry(file, JSON.stringify({ version: 1, record }, null, 2), 0o600);
    } catch (_) { /* 记录是尽力而为的提示：落盘失败不能影响账号切换本身 */ }
  }

  function refreshExpiry() {
    if (!record) return null;
    const t = now();
    const updatedAge = t - Number(record.updatedAt || 0);
    const createdAge = t - Number(record.createdAt || 0);
    if (record.status === 'pending-sync' || record.status === 'ready') {
      if (createdAge > idleTtlMs) {
        record = Object.assign({}, record, {
          status: 'failed', error: '等待自动续跑超时，已放弃', updatedAt: t,
        });
        persist();
      }
    } else if (record.status === 'sending') {
      if (updatedAge > sendingTtlMs) {
        record = Object.assign({}, record, {
          status: 'failed', error: '发送结果未确认，请检查会话', updatedAt: t,
        });
        persist();
      }
    } else if (record.status === 'sent' || record.status === 'failed') {
      if (updatedAge > terminalTtlMs) {
        record = null;
        persist();
      }
    }
    return record;
  }

  function get() {
    return publicRecord(refreshExpiry());
  }

  function create(input = {}) {
    const sessionId = safeId(input.sessionId);
    if (!sessionId) throw new Error('待续跑会话 ID 无效');
    const status = String(input.status || 'pending-sync');
    if (!STATUSES.has(status) || status === 'sent' || status === 'failed') throw new Error('待续跑记录状态无效');
    const targetSessionId = safeId(input.targetSessionId);
    if (status === 'ready' && !targetSessionId) throw new Error('待续跑目标会话 ID 无效');
    const t = now();
    record = {
      id: crypto.randomUUID(),
      kind: String(input.kind || 'quota-exhausted').slice(0, 40),
      status,
      sourceUid: String(input.sourceUid || '').slice(0, 128),
      targetUid: String(input.targetUid || '').slice(0, 128),
      targetName: String(input.targetName || '').slice(0, 120),
      sessionId,
      targetSessionId: status === 'ready' ? targetSessionId : '',
      jobId: '',
      error: String(input.error || '').slice(0, 240),
      createdAt: t,
      updatedAt: t,
    };
    persist();
    return publicRecord(record);
  }

  function current() {
    return refreshExpiry();
  }

  function attachJob(id, jobId) {
    if (!record || record.id !== String(id || '')) return { ok: false, error: '待续跑记录不存在或已更新' };
    record = Object.assign({}, record, { jobId: String(jobId || '').slice(0, 80), updatedAt: now() });
    persist();
    return { ok: true, record: publicRecord(record) };
  }

  function attachTarget(id, targetSessionId) {
    if (!record || record.id !== String(id || '')) return { ok: false, error: '待续跑记录不存在或已更新' };
    if (record.status !== 'pending-sync') return { ok: true, record: publicRecord(record) };
    const targetId = safeId(targetSessionId);
    const t = now();
    record = Object.assign({}, record, targetId
      ? { status: 'ready', targetSessionId: targetId, error: '', updatedAt: t }
      : { status: 'failed', error: '会话同步未完成，未找到目标会话', updatedAt: t });
    persist();
    return { ok: true, record: publicRecord(record) };
  }

  function markSending(id, uid) {
    const currentRecord = refreshExpiry();
    if (!currentRecord || currentRecord.id !== String(id || '')) return { ok: false, error: '待续跑记录不存在或已更新' };
    if (uid && currentRecord.targetUid && String(uid) !== currentRecord.targetUid) {
      return { ok: false, error: '当前账号与待续跑目标不一致' };
    }
    if (currentRecord.status !== 'ready') {
      return { ok: false, error: currentRecord.status === 'sending' ? '自动续跑正在发送中' : '待续跑记录当前不可发送' };
    }
    record = Object.assign({}, currentRecord, { status: 'sending', updatedAt: now() });
    persist();
    return { ok: true, record: publicRecord(record) };
  }

  function complete(id, status, error) {
    if (!record || record.id !== String(id || '')) return { ok: false, error: '待续跑记录不存在或已更新' };
    if (status !== 'sent' && status !== 'failed') return { ok: false, error: '完成状态无效' };
    if (status === 'sent' && record.status !== 'sending') return { ok: false, error: '待续跑记录不在发送阶段' };
    if (status === 'failed' && (record.status === 'sent' || record.status === 'failed')) {
      return { ok: true, record: publicRecord(record) };
    }
    record = Object.assign({}, record, {
      status,
      error: status === 'failed' ? String(error || '自动续跑失败').slice(0, 240) : '',
      updatedAt: now(),
    });
    persist();
    return { ok: true, record: publicRecord(record) };
  }

  function fail(id, error) {
    if (!record || record.id !== String(id || '')) return { ok: false, error: '待续跑记录不存在或已更新' };
    if (record.status === 'sent' || record.status === 'failed') return { ok: true, record: publicRecord(record) };
    record = Object.assign({}, record, {
      status: 'failed', error: String(error || '自动续跑失败').slice(0, 240), updatedAt: now(),
    });
    persist();
    return { ok: true, record: publicRecord(record) };
  }

  function clear(id) {
    if (!record) return;
    if (id && record.id !== String(id)) return;
    record = null;
    persist();
  }

  return { get, create, current, attachJob, attachTarget, markSending, complete, fail, clear, publicRecord };
}

module.exports = {
  STATUSES,
  DEFAULT_IDLE_TTL_MS,
  DEFAULT_SENDING_TTL_MS,
  DEFAULT_TERMINAL_TTL_MS,
  createQuotaResumeStore,
  sanitizeRecord,
  publicRecord,
};