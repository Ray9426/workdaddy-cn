'use strict';

// 自动化运行台账：把「每个账号做了什么、结果如何」变成结构化数据，
// 供 daemon 判定 success / partial / failed、持久化运行历史以及面板展示摘要。
// 该模块保持纯函数，方便在 Node 里用假引擎做行为测试。

const ACCOUNT_STATUSES = { SUCCESS: 'success', SKIPPED: 'skipped', FAILED: 'failed' };

function clipText(value, max) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  const limit = Number.isFinite(Number(max)) ? Math.max(8, Number(max)) : 240;
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

function normalizeDurationMs(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.round(ms);
}

function normalizeAccountEntry(account, status, error, durationMs) {
  const uid = String(account && account.uid || '').trim();
  const nickname = clipText(account && (account.nickname || account.name) || '', 80);
  const normalizedStatus = Object.values(ACCOUNT_STATUSES).includes(status) ? status : ACCOUNT_STATUSES.FAILED;
  return {
    uid,
    nickname,
    status: normalizedStatus,
    error: normalizedStatus === ACCOUNT_STATUSES.FAILED ? clipText(error || '未知错误', 240) : null,
    durationMs: normalizeDurationMs(durationMs),
  };
}

function createLoopRecord(index, switched, startedAt) {
  return {
    index: Number.isFinite(Number(index)) ? Number(index) : 0,
    switch: switched === true,
    startedAt: Number.isFinite(Number(startedAt)) ? Number(startedAt) : 0,
    finishedAt: 0,
    accounts: [],
  };
}

function pushLoopAccount(loop, account, status, error, durationMs) {
  if (!loop || !Array.isArray(loop.accounts)) return null;
  const entry = normalizeAccountEntry(account, status, error, durationMs);
  loop.accounts.push(entry);
  return entry;
}

function chooseSummaryLoop(loops) {
  const list = Array.isArray(loops) ? loops.filter((loop) => loop && typeof loop === 'object') : [];
  if (!list.length) return null;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].switch === true && Array.isArray(list[i].accounts) && list[i].accounts.length) return list[i];
  }
  for (let i = list.length - 1; i >= 0; i--) {
    if (Array.isArray(list[i].accounts) && list[i].accounts.length) return list[i];
  }
  return list[list.length - 1];
}

function summarizeAutomationLedger(loops) {
  const loop = chooseSummaryLoop(loops);
  const accounts = loop && Array.isArray(loop.accounts) ? loop.accounts : [];
  const counts = { total: accounts.length, success: 0, skipped: 0, failed: 0 };
  for (const account of accounts) {
    const status = account && account.status;
    if (status === ACCOUNT_STATUSES.SUCCESS) counts.success += 1;
    else if (status === ACCOUNT_STATUSES.SKIPPED) counts.skipped += 1;
    else if (status === ACCOUNT_STATUSES.FAILED) counts.failed += 1;
  }
  const status = counts.total === 0 || counts.failed === 0
    ? 'success'
    : counts.failed === counts.total ? 'failed' : 'partial';
  return {
    ...counts,
    loopIndex: loop ? loop.index : null,
    switched: !!(loop && loop.switch === true),
    status,
    failedAccounts: accounts
      .filter((account) => account && account.status === ACCOUNT_STATUSES.FAILED)
      .slice(0, 8)
      .map((account) => ({ uid: account.uid, nickname: account.nickname || '', error: account.error || '' })),
  };
}

// 运行最终状态：executeTask 抛出异常 => failed；有账号失败但仍有成功/跳过 => partial；
// 台账里全部失败 => failed；没有账号台账的旧任务保持原来的 success。
function evaluateAutomationOutcome(result, error) {
  if (error) return 'failed';
  const summary = result && result.ledger && result.ledger.summary ||
    result && result.result && result.result.ledger && result.result.ledger.summary;
  if (summary && Number(summary.failed) > 0) {
    return Number(summary.failed) >= Number(summary.total) ? 'failed' : 'partial';
  }
  return result && result.ok === false ? 'failed' : 'success';
}

function summarizeRunResult(result) {
  return result && result.ledger && result.ledger.summary || null;
}

function formatSummaryCounts(summary) {
  if (!summary) return '';
  const parts = [];
  if (Number(summary.success) > 0) parts.push('成功 ' + Number(summary.success));
  if (Number(summary.skipped) > 0) parts.push('跳过 ' + Number(summary.skipped));
  if (Number(summary.failed) > 0) parts.push('失败 ' + Number(summary.failed));
  if (!parts.length) parts.push('没有账号');
  return parts.join(' · ');
}

module.exports = {
  ACCOUNT_STATUSES,
  normalizeAccountEntry,
  createLoopRecord,
  pushLoopAccount,
  summarizeAutomationLedger,
  evaluateAutomationOutcome,
  summarizeRunResult,
  formatSummaryCounts,
};
