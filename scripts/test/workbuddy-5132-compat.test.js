'use strict';

// WorkBuddy 5.13.2 兼容回归：
//  - 侧栏卡片改为 .cb-agent-card[data-conversation-id][data-selected="true"]
//  - 会话点击 handler 去掉了 loadSession / preserveListView 标记
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const compat = require('../workbuddy-compat.js');

function fakeNode(attrs) {
  return {
    className: attrs.class || '',
    firstElementChild: null,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
  };
}

function fakeDoc(cards) {
  return {
    querySelectorAll(selector) {
      return selector === '[data-conversation-id]' ? cards : [];
    },
    querySelector() {
      return null;
    },
  };
}

test('5.13.2 侧栏选中会话：读取 data-selected="true"，不依赖 .conversation-item / aria-selected', () => {
  const cards = [
    fakeNode({ 'data-conversation-id': 'conv-old', 'data-selected': 'false', class: 'conversation-item cb-agent-card' }),
    fakeNode({ 'data-conversation-id': 'conv-new', 'data-selected': 'true', class: 'conversation-item cb-agent-card' }),
  ];
  assert.equal(compat.getSelectedConversationId(fakeDoc(cards)), 'conv-new');
  // 旧版 aria-selected 仍兼容
  const legacy = [
    fakeNode({ 'data-conversation-id': 'conv-legacy', 'aria-selected': 'true', class: 'conversation-item' }),
  ];
  assert.equal(compat.getSelectedConversationId(fakeDoc(legacy)), 'conv-legacy');
});

test('5.13.2 导航 handler 标记组：无 loadSession 的 handleConversationClick 也能命中', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'workbuddy-compat.js'), 'utf8').replace(/\r\n/g, '\n');
  const groupsBlock = source.slice(
    source.indexOf('var CONVERSATION_NAVIGATION_MARKER_GROUPS = ['),
    source.indexOf('function functionLooksLikeConversationNavigation')
  );
  const firstGroup = groupsBlock.match(/\[\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*'([^']+)'\s*\]/);
  assert.ok(firstGroup, '必须存在首个三标记组');
  assert.deepEqual(firstGroup.slice(1), [
    'conversationEngineRouteTarget',
    'resolveClawAssistantRouteTarget',
    'leaveInFlightDesktopCloudTaskSessions',
  ]);
  // 5.13.2 的 handleConversationClick 源码不再含 loadSession / preserveListView
  assert.doesNotMatch(firstGroup[0], /loadSession|preserveListView/);
});

test('切号后立即失效 currentAccount 缓存，避免自动化读到上一账号', () => {
  const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = daemonSource.indexOf('async function switchAccountForProfile(uid) {');
  assert.ok(start >= 0, '缺少 switchAccountForProfile');
  const end = daemonSource.indexOf('\nfunction scheduleBackup(', start);
  assert.ok(end > start, '未找到 switchAccountForProfile 边界');
  const block = daemonSource.slice(start, end);
  const coldSwitchAt = block.indexOf('await switchTo(DATA_DIR, uid, log)');
  assert.ok(coldSwitchAt > 0, '缺少冷切换调用');
  const afterColdSwitch = block.slice(coldSwitchAt);
  assert.match(afterColdSwitch, /invalidateCurrentAccountCache\(\)/, '冷切换写登录位后必须立即失效账号缓存');
  const nativeAt = block.indexOf('codeBuddyNative.replace(session)');
  assert.ok(nativeAt > 0, '缺少原生切换调用');
  assert.match(block.slice(nativeAt), /invalidateCurrentAccountCache\(\)/, '原生切换后必须立即失效账号缓存');
});