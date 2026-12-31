'use strict';

const MODEL_ROLE_PREFIX = 'role:';

// 模型角色：任务不写死某个版本的模型 ID，由宿主按当前模型菜单解析。
// preferred 是已知跨版本稳定的 ID 顺序；namePatterns 是显示名回退，用于官方换 ID 后仍能落到同类模型。
const MODEL_ROLES = {
  'daily-flash': {
    label: '日常轻量（Hy flash）',
    preferred: ['hy4.1-flash', 'hy4flash-exp', 'hy4flash-free'],
    namePatterns: ['^Hy4(?:\\.\\d+)?\\s*flash$'],
  },
  'daily-fast': {
    label: '快速',
    preferred: ['fast-model'],
    namePatterns: ['^(?:快速|Fast)$'],
  },
  'balanced': {
    label: '均衡',
    preferred: ['balanced-model'],
    namePatterns: ['^(?:均衡|Balanced)$'],
  },
  'deep': {
    label: '深度思考',
    preferred: ['deep-model'],
    namePatterns: ['^(?:深度思考|深度|Deep(?: Think)?)$'],
  },
};

function parseAutomationModelRole(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith(MODEL_ROLE_PREFIX)) return null;
  const role = trimmed.slice(MODEL_ROLE_PREFIX.length).trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(MODEL_ROLES, role)) {
    throw new Error('未知模型角色：' + role + '；可用角色：' + Object.keys(MODEL_ROLES).join('、'));
  }
  return role;
}

function normalizeAutomationModelId(value) {
  if (typeof value === 'string' && value.trim().startsWith(MODEL_ROLE_PREFIX)) {
    const role = parseAutomationModelRole(value);
    return MODEL_ROLE_PREFIX + role;
  }
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 120 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('model 必须是 1–120 字符的模型 ID 或 role:<角色>');
  }
  return value.trim();
}

// 纯函数：根据模型菜单当前可用项解析角色。不依赖 DOM，便于行为测试。
function resolveAutomationModelRole(roleValue, available) {
  const role = parseAutomationModelRole(String(roleValue || '').trim().startsWith(MODEL_ROLE_PREFIX)
    ? String(roleValue).trim() : MODEL_ROLE_PREFIX + String(roleValue || '').trim().toLowerCase());
  if (!role) throw new Error('模型角色格式无效');
  const def = MODEL_ROLES[role];
  const list = (Array.isArray(available) ? available : [])
    .filter((item) => item && typeof item.id === 'string' && item.id.trim())
    .map((item) => ({ id: item.id.trim(), name: String(item.name == null ? '' : item.name).trim(), disabled: item.disabled === true }));
  const enabled = list.filter((item) => !item.disabled);
  for (const id of def.preferred) {
    const hit = enabled.find((item) => item.id === id);
    if (hit) return { role, model: hit.id, displayName: hit.name, matchedBy: 'preferred' };
  }
  for (const pattern of def.namePatterns) {
    let regex;
    try { regex = new RegExp(pattern, 'i'); } catch (_) { continue; }
    const hit = enabled.find((item) => regex.test(item.name));
    if (hit) return { role, model: hit.id, displayName: hit.name, matchedBy: 'name' };
  }
  const names = list.map((item) => item.id + (item.disabled ? '（不可用）' : '')).slice(0, 20);
  throw new Error('模型角色 ' + MODEL_ROLE_PREFIX + role + ' 当前不可用' +
    (names.length ? '；当前可用：' + names.join('、') : '；模型菜单没有可用项'));
}

function describeModelRoles(available) {
  return Object.keys(MODEL_ROLES).map((role) => {
    try {
      const resolved = resolveAutomationModelRole(MODEL_ROLE_PREFIX + role, available);
      return { role, ok: true, model: resolved.model, displayName: resolved.displayName, matchedBy: resolved.matchedBy, error: null };
    } catch (error) {
      return { role, ok: false, model: null, displayName: '', matchedBy: null, error: String(error && error.message || error) };
    }
  });
}

// Runs in WorkBuddy's renderer through CDP. The option's own onSelect is the
// complete WorkBuddy path; its DOM onClick wrapper and sessionStore setter are not.
async function selectAutomationModel({ model, conversationId, accountUid }) {
  const trigger = Array.from(document.querySelectorAll('button.cr-model-selector__trigger'))
    .find((element) => { const rect = element.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; });
  if (!trigger) throw new Error('当前输入框没有模型选择器');

  let controller = null;
  let storageKey = null;
  let previousRaw = null;
  if (conversationId) {
    const documentRoot = document.querySelector('.cr-document[data-root-id]');
    if (!documentRoot || documentRoot.getAttribute('data-root-id') !== conversationId) throw new Error('目标会话已变化');
    controller = (window.__wbsWorkBuddyCompat?.findConversationControllers?.(document) || [])
      .find((item) => String(item.conversationId) === conversationId);
    if (!controller || controller.sessionStore.getState().isBusy) throw new Error('目标会话未挂载或正在运行');
  } else {
    const tab = document.querySelector('button.conversation-list-tab-button.active');
    if (!tab || !/^(新建任务|New Task)$/i.test((tab.getAttribute('aria-label') || tab.textContent || '').trim())) {
      throw new Error('新建任务页面已变化');
    }
    storageKey = 'cb-newtask:model:' + accountUid;
    previousRaw = window.localStorage.getItem(storageKey);
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // 让出一个宏任务但不经 setTimeout：窗口最小化/隐藏时 Chromium 会把页面定时器节流到
  // ~1s/次（隐藏更久还会更慢），循环 await sleep 能把整个 evaluate 拖过 CDP 15s 超时
  // （报「CDP 请求超时: Runtime.evaluate」）。MessageChannel 的任务不受定时器节流影响。
  const yieldTask = () => new Promise((resolve) => {
    try {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { try { channel.port1.close(); } catch (_) {} resolve(); };
      channel.port2.postMessage(0);
    } catch (_) { setTimeout(resolve, 0); }
  });
  const openMenu = async () => {
    if (!document.querySelector('.cr-model-selector__popover')) trigger.click();
    for (let attempt = 0; attempt < 40; attempt++) {
      if (document.querySelectorAll('.cr-model-selector__item').length) return;
      await sleep(50);
    }
    throw new Error('模型菜单未能打开');
  };
  const options = () => Array.from(document.querySelectorAll('.cr-model-selector__item')).map((element) => {
    const fiberKey = Object.keys(element).find((key) => key.startsWith('__reactFiber$'));
    let fiber = fiberKey && element[fiberKey];
    for (let depth = 0; fiber && depth < 10; depth++, fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (props?.option?.id && typeof props.onSelect === 'function') return { option: props.option, props };
    }
    return null;
  }).filter(Boolean);
  const selectedModel = () => {
    if (controller) {
      return controller.sessionStore.getState().model === model &&
        controller.config?.getConversation?.()?.configManager?.model === model;
    }
    try { return JSON.parse(window.localStorage.getItem(storageKey) || '{}').id === model; }
    catch (_) { return false; }
  };
  let previousModel = null;
  let changed = false;
  try {
    await openMenu();
    const available = options();
    previousModel = available.find((item) => item.props.isSelected)?.option.id || null;
    // Prefer the exact ID: official and custom models may share a name. Older
    // callers may omit the custom-local prefix; resolve that only as a fallback.
    const target = available.find((item) => item.option.id === model) ||
      (!model.startsWith('custom-local:') && available.find((item) => item.option.id === 'custom-local:' + model));
    if (!target) {
      const names = available.map((item) => item.option.id).filter(Boolean);
      throw new Error('未知模型 ID：' + model + (names.length ? '；当前可用：' + names.slice(0, 40).join('、') : '；请从 WorkBuddy 模型列表选择有效 ID'));
    }
    if (target.option.disabled) throw new Error('指定模型当前不可用');
    if (!previousModel) throw new Error('无法确认当前模型');
    model = target.option.id;
    changed = previousModel !== model;
    let storedModel = null;
    if (storageKey) {
      try { storedModel = JSON.parse(previousRaw || '{}').id || null; } catch (_) {}
    }
    // WorkBuddy 5.14.2：若 localStorage 里存的是已失效的旧模型 ID，新建任务页会回退
    // 显示默认模型，导致 previousModel 已是目标模型但 localStorage 仍是旧 ID。此时
    // 必须再调用一次 onSelect，让页面把目标模型写回偏好，否则下面永远等不到目标 ID。
    const needsStorageRepair = !!storageKey && storedModel !== model;
    if (changed || needsStorageRepair) target.props.onSelect();
    const targetDisplayName = target.option.name || '';
    const renderedMatches = () => !targetDisplayName || (trigger.innerText || trigger.textContent || '').includes(targetDisplayName);
    for (let attempt = 0; attempt < 50; attempt++) {
      // 以渲染后的真实选中状态为准：新建任务页显示的目标模型是主判据，localStorage
      // 只在没有显示名可校验时兜底；会话页仍以 controller 的 store/config 为准。
      const uiConfirmed = controller ? selectedModel() && renderedMatches() : (targetDisplayName ? renderedMatches() : selectedModel());
      if (uiConfirmed) {
        return { model, displayName: targetDisplayName, previousModel, changed, storageKey, previousRaw,
          selectedRaw: storageKey ? window.localStorage.getItem(storageKey) : null };
      }
      await sleep(80);
    }
    throw new Error('模型切换未确认');
  } catch (error) {
    if (changed && previousModel) {
      try {
        await openMenu();
        const original = options().find((item) => item.option.id === previousModel);
        if (!original) throw new Error('原模型选项已消失');
        original.props.onSelect();
        if (storageKey) {
          if (previousRaw === null) window.localStorage.removeItem(storageKey);
          else window.localStorage.setItem(storageKey, previousRaw);
        }
      } catch (restoreError) {
        throw new Error(error.message + '；恢复原模型失败：' + restoreError.message);
      }
    }
    throw error;
  } finally {
    // onSelect() 之后 React 还需要一次提交才会卸载 popover。若在提交前就点 trigger，
    // 会把已关闭的菜单重新打开并停在输入框上方（弹层会吞掉后续发送点击）。
    // 这里的等待必须用 yieldTask（MessageChannel）而不是 sleep：窗口最小化/隐藏时
    // setTimeout 被节流到 ~1s/次，12 次 40ms 循环会变成十几秒，直接把 CDP evaluate 拖超时。
    for (let attempt = 0; attempt < 8 && document.querySelector('.cr-model-selector__popover'); attempt++) await yieldTask();
    if (document.querySelector('.cr-model-selector__popover')) {
      trigger.click();
      for (let attempt = 0; attempt < 8 && document.querySelector('.cr-model-selector__popover'); attempt++) await yieldTask();
      if (document.querySelector('.cr-model-selector__popover')) {
        try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true })); } catch (_) {}
      }
    }
  }
}

function verifyAutomationModel({ model, conversationId, accountUid, displayName }) {
  const trigger = Array.from(document.querySelectorAll('button.cr-model-selector__trigger'))
    .find((element) => element.getBoundingClientRect().width > 0);
  if (!trigger) return false;
  const renderedName = trigger.innerText || trigger.textContent || '';
  if (conversationId) {
    if (displayName && !renderedName.includes(displayName)) return false;
    const root = document.querySelector('.cr-document[data-root-id]');
    if (!root || root.getAttribute('data-root-id') !== conversationId) return false;
    const controller = (window.__wbsWorkBuddyCompat?.findConversationControllers?.(document) || [])
      .find((item) => String(item.conversationId) === conversationId);
    return !!controller && controller.sessionStore.getState().model === model &&
      controller.config?.getConversation?.()?.configManager?.model === model;
  }
  if (displayName) return renderedName.includes(displayName);
  const tab = document.querySelector('button.conversation-list-tab-button.active');
  if (!tab || !/^(新建任务|New Task)$/i.test((tab.getAttribute('aria-label') || tab.textContent || '').trim())) return false;
  try { return JSON.parse(window.localStorage.getItem('cb-newtask:model:' + accountUid) || '{}').id === model; }
  catch (_) { return false; }
}

function restoreNewTaskModelPreference(selection) {
  try {
    const current = window.localStorage.getItem(selection.storageKey);
    let currentId = '';
    try { currentId = JSON.parse(current || '{}').id || ''; } catch (_) {}
    if (currentId !== selection.model && currentId !== selection.previousModel) return { restored: false, changed: true };
    if (selection.previousRaw === null) window.localStorage.removeItem(selection.storageKey);
    else window.localStorage.setItem(selection.storageKey, selection.previousRaw);
    return { restored: window.localStorage.getItem(selection.storageKey) === selection.previousRaw };
  } catch (_) { return { restored: false }; }
}

async function listAutomationModelsInPage() {
  const trigger = Array.from(document.querySelectorAll('button.cr-model-selector__trigger'))
    .find((element) => { const rect = element.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; });
  if (!trigger) throw new Error('当前输入框没有模型选择器');
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const yieldTask = () => new Promise((resolve) => {
    try {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { try { channel.port1.close(); } catch (_) {} resolve(); };
      channel.port2.postMessage(0);
    } catch (_) { setTimeout(resolve, 0); }
  });
  const readOptions = () => Array.from(document.querySelectorAll('.cr-model-selector__item')).map((element) => {
    const fiberKey = Object.keys(element).find((key) => key.startsWith('__reactFiber$'));
    let fiber = fiberKey && element[fiberKey];
    for (let depth = 0; fiber && depth < 10; depth++, fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (props?.option?.id && typeof props.onSelect === 'function') {
        return { id: String(props.option.id), name: String(props.option.name || ''), disabled: props.option.disabled === true, isSelected: props.isSelected === true };
      }
    }
    return null;
  }).filter(Boolean);
  const wasOpen = !!document.querySelector('.cr-model-selector__popover');
  try {
    if (!wasOpen) trigger.click();
    for (let attempt = 0; attempt < 40; attempt++) {
      if (readOptions().length) break;
      await sleep(50);
    }
    return readOptions();
  } finally {
    for (let attempt = 0; attempt < 8 && document.querySelector('.cr-model-selector__popover'); attempt++) await yieldTask();
    if (document.querySelector('.cr-model-selector__popover')) {
      try { trigger.click(); } catch (_) {}
      for (let attempt = 0; attempt < 8 && document.querySelector('.cr-model-selector__popover'); attempt++) await yieldTask();
      if (document.querySelector('.cr-model-selector__popover')) {
        try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true })); } catch (_) {}
      }
    }
  }
}

module.exports = {
  MODEL_ROLE_PREFIX,
  MODEL_ROLES,
  parseAutomationModelRole,
  normalizeAutomationModelId,
  resolveAutomationModelRole,
  describeModelRoles,
  listAutomationModelsInPage,
  selectAutomationModel,
  verifyAutomationModel,
  restoreNewTaskModelPreference,
};
