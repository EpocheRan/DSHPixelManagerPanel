import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPmWorkbench } from '../dist/client/components/PmWorkbench.js';
import { STUDIO_CSS } from '../dist/client/styles.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME_CANDIDATES = [
  path.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
];

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function findBrowser() {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// --- Part 1: Deterministic Virtual-DOM Structure, Order & Interaction Regression ---

const FRAGMENT = Symbol.for('test.fragment');

function createMockReact() {
  return {
    Fragment: FRAGMENT,
    createElement(type, props, ...children) {
      const flat = [];
      const push = (item) => {
        if (item === null || item === undefined || item === false || item === true) return;
        if (Array.isArray(item)) {
          for (const sub of item) push(sub);
        } else {
          flat.push(item);
        }
      };
      push(children);
      return { type, props: props ?? {}, children: flat };
    },
    useState(init) {
      const value = typeof init === 'function' ? init() : init;
      return [value, () => {}];
    },
    useEffect() {},
    useRef(init) {
      return { current: init };
    },
    useMemo(factory) {
      return factory();
    },
    useCallback(fn) {
      return fn;
    }
  };
}

function collectText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (typeof node === 'object' && Array.isArray(node.children)) {
    return node.children.map(collectText).join('');
  }
  return '';
}

function findFirst(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (predicate(node)) return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const hit = findFirst(child, predicate);
      if (hit) return hit;
    }
  }
  return null;
}

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) findAll(child, predicate, out);
  }
  return out;
}

function makeBaseProps(overrides = {}) {
  const calls = {
    selectTarget: [],
    openNativeSession: [],
    retryTask: [],
    markTaskRead: []
  };
  const leader = {
    id: 'pm-dsh',
    workspaceId: 'ws-dsh',
    name: 'DSHPixelManagerPanel',
    short: 'DSHPixel',
    accent: '#4e8ef7',
    pmSessionId: 'sess-pm-1',
    pmModelLabel: 'claude-sonnet',
    quickQa: {
      id: 'qa-1',
      pmId: 'pm-dsh',
      sessionId: 'sess-qa-1',
      title: '调研 NativeConversationHost 渲染链路与顶部标题栏结构',
      status: 'running',
      updatedAt: '2026-12-29T12:00:00.000Z'
    },
    quickQaSessionId: 'sess-qa-1',
    readyWorktrees: [],
    pendingNotes: [],
    repoSources: [],
    prefOverrides: {}
  };
  const taskRunning = {
    id: 'task-1',
    pmId: 'pm-dsh',
    sessionId: 'sess-task-1',
    title: '修复验收登记缺失并登记 pm/task-2b0li9-2h2npl 验收卡片状态同步回归',
    status: 'running',
    updatedAt: '2026-12-29T12:00:00.000Z'
  };
  const taskDone = {
    ...taskRunning,
    id: 'task-2',
    sessionId: 'sess-task-2',
    status: 'done'
  };
  const taskError = {
    ...taskRunning,
    id: 'task-3',
    sessionId: 'sess-task-3',
    status: 'error'
  };

  const props = {
    leader,
    tasks: [taskRunning, taskDone, taskError],
    activeTarget: { type: 'task', pmId: leader.id, taskId: taskRunning.id },
    globalPreferences: {
      isolation: 'worktree',
      mergePolicy: 'confirm',
      contextPolicy: 'auto',
      archivePolicy: 'on_read',
      reportStyle: 'urgent',
      pmRollover: 'day_and_ctx',
      pmToolPolicy: 'full_access',
      taskModel: { mode: 'follow_pm' }
    },
    availableModels: [],
    unboundArchives: [],
    busy: false,
    statusMessage: null,
    onSelectTarget: (target) => calls.selectTarget.push(target),
    onOpenNativeSession: (sid) => calls.openNativeSession.push(sid),
    onRecoverPmSession: () => {},
    onRecoverQaSession: () => {},
    onCloseQuickQa: () => {},
    onPromoteQuickQa: () => {},
    onSaveManagedFile: () => {},
    onClearMemory: () => {},
    onAddPendingNote: () => {},
    onChangePendingTarget: () => {},
    onCommitPendingNote: () => {},
    onDismissPendingNote: () => {},
    onAddRepoSource: () => {},
    onRemoveRepoSource: () => {},
    onSetPref: () => {},
    onResetPrefs: () => {},
    onRebindArchive: () => {},
    onMergeBranch: () => {},
    onKeepBranch: () => {},
    onMarkTaskRead: (pmId, taskId) => calls.markTaskRead.push({ pmId, taskId }),
    onRetryTask: (taskId) => calls.retryTask.push(taskId),
    ...overrides
  };
  return { props, calls, leader, taskRunning, taskDone, taskError };
}

function runVirtualDomTests() {
  const React = createMockReact();
  const PmWorkbench = createPmWorkbench(React, {});

  // 1. Running desk task: < 返回 | 标题 | 跳转至会话
  {
    const { props, calls, leader, taskRunning } = makeBaseProps();
    const tree = PmWorkbench(props);
    const wbTop = findFirst(tree, (n) => n.props?.className === 'pm-studio-wb-top');
    assert(wbTop, 'Task view must render .pm-studio-wb-top');
    assert(wbTop.children.length === 3, `Expected 3 children in task .pm-studio-wb-top, got ${wbTop.children.length}`);

    const [backBtn, titleDiv, rightGroup] = wbTop.children;
    assert(backBtn.type === 'button', 'First child must be the back button');
    assert(collectText(backBtn) === '返回', `First child text must be "返回", got "${collectText(backBtn)}"`);
    assert(backBtn.props.type === 'button', 'Back button must have type="button"');
    assert(backBtn.props.className === 'pm-studio-btn sm', `Unexpected back button className: ${backBtn.props.className}`);
    assert(backBtn.props.title === '返回 PM', `Back button title must stay "返回 PM", got "${backBtn.props.title}"`);
    assert(backBtn.props['aria-label'] === '返回 PM', `Back button aria-label must be "返回 PM", got "${backBtn.props['aria-label']}"`);
    assert(backBtn.props.style?.flexShrink === 0, 'Back button must set flexShrink: 0');
    const backSvg = findFirst(backBtn, (n) => n.type === 'svg');
    assert(backSvg, 'Back button must render a crisp chevLeft SVG icon');
    const backPolyline = findFirst(backSvg, (n) => n.type === 'polyline');
    assert(backPolyline?.props?.points === '15 18 9 12 15 6', `Back icon must be chevLeft, got ${JSON.stringify(backPolyline?.props)}`);

    assert(titleDiv.type === 'div', 'Second child must be the title container');
    assert(collectText(titleDiv) === taskRunning.title, 'Middle container must render task.title');
    assert(titleDiv.props.title === taskRunning.title, 'Middle container must expose full title attribute');
    assert(
      titleDiv.props.style?.flex === 1 &&
        titleDiv.props.style?.minWidth === 0 &&
        titleDiv.props.style?.overflow === 'hidden' &&
        titleDiv.props.style?.textOverflow === 'ellipsis' &&
        titleDiv.props.style?.whiteSpace === 'nowrap',
      `Title style must flex:1 + single-line ellipsis, got ${JSON.stringify(titleDiv.props.style)}`
    );

    const rightButtons = findAll(rightGroup, (n) => n.type === 'button');
    assert(rightButtons.length === 1, `Running task right group should have 1 button, got ${rightButtons.length}`);
    assert(collectText(rightButtons[0]) === '跳转至会话', `Right button must be "跳转至会话", got "${collectText(rightButtons[0])}"`);
    assert(rightButtons[0].props.className === 'pm-studio-btn sm primary', '跳转至会话 className must stay unchanged');
    assert(findFirst(rightButtons[0], (n) => n.type === 'svg'), '跳转至会话 must keep its SVG icon');

    const allButtonsInDomOrder = findAll(wbTop, (n) => n.type === 'button').map((b) => collectText(b));
    assert(
      JSON.stringify(allButtonsInDomOrder) === JSON.stringify(['返回', '跳转至会话']),
      `DOM button focus order must be ["返回", "跳转至会话"], got ${JSON.stringify(allButtonsInDomOrder)}`
    );

    // Click callbacks preserved
    backBtn.props.onClick();
    rightButtons[0].props.onClick();
    assert(
      calls.selectTarget.length === 1 &&
        calls.selectTarget[0].type === 'leader' &&
        calls.selectTarget[0].pmId === leader.id,
      'Clicking 返回 must select leader target'
    );
    assert(
      calls.openNativeSession.length === 1 && calls.openNativeSession[0] === taskRunning.sessionId,
      'Clicking 跳转至会话 must call onOpenNativeSession with taskSessionId'
    );
  }

  // 2. Done & Error desk tasks preserve 已读 / 重试 on the right while keeping < 返回 on the left
  {
    const { props, taskDone } = makeBaseProps({
      activeTarget: { type: 'task', pmId: 'pm-dsh', taskId: 'task-2' }
    });
    const wbTop = findFirst(PmWorkbench(props), (n) => n.props?.className === 'pm-studio-wb-top');
    const order = findAll(wbTop, (n) => n.type === 'button').map((b) => collectText(b));
    assert(
      JSON.stringify(order) === JSON.stringify(['返回', '已读', '跳转至会话']),
      `Done task button order must be ["返回", "已读", "跳转至会话"], got ${JSON.stringify(order)}`
    );
    assert(collectText(wbTop.children[1]) === taskDone.title, 'Done task title must remain in middle slot');
  }
  {
    const { props } = makeBaseProps({
      activeTarget: { type: 'task', pmId: 'pm-dsh', taskId: 'task-3' }
    });
    const wbTop = findFirst(PmWorkbench(props), (n) => n.props?.className === 'pm-studio-wb-top');
    const order = findAll(wbTop, (n) => n.type === 'button').map((b) => collectText(b));
    assert(
      JSON.stringify(order) === JSON.stringify(['返回', '重试', '跳转至会话']),
      `Error task button order must be ["返回", "重试", "跳转至会话"], got ${JSON.stringify(order)}`
    );
  }

  // 3. Quick Q&A view: < 返回 | [icon] 标题 | 转入工位 结束问答
  {
    const { props, calls, leader } = makeBaseProps({
      activeTarget: { type: 'qa', pmId: 'pm-dsh' }
    });
    const wbTop = findFirst(PmWorkbench(props), (n) => n.props?.className === 'pm-studio-wb-top');
    assert(wbTop && wbTop.children.length === 3, 'QA header must have 3 flex slots when active session exists');
    const [backBtn, titleDiv, rightGroup] = wbTop.children;
    assert(backBtn.type === 'button' && collectText(backBtn) === '返回', 'QA first slot must be 返回');
    assert(backBtn.props.title === '返回 PM' && backBtn.props['aria-label'] === '返回 PM', 'QA back button must keep 返回 PM tooltip & aria-label');
    assert(findFirst(backBtn, (n) => n.type === 'svg'), 'QA back button must render chevLeft SVG icon');
    assert(titleDiv.props.style?.flex === 1 && titleDiv.props.style?.minWidth === 0, 'QA title slot must be flex:1 minWidth:0');
    assert(findFirst(titleDiv, (n) => n.type === 'svg'), 'QA title must preserve its message SVG icon');
    const rightBtns = findAll(rightGroup, (n) => n.type === 'button').map((b) => collectText(b));
    assert(
      JSON.stringify(rightBtns) === JSON.stringify(['转入工位', '结束问答']),
      `QA right buttons must stay ["转入工位", "结束问答"], got ${JSON.stringify(rightBtns)}`
    );
    backBtn.props.onClick();
    assert(
      calls.selectTarget.length === 1 && calls.selectTarget[0].type === 'leader' && calls.selectTarget[0].pmId === leader.id,
      'Clicking QA 返回 must return to PM leader'
    );
  }

  // 4. PM Leader header: compact single-row, tabs immediately right of title, no stale model pill
  {
    const { props, leader } = makeBaseProps({
      activeTarget: { type: 'leader', pmId: 'pm-dsh' }
    });
    const tree = PmWorkbench(props);
    const wbHead = findFirst(tree, (n) => n.props?.className === 'pm-studio-wb-head');
    assert(wbHead?.props?.['data-pm-wb-head-compact'] === 'true', 'PM leader header must set data-pm-wb-head-compact="true"');
    assert(wbHead.children.length === 2, `Expected 2 children in PM leader .pm-studio-wb-head, got ${wbHead.children.length}`);
    assert(wbHead.children[0]?.props?.className === 'pm-studio-wb-top', 'PM leader .pm-studio-wb-top must be first child');
    assert(wbHead.children[1]?.props?.className === 'pm-studio-wb-tabs', 'PM leader .pm-studio-wb-tabs must immediately follow .pm-studio-wb-top');
    const wbTop = wbHead.children[0];
    const wbTabs = wbHead.children[1];
    const topBtns = findAll(wbTop, (n) => n.type === 'button').map((b) => collectText(b));
    assert(topBtns.length === 0, `PM leader .pm-studio-wb-top must not contain buttons, got ${JSON.stringify(topBtns)}`);
    assert(collectText(wbTop).includes(leader.name), 'PM leader header must still show leader.name');
    const titleWrap = findFirst(wbTop, (n) => n.props?.title === leader.name);
    assert(Boolean(titleWrap), 'PM leader title wrapper must expose full name via title tooltip for truncation');
    const modelPill = findFirst(wbTop, (n) => String(n.props?.className ?? '').includes('pm-studio-wb-model-pill'));
    assert(!modelPill, 'PM leader header must NOT render .pm-studio-wb-model-pill');
    assert(!collectText(wbTop).includes(leader.pmModelLabel), 'PM leader header must NOT render stale pmModelLabel');
    const tabLabels = findAll(wbTabs, (n) => n.type === 'button').map((b) => collectText(b));
    assert(JSON.stringify(tabLabels) === JSON.stringify(['对话', '项目状态']), `PM leader tabs corrupted: ${JSON.stringify(tabLabels)}`);
  }

  console.log('[PASS] Part 1: Virtual-DOM structure, button order, focus order & click callbacks verified.');
}

// --- Part 2: Real Browser Layout, Geometry, Truncation, Theme & Screenshot Verification ---

function renderVdomToHtml(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  if (Array.isArray(node)) return node.map(renderVdomToHtml).join('');
  if (node.type === FRAGMENT) return node.children.map(renderVdomToHtml).join('');
  if (typeof node.type === 'function') return renderVdomToHtml(node.type(node.props));

  const tag = String(node.type);
  const attrs = [];
  for (const [key, val] of Object.entries(node.props ?? {})) {
    if (val === null || val === undefined || val === false || key === 'children' || key === 'key' || key.startsWith('on')) continue;
    if (key === 'className') {
      attrs.push(`class="${String(val).replace(/"/g, '&quot;')}"`);
    } else if (key === 'style' && typeof val === 'object') {
      const css = Object.entries(val)
        .filter(([, v]) => v !== null && v !== undefined)
        .map(([k, v]) => {
          const prop = k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
          const unitVal = typeof v === 'number' && !['flex', 'fontWeight', 'opacity', 'zIndex', 'lineHeight', 'flexShrink', 'flexGrow'].includes(k)
            ? `${v}px`
            : String(v);
          return `${prop}:${unitVal}`;
        })
        .join(';');
      if (css) attrs.push(`style="${css.replace(/"/g, '&quot;')}"`);
    } else if (key === 'viewBox' || key === 'strokeWidth' || key === 'strokeLinecap' || key === 'strokeLinejoin' || key === 'fill' || key === 'stroke' || key === 'width' || key === 'height' || key === 'd' || key === 'x' || key === 'y' || key === 'rx' || key === 'ry' || key === 'cx' || key === 'cy' || key === 'r' || key === 'x1' || key === 'y1' || key === 'x2' || key === 'y2' || key === 'points' || key === 'polyline') {
      const attrName = key === 'strokeWidth' ? 'stroke-width' : key === 'strokeLinecap' ? 'stroke-linecap' : key === 'strokeLinejoin' ? 'stroke-linejoin' : key;
      attrs.push(`${attrName}="${String(val).replace(/"/g, '&quot;')}"`);
    } else if (val === true) {
      attrs.push(key);
    } else {
      attrs.push(`${key}="${String(val).replace(/"/g, '&quot;')}"`);
    }
  }
  const inner = (node.children ?? []).map(renderVdomToHtml).join('');
  return `<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}>${inner}</${tag}>`;
}

async function runBrowserLayoutTests(screenshotDir) {
  const browserBin = findBrowser();
  if (!browserBin) {
    console.log('[SKIP] Part 2: No Chrome/Edge executable found; skipping headless browser geometry test.');
    return;
  }

  const React = createMockReact();
  const PmWorkbench = createPmWorkbench(React, {});

  const taskRunningHeadHtml = renderVdomToHtml(
    findFirst(PmWorkbench(makeBaseProps().props), (n) => n.props?.className === 'pm-studio-wb-head')
  );
  const taskDoneHeadHtml = renderVdomToHtml(
    findFirst(
      PmWorkbench(makeBaseProps({ activeTarget: { type: 'task', pmId: 'pm-dsh', taskId: 'task-2' } }).props),
      (n) => n.props?.className === 'pm-studio-wb-head'
    )
  );
  const qaHeadHtml = renderVdomToHtml(
    findFirst(
      PmWorkbench(makeBaseProps({ activeTarget: { type: 'qa', pmId: 'pm-dsh' } }).props),
      (n) => n.props?.className === 'pm-studio-wb-head'
    )
  );
  const leaderHeadHtml = renderVdomToHtml(
    findFirst(
      PmWorkbench(makeBaseProps({ activeTarget: { type: 'leader', pmId: 'pm-dsh' } }).props),
      (n) => n.props?.className === 'pm-studio-wb-head'
    )
  );
  const longLeaderBase = makeBaseProps({ activeTarget: { type: 'leader', pmId: 'pm-dsh' } });
  longLeaderBase.props.leader = {
    ...longLeaderBase.leader,
    name: '超长工作区项目标题验证-DSHPixelManagerPanel-Long-Project-Header-Name'
  };
  const leaderLongHeadHtml = renderVdomToHtml(
    findFirst(PmWorkbench(longLeaderBase.props), (n) => n.props?.className === 'pm-studio-wb-head')
  );

  const pageHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>PmWorkbench Header Layout Regression</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 20px;
    background: #0d0f13;
    color: #ececec;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .case-label {
    font-size: 12px;
    color: #9ca3af;
    margin-bottom: 6px;
  }
  .theme-dark {
    --dsw-alias-bg-layer-0: #14161b;
    --dsw-alias-bg-layer-1: #24242a;
    --dsw-alias-bg-layer-2: #2e2e36;
    --dsw-alias-border-l1: rgba(255, 255, 255, 0.08);
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.14);
    --dsw-alias-label-primary: #ececec;
    --dsw-alias-label-secondary: #9a9a9a;
    --dsw-alias-state-business-primary: #4e8ef7;
    background: #14161b;
    color: #ececec;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 8px;
    overflow: hidden;
  }
  .theme-light {
    --dsw-alias-bg-layer-0: #ffffff;
    --dsw-alias-bg-layer-1: #f4f5f7;
    --dsw-alias-bg-layer-2: #e9ecf1;
    --dsw-alias-border-l1: rgba(15, 23, 42, 0.10);
    --dsw-alias-border-l2: rgba(15, 23, 42, 0.18);
    --dsw-alias-label-primary: #111827;
    --dsw-alias-label-secondary: #4b5563;
    --dsw-alias-state-business-primary: #2563eb;
    background: #ffffff;
    color: #111827;
    border: 1px solid rgba(15, 23, 42, 0.14);
    border-radius: 8px;
    overflow: hidden;
  }
  ${STUDIO_CSS}
</style>
</head>
<body>
  <div>
    <div class="case-label">1. Dark Desktop (960px) - Running Desk Task</div>
    <div id="case-dark-wide" class="theme-dark" style="width:960px">${taskRunningHeadHtml}</div>
  </div>
  <div>
    <div class="case-label">2. Dark Narrow (340px min-width) - Running Desk Task (Long Title Ellipsis)</div>
    <div id="case-dark-narrow" class="theme-dark" style="width:340px">${taskRunningHeadHtml}</div>
  </div>
  <div>
    <div class="case-label">3. Dark Narrow (340px) - Done Desk Task (With 已读 + 跳转至会话)</div>
    <div id="case-dark-done-narrow" class="theme-dark" style="width:340px">${taskDoneHeadHtml}</div>
  </div>
  <div>
    <div class="case-label">4. Dark Desktop (640px) - Quick Q&amp;A Header</div>
    <div id="case-dark-qa" class="theme-dark" style="width:640px">${qaHeadHtml}</div>
  </div>
  <div>
    <div class="case-label">5. Light Desktop (640px) - Running Desk Task</div>
    <div id="case-light-wide" class="theme-light" style="width:640px">${taskRunningHeadHtml}</div>
  </div>
  <div>
    <div class="case-label">6. Dark Desktop (640px) - PM Leader Header (Tabs Next To Title)</div>
    <div id="case-dark-leader" class="theme-dark" style="width:640px">${leaderHeadHtml}</div>
  </div>
  <div>
    <div class="case-label">7. Dark Narrow (300px) - PM Leader Header (Long Title Ellipsis + Unsquished Tabs)</div>
    <div id="case-dark-leader-narrow" class="theme-dark" style="width:300px">${leaderLongHeadHtml}</div>
  </div>
</body>
</html>`;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pageHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/`;

  const debugPort = 19220 + Math.floor(Math.random() * 500);
  const chrome = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      `--remote-debugging-port=${debugPort}`,
      '--window-size=1100,720',
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  let ws = null;
  try {
    let wsUrl = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        const pages = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        const page = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
        if (page) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // waiting for CDP
      }
    }
    assert(wsUrl, 'Failed to connect to headless browser CDP endpoint');

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let msgId = 1;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const data = JSON.parse(String(ev.data));
      if (data.id && pending.has(data.id)) {
        const { resolve, reject } = pending.get(data.id);
        pending.delete(data.id);
        if (data.error) reject(new Error(data.error.message));
        else resolve(data.result);
      }
    });

    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = msgId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1040, height: 640, deviceScaleFactor: 2, mobile: false });
    await send('Page.navigate', { url });
    await new Promise((r) => setTimeout(r, 350));

    const evalRes = await send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        function measureTaskCase(id, expectTruncated) {
          const root = document.getElementById(id);
          const top = root.querySelector('.pm-studio-wb-top');
          const [backBtn, titleEl, rightGroup] = [...top.children];
          const buttons = [...top.querySelectorAll('button')];
          const fullBtn = buttons.find((b) => b.textContent.trim() === '跳转至会话');
          const topRect = top.getBoundingClientRect();
          const backRect = backBtn.getBoundingClientRect();
          const titleRect = titleEl.getBoundingClientRect();
          const fullRect = fullBtn.getBoundingClientRect();
          backBtn.focus();
          const backFocusable = document.activeElement === backBtn;
          fullBtn.focus();
          const fullFocusable = document.activeElement === fullBtn;
          fullBtn.blur();
          return {
            id,
            buttonOrder: buttons.map((b) => b.textContent.trim()),
            backAriaLabel: backBtn.getAttribute('aria-label'),
            backTitle: backBtn.getAttribute('title'),
            backHasSvg: Boolean(backBtn.querySelector('svg')),
            fullHasSvg: Boolean(fullBtn.querySelector('svg')),
            topOverflow: top.scrollWidth - top.clientWidth,
            backLeftOfTitle: backRect.right <= titleRect.left + 0.5,
            titleLeftOfFull: titleRect.right <= fullRect.left + 0.5,
            sameRow: Math.abs(backRect.top - fullRect.top) <= 2,
            noWrap: backRect.height <= 26 && fullRect.height <= 26,
            backNotClipped: backBtn.scrollWidth <= backBtn.clientWidth + 1 && backRect.width >= 48,
            fullNotClipped: fullBtn.scrollWidth <= fullBtn.clientWidth + 1 && fullRect.width >= 72,
            backInsideTop: backRect.left >= topRect.left && backRect.right <= topRect.right,
            fullInsideTop: fullRect.left >= topRect.left && fullRect.right <= topRect.right,
            titleTruncated: titleEl.scrollWidth > titleEl.clientWidth,
            expectTruncated,
            backFocusable,
            fullFocusable,
            rects: {
              back: { l: Math.round(backRect.left), r: Math.round(backRect.right), w: Math.round(backRect.width), h: Math.round(backRect.height) },
              title: { l: Math.round(titleRect.left), r: Math.round(titleRect.right), w: Math.round(titleRect.width) },
              full: { l: Math.round(fullRect.left), r: Math.round(fullRect.right), w: Math.round(fullRect.width), h: Math.round(fullRect.height) }
            }
          };
        }

        function measureQaCase(id) {
          const root = document.getElementById(id);
          const top = root.querySelector('.pm-studio-wb-top');
          const [backBtn, titleEl, rightGroup] = [...top.children];
          const buttons = [...top.querySelectorAll('button')];
          const backRect = backBtn.getBoundingClientRect();
          const titleRect = titleEl.getBoundingClientRect();
          const rightRect = rightGroup.getBoundingClientRect();
          return {
            id,
            buttonOrder: buttons.map((b) => b.textContent.trim()),
            backAriaLabel: backBtn.getAttribute('aria-label'),
            backTitle: backBtn.getAttribute('title'),
            backHasSvg: Boolean(backBtn.querySelector('svg')),
            topOverflow: top.scrollWidth - top.clientWidth,
            backLeftOfTitle: backRect.right <= titleRect.left + 0.5,
            titleLeftOfRight: titleRect.right <= rightRect.left + 0.5,
            sameRow: Math.abs(backRect.top - rightRect.top) <= 2
          };
        }

        function measureLeaderCase(id, expectTruncated) {
          const root = document.getElementById(id);
          const head = root.querySelector('.pm-studio-wb-head');
          const top = head.querySelector('.pm-studio-wb-top');
          const tabs = head.querySelector('.pm-studio-wb-tabs');
          const titleSpan = top.querySelector('span:last-child');
          const tabBtns = [...tabs.querySelectorAll('.pm-studio-tab')];
          const headRect = head.getBoundingClientRect();
          const topRect = top.getBoundingClientRect();
          const tabsRect = tabs.getBoundingClientRect();
          const btnRects = tabBtns.map((b) => b.getBoundingClientRect());
          const tabsStyle = getComputedStyle(tabs);
          const insetTop = btnRects[0].top - tabsRect.top;
          const insetBottom = tabsRect.bottom - btnRects[0].bottom;
          const insetLeft = btnRects[0].left - tabsRect.left;
          const insetRight = tabsRect.right - btnRects[btnRects.length - 1].right;
          return {
            id,
            expectTruncated,
            headOverflow: head.scrollWidth - head.clientWidth,
            headHeight: Math.round(headRect.height),
            tabsGap: Math.round(tabsRect.left - topRect.right),
            rightSpace: Math.round(headRect.right - tabsRect.right),
            tabsInsideHead: tabsRect.left >= headRect.left && tabsRect.right <= headRect.right + 0.5,
            sameRow: Math.abs((topRect.top + topRect.height / 2) - (tabsRect.top + tabsRect.height / 2)) <= 1.5,
            tabsBoxSizing: tabsStyle.boxSizing,
            tabsHeight: Math.round(tabsRect.height),
            tabsWidth: Math.round(tabsRect.width),
            tabsInsets: {
              top: Number(insetTop.toFixed(2)),
              bottom: Number(insetBottom.toFixed(2)),
              left: Number(insetLeft.toFixed(2)),
              right: Number(insetRight.toFixed(2))
            },
            tabsSingleRow: btnRects.length === 2 && Math.abs(btnRects[0].top - btnRects[1].top) <= 1,
            tabsNotClipped: tabBtns.every((b) => b.scrollWidth <= b.clientWidth + 1 && b.getBoundingClientRect().height <= 24),
            titleTruncated: Boolean(titleSpan && titleSpan.scrollWidth > titleSpan.clientWidth),
            tabLabels: tabBtns.map((b) => b.textContent.trim())
          };
        }

        return {
          darkWide: measureTaskCase('case-dark-wide', false),
          darkNarrow: measureTaskCase('case-dark-narrow', true),
          darkDoneNarrow: measureTaskCase('case-dark-done-narrow', true),
          lightWide: measureTaskCase('case-light-wide', false),
          darkQa: measureQaCase('case-dark-qa'),
          darkLeaderWide: measureLeaderCase('case-dark-leader', false),
          darkLeaderNarrow: measureLeaderCase('case-dark-leader-narrow', true)
        };
      })()`
    });

    const metrics = evalRes.result.value;
    for (const key of ['darkWide', 'darkNarrow', 'darkDoneNarrow', 'lightWide']) {
      const m = metrics[key];
      assert(m.topOverflow <= 1, `${key}: header overflowed (${m.topOverflow}px)`);
      assert(m.backAriaLabel === '返回 PM' && m.backTitle === '返回 PM', `${key}: back button must retain 返回 PM aria-label/title`);
      assert(m.backHasSvg && m.fullHasSvg, `${key}: both header buttons must render crisp SVG icons`);
      assert(m.backLeftOfTitle, `${key}: < 返回 must be left of title (${JSON.stringify(m.rects)})`);
      assert(m.titleLeftOfFull, `${key}: title must be left of 跳转至会话 (${JSON.stringify(m.rects)})`);
      assert(m.sameRow && m.noWrap, `${key}: buttons must align on a single row without wrapping`);
      assert(m.backNotClipped, `${key}: < 返回 button clipped or squished`);
      assert(m.fullNotClipped, `${key}: 跳转至会话 button clipped or squished`);
      assert(m.backInsideTop && m.fullInsideTop, `${key}: buttons exceeded header bounds`);
      assert(m.backFocusable && m.fullFocusable, `${key}: buttons must be keyboard focusable`);
      if (m.expectTruncated) {
        assert(m.titleTruncated, `${key}: long title must truncate cleanly on narrow width`);
      }
      assert(m.buttonOrder[0] === '返回' && m.buttonOrder[m.buttonOrder.length - 1] === '跳转至会话', `${key}: unexpected button order ${JSON.stringify(m.buttonOrder)}`);
    }

    assert(metrics.darkQa.topOverflow <= 1, 'darkQa: header overflowed');
    assert(metrics.darkQa.backAriaLabel === '返回 PM' && metrics.darkQa.backTitle === '返回 PM' && metrics.darkQa.backHasSvg, 'darkQa: back button must render chevLeft SVG + 返回 PM metadata');
    assert(metrics.darkQa.backLeftOfTitle && metrics.darkQa.titleLeftOfRight && metrics.darkQa.sameRow, `darkQa geometry failed: ${JSON.stringify(metrics.darkQa)}`);
    assert(JSON.stringify(metrics.darkQa.buttonOrder) === JSON.stringify(['返回', '转入工位', '结束问答']), `darkQa button order failed: ${JSON.stringify(metrics.darkQa.buttonOrder)}`);

    for (const key of ['darkLeaderWide', 'darkLeaderNarrow']) {
      const m = metrics[key];
      assert(m.headOverflow <= 1, `${key}: PM leader header overflowed (${m.headOverflow}px)`);
      assert(m.headHeight <= 44, `${key}: PM leader header must stay compact <= 44px, got ${m.headHeight}px`);
      assert(m.tabsGap >= 6 && m.tabsGap <= 20, `${key}: tabs must sit right next to title (6..20px), got ${m.tabsGap}px`);
      assert(m.tabsInsideHead, `${key}: tabs exceeded header bounds`);
      assert(m.sameRow, `${key}: title and tabs must vertically center align`);
      assert(m.tabsBoxSizing === 'border-box', `${key}: tabs container must enforce box-sizing: border-box, got ${m.tabsBoxSizing}`);
      assert(m.tabsHeight <= 28 && m.tabsSingleRow && m.tabsNotClipped, `${key}: tabs wrapped, too tall or clipped: ${JSON.stringify(m)}`);
      assert(
        Math.abs(m.tabsInsets.top - m.tabsInsets.left) <= 0.5 &&
          Math.abs(m.tabsInsets.bottom - m.tabsInsets.left) <= 0.5 &&
          Math.abs(m.tabsInsets.right - m.tabsInsets.left) <= 0.5,
        `${key}: tabs outer card inset must be uniform on all 4 sides, got ${JSON.stringify(m.tabsInsets)}`
      );
      assert(JSON.stringify(m.tabLabels) === JSON.stringify(['对话', '项目状态']), `${key}: unexpected tab labels ${JSON.stringify(m.tabLabels)}`);
      if (m.expectTruncated) {
        assert(m.titleTruncated, `${key}: long project title must truncate cleanly on narrow width`);
      }
    }
    assert(
      metrics.darkLeaderWide.rightSpace > 120,
      `darkLeaderWide: tabs must NOT be pinned to far right edge, rightSpace=${metrics.darkLeaderWide.rightSpace}px`
    );
    assert(
      Math.abs(metrics.darkLeaderWide.tabsWidth - metrics.darkLeaderNarrow.tabsWidth) <= 1,
      `darkLeaderNarrow: tabs must not shrink on narrow width (wide=${metrics.darkLeaderWide.tabsWidth}px, narrow=${metrics.darkLeaderNarrow.tabsWidth}px)`
    );

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      const outPath = path.join(screenshotDir, 'workbench-header-matrix.png');
      fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
      console.log(`[SCREENSHOT] Saved matrix screenshot: ${outPath}`);
    }

    console.log('[PASS] Part 2: Real-browser geometry, narrow truncation, dark/light themes & focusability verified.');
    console.log(JSON.stringify(metrics, null, 2));
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    try {
      chrome.kill();
    } catch {
      // ignore
    }
    server.close();
  }
}

const argIdx = process.argv.indexOf('--screenshot-dir');
const screenshotDir = argIdx >= 0 ? process.argv[argIdx + 1] : null;

runVirtualDomTests();
await runBrowserLayoutTests(screenshotDir);
console.log(`[DONE] Workbench header layout regression suite passed in ${ROOT}`);
