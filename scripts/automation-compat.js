'use strict';

const { MODEL_ROLE_PREFIX, describeModelRoles } = require('./automation-model.js');

// WorkBuddy 兼容性自检：把 CDP、注入组件、模型目录/角色、账号备份等运行前提汇总成
// 一份可展示的报告。模块不直接访问系统，便于用假环境做行为测试。

function check(id, label, ok, level, detail) {
  return { id, label, ok: !!ok, level: level || (ok ? 'ok' : 'warn'), detail: String(detail == null ? '' : detail) };
}

function buildCompatReport(input = {}) {
  const checkedAt = Number.isFinite(Number(input.checkedAt)) ? Number(input.checkedAt) : Date.now();
  const checks = [];

  const cdpConnected = input.cdpConnected === true;
  checks.push(check('cdp', 'CDP 调试连接', cdpConnected, cdpConnected ? 'ok' : 'fail',
    cdpConnected ? '已连接 WorkBuddy 渲染进程' : '未连接到 WorkBuddy，自动化无法操作页面'));

  const widgetPresent = !!(input.widget && input.widget.present);
  checks.push(check('widget', '注入组件挂载', widgetPresent, widgetPresent ? 'ok' : (cdpConnected ? 'fail' : 'warn'),
    widgetPresent ? '面板与自动化控件已挂载' : (input.widget && input.widget.error ? String(input.widget.error) : '当前页面未检测到 WorkDaddy 注入组件')));

  const modelOptions = Array.isArray(input.models && input.models.options) ? input.models.options : null;
  const roles = input.models && Array.isArray(input.models.roles)
    ? input.models.roles
    : modelOptions ? describeModelRoles(modelOptions) : [];
  const modelError = input.models && input.models.error ? String(input.models.error) : '';
  const modelReady = !!modelOptions && modelOptions.length > 0;
  const dailyFlash = roles.find((item) => item.role === 'daily-flash') || null;
  checks.push(check('models', '模型目录与角色', modelReady, modelReady ? (dailyFlash && dailyFlash.ok ? 'ok' : 'warn') : (cdpConnected ? 'fail' : 'warn'),
    modelReady
      ? (dailyFlash && dailyFlash.ok
        ? 'daily-flash → ' + dailyFlash.model + (dailyFlash.displayName ? '（' + dailyFlash.displayName + '）' : '')
        : '模型目录可读取，但 daily-flash 当前不可用' + (dailyFlash && dailyFlash.error ? '：' + dailyFlash.error : ''))
      : (modelError || '尚未读取到 WorkBuddy 模型菜单')));

  const accounts = input.accounts && typeof input.accounts === 'object' ? input.accounts : {};
  const total = Math.max(0, Number(accounts.total) || 0);
  const invalid = Math.max(0, Number(accounts.invalid) || 0);
  const valid = Math.max(0, total - invalid);
  checks.push(check('accounts', '账号凭据', total > 0 && valid > 0, total > 0 && valid > 0 ? (invalid > 0 ? 'warn' : 'ok') : 'warn',
    total > 0 ? '共 ' + total + ' 个账号，' + valid + ' 个凭据有效' + (invalid > 0 ? '，' + invalid + ' 个需要重新登录' : '') : '尚未备份任何账号'));

  const inject = input.inject && typeof input.inject === 'object' ? input.inject : {};
  const injectBytes = Math.max(0, Number(inject.bytes) || 0);
  const injectFiles = Math.max(0, Number(inject.files) || 0);
  checks.push(check('inject', '注入脚本', injectBytes > 0, injectBytes > 0 && injectBytes <= 2.5 * 1024 * 1024 ? 'ok' : 'warn',
    injectBytes > 0 ? '约 ' + Math.round(injectBytes / 1024) + ' KiB' + (injectFiles ? '（' + injectFiles + ' 个源文件）' : '') : '尚未构建注入脚本'));

  const failed = checks.filter((item) => item.level === 'fail');
  const warned = checks.filter((item) => item.level === 'warn');
  const level = failed.length ? 'fail' : warned.length ? 'warn' : 'ok';
  return {
    ok: level !== 'fail',
    level,
    checkedAt,
    version: String(input.version || ''),
    checks,
    roles,
    taskModelRoles: Array.isArray(input.taskModelRoles) ? input.taskModelRoles.slice(0, 50) : [],
  };
}

function summarizeCompatReport(report) {
  if (!report) return '尚未检查';
  const checks = Array.isArray(report.checks) ? report.checks : [];
  if (report.level === 'ok') return '兼容性正常';
  const bad = checks.filter((item) => item.level !== 'ok').map((item) => item.label + '：' + item.detail);
  return (report.level === 'fail' ? '兼容性异常' : '兼容性提醒') + (bad.length ? ' · ' + bad.join('；') : '');
}

function collectTaskModelRoles(tasks) {
  const roles = new Set();
  const visit = (steps, depth) => {
    if (!Array.isArray(steps) || depth > 12) return;
    for (const step of steps) {
      if (!step || typeof step !== 'object') continue;
      if (typeof step.model === 'string' && step.model.startsWith(MODEL_ROLE_PREFIX)) {
        try { roles.add(step.model.trim().toLowerCase()); } catch (_) {}
      }
      for (const key of ['steps', 'prepare', 'onError', 'then', 'else']) visit(step[key], depth + 1);
      if (step.cases && typeof step.cases === 'object') Object.values(step.cases).forEach((value) => visit(value, depth + 1));
      if (step.default) visit(step.default, depth + 1);
    }
  };
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task) continue;
    visit(task.steps, 0);
    visit(task.onSuccess, 0);
    visit(task.onFailure, 0);
  }
  return Array.from(roles);
}

module.exports = { buildCompatReport, summarizeCompatReport, collectTaskModelRoles };
