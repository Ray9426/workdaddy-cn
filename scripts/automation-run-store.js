'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

// 运行历史持久化：原来是内存 Map，daemon 重启或清空日志后失败现场就丢了。
// 只保留最近 N 次运行的摘要、脱敏日志与失败账号，原子写 JSON；读取损坏时从空历史开始，
// 不影响任务执行。

const DEFAULT_MAX_RUNS = 40;
const DEFAULT_MAX_LOGS = 200;
const PUBLIC_FIELDS = [
  'id', 'taskId', 'taskName', 'status', 'phase', 'startedAt', 'finishedAt',
  'error', 'stopRequested', 'summary', 'result', 'event', 'safetyReviewTaskId',
];

function sanitizeLogLine(value) {
  // 已有运行日志由 daemon 侧负责脱敏；这里再做一次长度与换行收敛，防止持久化文件无限膨胀。
  return String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').slice(0, 600);
}

function sanitizeLogEntry(entry) {
  if (entry && typeof entry === 'object') {
    return { at: Number(entry.at) || 0, message: sanitizeLogLine(entry.message) };
  }
  return { at: 0, message: sanitizeLogLine(entry) };
}

function sanitizeSummary(summary) {
  if (!summary || typeof summary !== 'object') return null;
  const total = Math.max(0, Number(summary.total) || 0);
  return {
    total,
    success: Math.max(0, Number(summary.success) || 0),
    skipped: Math.max(0, Number(summary.skipped) || 0),
    failed: Math.max(0, Number(summary.failed) || 0),
    loopIndex: Number.isFinite(Number(summary.loopIndex)) ? Number(summary.loopIndex) : null,
    switched: summary.switched === true,
    status: ['success', 'partial', 'failed'].includes(summary.status) ? summary.status : 'success',
    failedAccounts: Array.isArray(summary.failedAccounts) ? summary.failedAccounts.slice(0, 8).map((item) => ({
      uid: String(item && item.uid || '').slice(0, 120),
      nickname: String(item && item.nickname || '').slice(0, 80),
      error: String(item && item.error || '').slice(0, 240),
    })) : [],
  };
}

function sanitizeResult(result) {
  if (!result || typeof result !== 'object') return result == null ? null : result;
  if (!result.ledger) return { ok: result.ok === true };
  const ledger = result.ledger && typeof result.ledger === 'object' ? result.ledger : {};
  return {
    ok: result.ok === true,
    ledger: {
      loops: Array.isArray(ledger.loops) ? ledger.loops.map((loop) => ({
        index: Number(loop && loop.index) || 0,
        switch: !!(loop && loop.switch),
        startedAt: Number(loop && loop.startedAt) || 0,
        finishedAt: Number(loop && loop.finishedAt) || 0,
        accounts: Array.isArray(loop && loop.accounts) ? loop.accounts.slice(0, 200) : [],
      })) : [],
      summary: sanitizeSummary(ledger.summary),
    },
  };
}

function sanitizeRun(run, maxLogs) {
  const out = {};
  for (const field of PUBLIC_FIELDS) {
    if (run && run[field] !== undefined) out[field] = run[field];
  }
  out.id = String(out.id || '');
  out.taskId = String(out.taskId || '');
  out.taskName = String(out.taskName || '').slice(0, 200);
  out.status = ['running', 'success', 'partial', 'failed', 'cancelled'].includes(out.status) ? out.status : 'failed';
  if (out.status === 'running') out.status = 'failed';
  out.startedAt = Number(out.startedAt) || 0;
  out.finishedAt = Number(out.finishedAt) || out.startedAt;
  out.error = out.error == null ? null : sanitizeLogLine(out.error).slice(0, 500);
  out.summary = sanitizeSummary(out.summary);
  out.result = sanitizeResult(out.result);
  out.logs = Array.isArray(run && run.logs) ? run.logs.slice(-Math.max(10, maxLogs)).map(sanitizeLogEntry) : [];
  return out;
}

function defaultReadStore(filePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const runs = raw && Array.isArray(raw.runs) ? raw.runs : Array.isArray(raw) ? raw : [];
    return runs.filter((run) => run && typeof run === 'object' && run.id && run.taskId).map((run) => sanitizeRun(run, DEFAULT_MAX_LOGS));
  } catch (_) {
    return [];
  }
}

function defaultWriteStore(filePath, payload) {
  const tmp = filePath + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  const text = JSON.stringify(payload, null, 2);
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    replaceFileWithRetry(filePath, text, 0o600);
  } catch (error) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    throw error;
  }
}

function createRunHistoryStore(options = {}) {
  const filePath = String(options.filePath || '').trim();
  if (!filePath) throw new Error('运行历史存储需要文件路径');
  const maxRuns = Math.max(1, Math.min(200, Number(options.maxRuns) || DEFAULT_MAX_RUNS));
  const maxLogs = Math.max(10, Math.min(500, Number(options.maxLogs) || DEFAULT_MAX_LOGS));
  const readStore = typeof options.read === 'function' ? options.read : defaultReadStore;
  const writeStore = typeof options.write === 'function' ? options.write : defaultWriteStore;
  const logger = typeof options.log === 'function' ? options.log : () => {};
  let runs = [];

  function load() {
    let loaded = [];
    try { loaded = readStore(filePath); } catch (_) { loaded = []; }
    runs = (Array.isArray(loaded) ? loaded : [])
      .filter((run) => run && typeof run === 'object' && run.id && run.taskId)
      .map((run) => sanitizeRun(run, maxLogs))
      .slice(-maxRuns);
    return runs.slice();
  }

  function persist() {
    try {
      writeStore(filePath, { schema: 1, updatedAt: Date.now(), runs });
    } catch (error) {
      logger('[automation-history] 运行历史保存失败: ' + String(error && error.message || error));
    }
  }

  load();

  return {
    filePath,
    maxRuns,
    maxLogs,
    list() { return runs.slice(); },
    get(id) { return runs.find((run) => run.id === String(id || '')) || null; },
    append(run) {
      if (!run || !run.id || !run.taskId) return null;
      const record = sanitizeRun(run, maxLogs);
      if (record.status === 'running') return null;
      const index = runs.findIndex((item) => item.id === record.id);
      if (index >= 0) runs[index] = record; else runs.push(record);
      runs.sort((a, b) => (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0));
      while (runs.length > maxRuns) runs.shift();
      persist();
      return record;
    },
    clearTask(taskId) {
      const id = String(taskId || '').trim();
      if (!id) return 0;
      const before = runs.length;
      runs = runs.filter((run) => run.taskId !== id);
      const removed = before - runs.length;
      if (removed > 0) persist();
      return removed;
    },
    clearAll() {
      const removed = runs.length;
      runs = [];
      if (removed > 0) persist();
      return removed;
    },
  };
}

module.exports = { createRunHistoryStore, sanitizeRun, sanitizeSummary, sanitizeLogLine, sanitizeLogEntry, DEFAULT_MAX_RUNS, DEFAULT_MAX_LOGS };
