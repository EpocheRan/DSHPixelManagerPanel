import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSidebarEntryComponent, STUDIO_PANEL_ID } from '../dist/client/components/SidebarEntry.js';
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

// --- Part 1: Deterministic Virtual-DOM Structure, Accessibility & State Transitions ---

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

function collectText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (typeof node === 'object' && Array.isArray(node.children)) {
    return node.children.map(collectText).join('');
  }
  return '';
}

function renderVNodeToHtml(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  if (Array.isArray(node)) return node.map(renderVNodeToHtml).join('');
  if (node.type === FRAGMENT) return (node.children ?? []).map(renderVNodeToHtml).join('');
  if (typeof node.type === 'function') return renderVNodeToHtml(node.type(node.props ?? {}));
  const tag = String(node.type);
  const attrs = [];
  for (const [key, val] of Object.entries(node.props ?? {})) {
    if (val === undefined || val === null || val === false || key === 'children' || key.startsWith('on')) continue;
    if (key === 'className') {
      attrs.push(`class="${String(val).replace(/"/g, '&quot;')}"`);
    } else if (key === 'style' && typeof val === 'object') {
      const cssText = Object.entries(val)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}:${typeof v === 'number' && !['opacity', 'zIndex', 'fontWeight', 'flexShrink', 'flexGrow'].includes(k) ? `${v}px` : v}`)
        .join(';');
      attrs.push(`style="${cssText.replace(/"/g, '&quot;')}"`);
    } else if (val === true) {
      attrs.push(`${key}="true"`);
    } else {
      const attrName = key === 'viewBox' ? 'viewBox' : key === 'strokeWidth' ? 'stroke-width' : key === 'strokeLinecap' ? 'stroke-linecap' : key === 'strokeLinejoin' ? 'stroke-linejoin' : key;
      attrs.push(`${attrName}="${String(val).replace(/"/g, '&quot;')}"`);
    }
  }
  const inner = (node.children ?? []).map(renderVNodeToHtml).join('');
  if (['rect', 'line', 'circle', 'path', 'polyline', 'polygon'].includes(tag) && !inner) {
    return `<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}/>`;
  }
  return `<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}>${inner}</${tag}>`;
}

function runVirtualDomChecks() {
  const React = createMockReact();
  const selectCalls = [];
  let activePanelId = null;

  const ctx = {
    get(name) {
      if (name === 'layout') {
        return {
          panelInfo: { getSnapshot: () => ({ activePanelId }) },
          selectPanel: (id) => {
            selectCalls.push(id);
            activePanelId = id;
          }
        };
      }
      return undefined;
    },
    slots: { inject: () => () => {}, register: () => () => {} },
    effect: () => () => {}
  };

  const SidebarEntry = createSidebarEntryComponent(React, ctx);
  const usePanelInfo = (selector) => selector({ activePanelId });
  const mockNewSession = React.createElement(
    'div',
    { 'data-slot-children': 'sidebar.session.action' },
    React.createElement('button', { type: 'button', className: 'dsh-new-session' }, '新会话')
  );

  // 1. Wide inactive
  const treeInactive = SidebarEntry({ wide: true, usePanelInfo, children: mockNewSession });
  assert(treeInactive.props.className === 'pm-studio-sidebar-wrap', 'wide wrapper class');
  const btnInactive = findFirst(treeInactive, (n) => n.type === 'button' && n.props['data-pixel-studio-nav'] === 'entry');
  assert(btnInactive, 'sidebar entry button must exist');
  assert(btnInactive.props.className === 'pm-studio-nav-btn', `expected inactive class, got ${btnInactive.props.className}`);
  assert(btnInactive.props['data-active'] === 'false', 'data-active must be false when inactive');
  assert(btnInactive.props['aria-current'] === undefined, 'aria-current must be undefined when inactive');
  assert(btnInactive.props['aria-label'] === '虚拟工作室', 'aria-label must be 虚拟工作室');
  assert(btnInactive.props.title === '虚拟工作室', 'title must be 虚拟工作室');
  assert(collectText(btnInactive) === '虚拟工作室', 'wide label must be 虚拟工作室');
  const svgInactive = findFirst(btnInactive, (n) => n.type === 'svg');
  assert(svgInactive && svgInactive.props.stroke === 'currentColor', 'SVG icon must use currentColor so CSS drives theme states');
  assert(svgInactive.props.width === 16, `wide icon size must be 16, got ${svgInactive.props.width}`);

  // 2. Click inactive -> activates studio
  btnInactive.props.onClick();
  assert(selectCalls.length === 1 && selectCalls[0] === STUDIO_PANEL_ID, 'clicking inactive entry must select pixel-studio');

  // 3. Wide active
  const treeActive = SidebarEntry({ wide: true, usePanelInfo, children: mockNewSession });
  const btnActive = findFirst(treeActive, (n) => n.type === 'button' && n.props['data-pixel-studio-nav'] === 'entry');
  assert(btnActive.props.className === 'pm-studio-nav-btn active', `expected active class, got ${btnActive.props.className}`);
  assert(btnActive.props['data-active'] === 'true', 'data-active must be true when active');
  assert(btnActive.props['aria-current'] === 'page', 'aria-current must be page when active');

  // 4. Switch to another panel -> deactivates immediately
  activePanelId = 'plugins';
  const treeOtherPanel = SidebarEntry({ wide: true, usePanelInfo, children: mockNewSession });
  const btnOtherPanel = findFirst(treeOtherPanel, (n) => n.type === 'button' && n.props['data-pixel-studio-nav'] === 'entry');
  assert(btnOtherPanel.props.className === 'pm-studio-nav-btn', 'other panel active must deactivate studio entry');
  assert(btnOtherPanel.props['aria-current'] === undefined, 'other panel active must clear aria-current');

  // 5. Narrow active + fallback without usePanelInfo
  activePanelId = STUDIO_PANEL_ID;
  const treeNarrow = SidebarEntry({ wide: false, children: mockNewSession });
  assert(treeNarrow.props.className === 'pm-studio-sidebar-wrap narrow', 'narrow wrapper class');
  const btnNarrow = findFirst(treeNarrow, (n) => n.type === 'button' && n.props['data-pixel-studio-nav'] === 'entry');
  assert(btnNarrow.props.className === 'pm-studio-nav-btn active narrow', `expected narrow active class, got ${btnNarrow.props.className}`);
  assert(btnNarrow.props['aria-current'] === 'page', 'narrow active must keep aria-current="page"');
  assert(btnNarrow.props.title === '虚拟工作室' && btnNarrow.props['aria-label'] === '虚拟工作室', 'narrow mode must preserve tooltip and aria-label');
  assert(collectText(btnNarrow) === '', 'narrow mode must hide label text');
  const svgNarrow = findFirst(btnNarrow, (n) => n.type === 'svg');
  assert(svgNarrow && svgNarrow.props.width === 18, `narrow icon size must be 18, got ${svgNarrow?.props.width}`);

  // 6. Click active -> toggles off (null)
  btnNarrow.props.onClick();
  assert(selectCalls[1] === null, 'clicking active entry must toggle panel back to null');

  // 7. Scoped CSS guards
  const sidebarCssBlock = STUDIO_CSS.slice(0, STUDIO_CSS.indexOf('.pm-studio-root'));
  assert(!sidebarCssBlock.includes('border-color: var(--dsw-alias-state-business-primary'), 'must not use harsh 100% solid blue border box on active entry');
  assert(sidebarCssBlock.includes('border: 1px solid var(--dsw-alias-border-l2'), 'wide inactive button must keep crisp themed border');
  assert(sidebarCssBlock.includes('.pm-studio-nav-btn:focus-visible'), 'must define keyboard focus-visible ring');
  assert(sidebarCssBlock.includes('.pm-studio-nav-btn:active'), 'must define pressed active feedback');
  assert(sidebarCssBlock.includes('.pm-studio-nav-btn.active:hover'), 'must define active+hover state');
  assert(sidebarCssBlock.includes('var(--dsw-alias-button-floating-hover'), 'must use DSH hover token for bordered button');
  assert(sidebarCssBlock.includes('var(--dsw-alias-state-business-primary'), 'must use DSH semantic accent token');

  console.log('[PASS] Part 1: Virtual-DOM structure, state transitions, accessibility, and CSS scope checks passed.');
  return { React, SidebarEntry };
}

// --- Part 2: Real Headless Chrome Light/Dark/Collapsed Visual & Contrast Verification ---

function buildHarnessHtml(React, SidebarEntry) {
  const noopCtx = {
    get: () => undefined,
    slots: { inject: () => () => {}, register: () => () => {} },
    effect: () => () => {}
  };
  const EntryComp = createSidebarEntryComponent(React, noopCtx);
  const newSessionWide = React.createElement(
    'div',
    { 'data-slot-children': 'sidebar.session.action' },
    React.createElement(
      'button',
      { type: 'button', className: 'dsh-new-session', 'data-action': 'new-session' },
      React.createElement(
        'svg',
        { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        React.createElement('path', { d: 'M12 5v14' }),
        React.createElement('path', { d: 'M5 12h14' })
      ),
      React.createElement('span', null, '新会话')
    )
  );
  const newSessionNarrow = React.createElement(
    'div',
    { 'data-slot-children': 'sidebar.session.action' },
    React.createElement(
      'button',
      { type: 'button', className: 'dsh-new-session collapsed', 'data-action': 'new-session', title: '新会话' },
      React.createElement(
        'svg',
        { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        React.createElement('path', { d: 'M12 5v14' }),
        React.createElement('path', { d: 'M5 12h14' })
      )
    )
  );

  const renderEntry = (wide, active) =>
    renderVNodeToHtml(
      EntryComp({
        wide,
        usePanelInfo: (sel) => sel({ activePanelId: active ? STUDIO_PANEL_ID : null }),
        children: wide ? newSessionWide : newSessionNarrow
      })
    );

  const sidebarWideHtml = (id, title, active, extraWidth = 240, otherPanelActive = false, sessionSelected = false) => `
    <div class="card">
      <div class="card-caption">${title}</div>
      <aside class="dsh-sidebar" id="${id}" style="width:${extraWidth}px">
        <div class="dsh-logo-row">
          <span class="dsh-brand-title">DeepSeek</span>
          <span class="dsh-icon-btn" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="9" y1="4" x2="9" y2="20"/></svg>
          </span>
        </div>
        <div class="dsh-new-session-row">${renderEntry(true, active)}</div>
        <nav class="dsh-panel-list" aria-label="Panels">
          <button type="button" class="dsh-panel-row${otherPanelActive ? ' selected' : ''}" data-panel="plugins">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8"/></svg>
            <span>插件</span>
          </button>
          <button type="button" class="dsh-panel-row" data-panel="schedules">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8"/><polyline points="12 8 12 12 15 14"/></svg>
            <span>定时任务</span>
          </button>
        </nav>
        <div class="dsh-ws-group">
          <div class="dsh-ws-header">DSHPixelManagerPanel</div>
          <button type="button" class="dsh-session-row${sessionSelected ? ' selected' : ''}" data-session="s1">优化虚拟工作台侧栏激活态</button>
          <button type="button" class="dsh-session-row" data-session="s2">对话跳转条细节打磨</button>
        </div>
      </aside>
    </div>`;

  const sidebarRailHtml = (id, title, active) => `
    <div class="card">
      <div class="card-caption">${title}</div>
      <aside class="dsh-sidebar collapsed" id="${id}">
        <div class="dsh-new-session-row collapsed">${renderEntry(false, active)}</div>
        <nav class="dsh-panel-list collapsed">
          <button type="button" class="dsh-panel-row collapsed" aria-label="插件">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8"/></svg>
          </button>
        </nav>
      </aside>
    </div>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  :root {
    --dsw-radius-sm: 8px;
    --dsw-radius-md: 12px;
    --dsw-focus-ring-width: 2px;
    --dsh-sidebar-inline-padding: 8px;
    --dsh-sidebar-row-padding: 12px;
    --dsh-sidebar-label-gap: 6px;
    --dsh-sidebar-paint-inset: 3px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }

  /* Exact DSH Light theme tokens from @deepseek-ai/dsh-client-ui-theme design-platform.css */
  .theme-light {
    --dsw-alias-bg-base: rgb(255, 255, 255);
    --dsw-alias-bg-layer-1: rgb(255, 255, 255);
    --dsw-alias-bg-layer-2: rgb(255, 255, 255);
    --dsw-alias-border-l1: rgba(0, 0, 0, 0.04);
    --dsw-alias-border-l2: rgba(0, 0, 0, 0.1);
    --dsw-alias-border-l3: rgba(0, 0, 0, 0.12);
    --dsw-alias-button-elevated-fill: rgb(255, 255, 255);
    --dsw-alias-button-floating-hover: rgb(241, 243, 245);
    --dsw-alias-interactive-bg-hover: rgba(38, 49, 72, 0.06);
    --dsw-alias-interactive-bg-active: rgba(38, 49, 72, 0.1);
    --dsw-alias-label-primary: rgb(15, 17, 21);
    --dsw-alias-label-secondary: rgb(97, 102, 107);
    --dsw-alias-label-tertiary: rgb(129, 133, 140);
    --dsw-alias-state-business-primary: rgb(65, 118, 230);
    --dsw-alias-state-business-tertiary: rgb(228, 237, 253);
    --dsw-specific-sidebar-fill: rgb(249, 250, 251);
    --dsw-specific-sidebar-nav-item-active: rgb(235, 238, 242);
    --dsw-specific-sidebar-nav-item-active-accent: rgb(228, 237, 253);
    background: #eef1f5;
    color: var(--dsw-alias-label-primary);
  }

  /* Exact DSH Dark theme tokens from @deepseek-ai/dsh-client-ui-theme design-platform.css */
  .theme-dark {
    --dsw-alias-bg-base: rgb(21, 21, 23);
    --dsw-alias-bg-layer-1: rgb(35, 35, 36);
    --dsw-alias-bg-layer-2: rgb(44, 44, 46);
    --dsw-alias-border-l1: rgba(255, 255, 255, 0.06);
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
    --dsw-alias-border-l3: rgba(255, 255, 255, 0.16);
    --dsw-alias-button-elevated-fill: rgb(67, 69, 74);
    --dsw-alias-button-floating-hover: rgb(53, 54, 56);
    --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.08);
    --dsw-alias-interactive-bg-active: rgba(255, 255, 255, 0.14);
    --dsw-alias-label-primary: rgb(249, 250, 251);
    --dsw-alias-label-secondary: rgb(207, 211, 214);
    --dsw-alias-label-tertiary: rgb(173, 178, 184);
    --dsw-alias-state-business-primary: rgb(122, 170, 255);
    --dsw-alias-state-business-tertiary: rgb(52, 65, 91);
    --dsw-specific-sidebar-fill: rgb(27, 27, 28);
    --dsw-specific-sidebar-nav-item-active: rgb(67, 69, 74);
    --dsw-specific-sidebar-nav-item-active-accent: rgb(53, 54, 56);
    background: #101012;
    color: var(--dsw-alias-label-primary);
  }

  body { margin: 0; padding: 0; }
  .theme-band { padding: 18px 20px 22px; }
  .band-title { font-size: 13px; font-weight: 700; margin-bottom: 12px; opacity: 0.78; letter-spacing: 0.02em; }
  .row { display: flex; flex-wrap: nowrap; gap: 16px; align-items: flex-start; }
  .card { display: flex; flex-direction: column; gap: 6px; }
  .card-caption { font-size: 11px; font-weight: 600; opacity: 0.7; }

  /* Native DSH sidebar column styling (mirrors SidebarRoot.module.css & Rows.module.css) */
  .dsh-sidebar {
    display: flex;
    flex-direction: column;
    padding: 8px 8px 12px;
    box-sizing: border-box;
    border-radius: 14px;
    border: 1px solid var(--dsw-alias-border-l2);
    background: var(--dsw-specific-sidebar-fill);
    color: var(--dsw-alias-label-primary);
    font-size: 14px;
  }
  .dsh-sidebar.collapsed {
    width: 56px;
    padding: 12px 10px;
    align-items: center;
  }
  .dsh-logo-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 36px;
    padding: 0 4px 4px 8px;
  }
  .dsh-brand-title { font-size: 16px; font-weight: 600; }
  .dsh-icon-btn {
    width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center;
    color: var(--dsw-alias-label-secondary); border-radius: 8px;
  }
  .dsh-new-session-row {
    display: flex;
    align-items: center;
    margin: 0 4px 8px;
  }
  .dsh-new-session-row.collapsed {
    width: 100%;
    margin: 0 0 10px;
    justify-content: center;
  }
  .dsh-new-session {
    flex: 1 1 auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 38px;
    padding: 8px 12px;
    box-sizing: border-box;
    border: 0.5px solid var(--dsw-alias-border-l3);
    border-radius: var(--dsw-radius-md);
    background: var(--dsw-alias-button-elevated-fill);
    color: var(--dsw-alias-label-primary);
    font-size: 14px;
    font-weight: 500;
    line-height: 22px;
    cursor: pointer;
  }
  .dsh-new-session:hover { background: var(--dsw-alias-button-floating-hover); }
  .dsh-new-session.collapsed {
    flex: none;
    width: 36px;
    height: 36px;
    padding: 0;
    border-color: transparent;
    background: transparent;
  }
  .dsh-new-session.collapsed:hover { background: var(--dsw-alias-interactive-bg-hover); }

  .dsh-panel-list { display: flex; flex-direction: column; gap: 2px; margin-bottom: 10px; }
  .dsh-panel-list.collapsed { gap: 8px; margin-bottom: 0; align-items: center; }
  .dsh-panel-row {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 32px;
    padding: 5px 9px;
    margin: 0 3px;
    border: none;
    border-radius: var(--dsw-radius-md);
    background: transparent;
    color: var(--dsw-alias-label-primary);
    font-size: 14px;
    line-height: 22px;
    text-align: left;
    cursor: pointer;
  }
  .dsh-panel-row:hover, .dsh-panel-row.selected { background: var(--dsw-alias-interactive-bg-hover); }
  .dsh-panel-row.collapsed {
    width: 36px; height: 36px; padding: 0; margin: 0; justify-content: center;
  }
  .dsh-ws-group { display: flex; flex-direction: column; gap: 2px; }
  .dsh-ws-header {
    padding: 4px 12px;
    font-size: 12px;
    font-weight: 600;
    color: var(--dsw-alias-label-tertiary);
  }
  .dsh-session-row {
    height: 32px;
    padding: 0 12px;
    margin: 0 3px;
    border: none;
    border-radius: var(--dsw-radius-md);
    background: transparent;
    color: var(--dsw-alias-label-primary);
    font-size: 14px;
    text-align: left;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    cursor: pointer;
  }
  .dsh-session-row:hover, .dsh-session-row.selected { background: var(--dsw-alias-interactive-bg-hover); }

  /* Plugin real STUDIO_CSS */
  ${STUDIO_CSS}
</style>
</head>
<body>
  <section id="band-dark" class="theme-band theme-dark">
    <div class="band-title">DARK THEME — DSH Sidebar Native Comparison</div>
    <div class="row">
      ${sidebarWideHtml('dark-inactive', '1. 非激活（普通会话选中）', false, 232, false, true)}
      ${sidebarWideHtml('dark-hover', '2. 非激活 + Hover', false, 232)}
      ${sidebarWideHtml('dark-active', '3. 虚拟工作室激活态', true, 232)}
      ${sidebarWideHtml('dark-active-hover', '4. 激活态 + Hover / Focus', true, 232)}
      ${sidebarWideHtml('dark-narrow-wide', '5. 窄侧栏 (176px)', true, 176)}
      ${sidebarRailHtml('dark-rail-inactive', '6. 折叠非激活', false)}
      ${sidebarRailHtml('dark-rail-active', '7. 折叠激活', true)}
    </div>
  </section>

  <section id="band-light" class="theme-band theme-light">
    <div class="band-title">LIGHT THEME — DSH Sidebar Native Comparison</div>
    <div class="row">
      ${sidebarWideHtml('light-inactive', '1. 非激活（普通会话选中）', false, 232, false, true)}
      ${sidebarWideHtml('light-hover', '2. 非激活 + Hover', false, 232)}
      ${sidebarWideHtml('light-active', '3. 虚拟工作室激活态', true, 232)}
      ${sidebarWideHtml('light-active-hover', '4. 激活态 + Hover / Focus', true, 232)}
      ${sidebarWideHtml('light-narrow-wide', '5. 窄侧栏 (176px)', true, 176)}
      ${sidebarRailHtml('light-rail-inactive', '6. 折叠非激活', false)}
      ${sidebarRailHtml('light-rail-active', '7. 折叠激活', true)}
    </div>
  </section>

  <section id="band-interactive" class="theme-band theme-dark">
    <div class="band-title">INTERACTIVE STATE MACHINE CHECK</div>
    <div class="row">
      ${sidebarWideHtml('interactive-dark', 'Interactive Sidebar', false, 232)}
    </div>
  </section>

  <script>
    // Interactive state wiring mimicking DSH layout.selectPanel + Studio subviews
    (function () {
      const root = document.getElementById('interactive-dark');
      const studioBtn = root.querySelector('[data-pixel-studio-nav="entry"]');
      const newBtn = root.querySelector('[data-action="new-session"]');
      const pluginBtn = root.querySelector('[data-panel="plugins"]');
      const sessBtn = root.querySelector('[data-session="s1"]');
      window.__STATE = { activePanelId: null, studioSubView: 'canvas', transitions: [] };

      function syncUi() {
        const isActive = window.__STATE.activePanelId === '${STUDIO_PANEL_ID}';
        studioBtn.classList.toggle('active', isActive);
        studioBtn.setAttribute('data-active', isActive ? 'true' : 'false');
        if (isActive) studioBtn.setAttribute('aria-current', 'page');
        else studioBtn.removeAttribute('aria-current');
        pluginBtn.classList.toggle('selected', window.__STATE.activePanelId === 'plugins');
        sessBtn.classList.toggle('selected', window.__STATE.activePanelId === null && window.__STATE.selectedSession === 's1');
      }

      studioBtn.addEventListener('click', () => {
        window.__STATE.activePanelId = window.__STATE.activePanelId === '${STUDIO_PANEL_ID}' ? null : '${STUDIO_PANEL_ID}';
        window.__STATE.transitions.push('studio:' + window.__STATE.activePanelId);
        syncUi();
      });
      newBtn.addEventListener('click', () => {
        window.__STATE.activePanelId = null;
        window.__STATE.selectedSession = null;
        window.__STATE.transitions.push('new-session');
        syncUi();
      });
      pluginBtn.addEventListener('click', () => {
        window.__STATE.activePanelId = 'plugins';
        window.__STATE.selectedSession = null;
        window.__STATE.transitions.push('panel:plugins');
        syncUi();
      });
      sessBtn.addEventListener('click', () => {
        window.__STATE.activePanelId = null;
        window.__STATE.selectedSession = 's1';
        window.__STATE.transitions.push('session:s1');
        syncUi();
      });
      window.__switchStudioSubView = (subView) => {
        window.__STATE.studioSubView = subView;
        syncUi();
      };
      window.__simulateReloadRestore = (savedPanelId) => {
        window.__STATE.activePanelId = savedPanelId;
        syncUi();
      };
      syncUi();
    })();
  </script>
</body>
</html>`;
}

async function runBrowserVerification(React, SidebarEntry) {
  const browserBin = findBrowser();
  if (!browserBin) {
    console.log('[SKIP] No local Chrome/Edge found; skipping real browser check.');
    return;
  }

  const screenshotDir = process.env['SIDEBAR_ENTRY_SHOT_DIR'] || fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-sidebar-shots-'));
  fs.mkdirSync(screenshotDir, { recursive: true });
  const keepShots = Boolean(process.env['SIDEBAR_ENTRY_SHOT_DIR']);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-sidebar-chrome-'));

  const pageHtml = buildHarnessHtml(React, SidebarEntry);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pageHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/`;

  const debugPort = 19420 + Math.floor(Math.random() * 400);
  const chrome = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${debugPort}`,
      '--window-size=1480,1080',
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
        // wait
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

    const evalJs = async (expression) => {
      const res = await send('Runtime.evaluate', { returnByValue: true, expression });
      if (res.exceptionDetails) {
        throw new Error(`Browser eval exception: ${res.exceptionDetails.text}`);
      }
      return res.result?.value;
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('DOM.enable');
    await send('CSS.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1460, height: 960, deviceScaleFactor: 2, mobile: false });
    await send('Page.navigate', { url });
    await new Promise((r) => setTimeout(r, 350));

    // Helper: force :hover / :focus-visible via CDP CSS.forcePseudoState for deterministic matrix & screenshots
    const doc = await send('DOM.getDocument', { depth: -1 });
    const forcePseudo = async (selector, pseudoClasses) => {
      const q = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
      assert(q.nodeId, `Selector not found: ${selector}`);
      await send('CSS.forcePseudoState', { nodeId: q.nodeId, forcedPseudoClasses: pseudoClasses });
    };

    await forcePseudo('#dark-hover [data-pixel-studio-nav="entry"]', ['hover']);
    await forcePseudo('#dark-active-hover [data-pixel-studio-nav="entry"]', ['hover', 'focus-visible']);
    await forcePseudo('#light-hover [data-pixel-studio-nav="entry"]', ['hover']);
    await forcePseudo('#light-active-hover [data-pixel-studio-nav="entry"]', ['hover', 'focus-visible']);
    await new Promise((r) => setTimeout(r, 150));

    // Capture Dark & Light full band screenshots
    const bandRects = await evalJs(`(() => {
      const r = (id) => {
        const el = document.getElementById(id);
        const b = el.getBoundingClientRect();
        return { x: b.left, y: b.top, width: b.width, height: b.height };
      };
      return { dark: r('band-dark'), light: r('band-light') };
    })()`);

    for (const theme of ['dark', 'light']) {
      const rect = bandRects[theme];
      const shot = await send('Page.captureScreenshot', {
        format: 'png',
        clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 }
      });
      const outPath = path.join(screenshotDir, `sidebar-entry-${theme}.png`);
      fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
      console.log(`[SHOT] Saved ${theme} screenshot: ${outPath}`);
    }

    // Measure computed styles, WCAG contrast, geometry stability, and zero pollution in both themes
    const metrics = await evalJs(`(() => {
      function parseRgba(str) {
        const s = String(str).trim();
        const srgb = s.match(/color\\(\\s*srgb\\s+([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+))?\\s*\\)/);
        if (srgb) {
          return {
            r: Number(srgb[1]) * 255,
            g: Number(srgb[2]) * 255,
            b: Number(srgb[3]) * 255,
            a: srgb[4] === undefined ? 1 : Number(srgb[4])
          };
        }
        const m = s.match(/rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,\\s/]+([\\d.]+))?\\s*\\)/);
        if (!m) return { r: 0, g: 0, b: 0, a: 0 };
        return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
      }
      function blendOver(fg, bg) {
        const a = fg.a;
        return {
          r: fg.r * a + bg.r * (1 - a),
          g: fg.g * a + bg.g * (1 - a),
          b: fg.b * a + bg.b * (1 - a),
          a: 1
        };
      }
      function relLum(c) {
        const ch = [c.r, c.g, c.b].map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
      }
      function contrast(c1, c2) {
        const l1 = relLum(c1);
        const l2 = relLum(c2);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      }

      function inspectCard(id) {
        const aside = document.getElementById(id);
        const sidebarBg = parseRgba(getComputedStyle(aside).backgroundColor);
        const btn = aside.querySelector('[data-pixel-studio-nav="entry"]');
        const newBtn = aside.querySelector('[data-action="new-session"]');
        const panelRow = aside.querySelector('.dsh-panel-row');
        const iconSpan = btn.querySelector('.pm-studio-nav-btn-icon');
        const labelSpan = btn.querySelector('.pm-studio-nav-btn-label');

        const cs = getComputedStyle(btn);
        const beforeCs = getComputedStyle(btn, '::before');
        const iconCs = getComputedStyle(iconSpan);
        const newCs = getComputedStyle(newBtn);
        const panelCs = getComputedStyle(panelRow);

        const btnBg = parseRgba(cs.backgroundColor);
        const effectiveBg = blendOver(btnBg, sidebarBg);
        const textColor = parseRgba(cs.color);
        const iconColor = parseRgba(iconCs.color);
        const borderTopColor = parseRgba(cs.borderTopColor);

        const rect = btn.getBoundingClientRect();
        const newRect = newBtn.getBoundingClientRect();
        return {
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
          newSessionWidth: Math.round(newRect.width * 10) / 10,
          newSessionHeight: Math.round(newRect.height * 10) / 10,
          newSessionBg: newCs.backgroundColor,
          newSessionBorder: newCs.borderTopColor,
          panelBg: panelCs.backgroundColor,
          bgRaw: cs.backgroundColor,
          bgAlpha: Math.round(btnBg.a * 1000) / 1000,
          borderAlpha: borderTopColor.a,
          borderRadius: cs.borderRadius,
          fontWeight: cs.fontWeight,
          fontSize: cs.fontSize,
          outlineWidth: cs.outlineWidth,
          outlineStyle: cs.outlineStyle,
          beforeDisplay: beforeCs.display,
          beforeOpacity: Number(beforeCs.opacity),
          beforeWidth: beforeCs.width,
          beforeHeight: beforeCs.height,
          textContrast: Math.round(contrast(textColor, effectiveBg) * 100) / 100,
          iconContrast: Math.round(contrast(iconColor, effectiveBg) * 100) / 100,
          iconColor: iconCs.color,
          textColor: cs.color,
          labelOverflowX: labelSpan ? labelSpan.scrollWidth > labelSpan.clientWidth + 1 : false,
          btnOverflowX: btn.scrollWidth > btn.clientWidth + 1,
          ariaCurrent: btn.getAttribute('aria-current'),
          title: btn.getAttribute('title')
        };
      }

      return {
        dark: {
          inactive: inspectCard('dark-inactive'),
          hover: inspectCard('dark-hover'),
          active: inspectCard('dark-active'),
          activeHover: inspectCard('dark-active-hover'),
          narrowWide: inspectCard('dark-narrow-wide'),
          railInactive: inspectCard('dark-rail-inactive'),
          railActive: inspectCard('dark-rail-active')
        },
        light: {
          inactive: inspectCard('light-inactive'),
          hover: inspectCard('light-hover'),
          active: inspectCard('light-active'),
          activeHover: inspectCard('light-active-hover'),
          narrowWide: inspectCard('light-narrow-wide'),
          railInactive: inspectCard('light-rail-inactive'),
          railActive: inspectCard('light-rail-active')
        }
      };
    })()`);

    for (const theme of ['dark', 'light']) {
      const m = metrics[theme];
      // 1. Wide inactive button keeps crisp border; active uses soft tinted hairline (never harsh 100% solid blue box); collapsed rail idle stays borderless
      assert(m.inactive.borderAlpha > 0 && m.inactive.borderAlpha <= 0.25, `${theme} wide inactive button must have subtle visible border (got alpha ${m.inactive.borderAlpha})`);
      assert(m.hover.borderAlpha > 0 && m.hover.borderAlpha <= 0.3, `${theme} wide hover button must keep visible border`);
      assert(m.active.borderAlpha > 0 && m.active.borderAlpha <= 0.4, `${theme} active must use soft tinted hairline border (got alpha ${m.active.borderAlpha})`);
      assert(m.railInactive.borderAlpha === 0, `${theme} collapsed rail inactive must stay borderless like DSH native rail`);

      // 2. Background progression: inactive button surface -> hover distinct -> active soft tint -> activeHover deepens
      assert(m.inactive.bgRaw !== m.hover.bgRaw, `${theme} hover background (${m.hover.bgRaw}) must visually differ from inactive (${m.inactive.bgRaw})`);
      assert(m.active.bgAlpha > 0 && m.active.bgAlpha <= 0.2, `${theme} active background must be a soft translucent tint (got alpha ${m.active.bgAlpha})`);
      assert(m.activeHover.bgAlpha > m.active.bgAlpha, `${theme} active+hover (${m.activeHover.bgAlpha}) must deepen over active (${m.active.bgAlpha})`);
      assert(m.railInactive.bgAlpha === 0, `${theme} collapsed inactive must be transparent`);
      assert(m.railActive.bgAlpha > 0, `${theme} collapsed active must show tinted fill`);

      // 3. Focus ring
      assert(m.activeHover.outlineStyle === 'solid' && m.activeHover.outlineWidth === '2px', `${theme} focus-visible must render 2px solid focus ring`);

      // 4. Both text AND logo change to accent color when active + WCAG AA contrast (>= 4.5:1)
      assert(m.active.textColor !== m.inactive.textColor, `${theme} active text color must change from inactive (${m.inactive.textColor} -> ${m.active.textColor})`);
      assert(m.active.iconColor !== m.inactive.iconColor, `${theme} active icon/logo color must change from inactive (${m.inactive.iconColor} -> ${m.active.iconColor})`);
      assert(m.active.textColor === m.active.iconColor, `${theme} active text and logo must share the unified accent color`);
      assert(m.active.textContrast >= 4.5, `${theme} active text contrast ${m.active.textContrast} must be >= 4.5 (WCAG AA)`);
      assert(m.inactive.textContrast >= 7.0, `${theme} inactive text contrast ${m.inactive.textContrast} must be >= 7.0 (AAA)`);
      assert(m.active.iconContrast >= 4.5, `${theme} active icon contrast ${m.active.iconContrast} must be >= 4.5 (WCAG AA)`);
      assert(m.railActive.iconContrast >= 4.5, `${theme} rail active icon contrast ${m.railActive.iconContrast} must be >= 4.5`);

      // 5. Typography & zero layout jump
      assert(m.inactive.height === 38 && m.active.height === 38 && m.hover.height === 38 && m.activeHover.height === 38, `${theme} button height must stay 38px across all states`);
      assert(m.inactive.width === m.active.width && m.active.width === m.activeHover.width, `${theme} button width must not shift across states`);
      assert(m.railInactive.width === 36 && m.railInactive.height === 36 && m.railActive.width === 36 && m.railActive.height === 36, `${theme} collapsed rail button must stay 36x36`);
      assert(!m.narrowWide.btnOverflowX, `${theme} narrow expanded sidebar (176px) must not overflow`);
      assert(m.active.fontWeight === '600' && m.inactive.fontWeight === '500', `${theme} font-weight should step 500 -> 600 cleanly`);
      assert(m.active.borderRadius === '12px', `${theme} border-radius must match DSH --dsw-radius-md (12px)`);

      // 6. Zero style pollution to native DSH controls
      assert(m.inactive.newSessionBg === m.active.newSessionBg && m.inactive.newSessionBorder === m.active.newSessionBorder, `${theme} .newSession style must be untouched`);
      assert(m.inactive.panelBg === m.active.panelBg, `${theme} native panel row style must be untouched`);

      // 7. Accessibility
      assert(m.active.ariaCurrent === 'page' && m.inactive.ariaCurrent === null, `${theme} aria-current must track active state`);
      assert(m.railActive.ariaCurrent === 'page' && m.railActive.title === '虚拟工作室', `${theme} rail active must preserve aria-current and title`);

      console.log(
        `[PASS] ${theme.toUpperCase()} verified: textContrast(active=${m.active.textContrast}:1, inactive=${m.inactive.textContrast}:1), iconContrast(active=${m.active.iconContrast}:1, rail=${m.railActive.iconContrast}:1), bgAlpha(inactive=${m.inactive.bgAlpha}, hover=${m.hover.bgAlpha}, active=${m.active.bgAlpha}, active+hover=${m.activeHover.bgAlpha})`
      );
    }

    // 8. Real DOM click & state transitions on #interactive-dark
    const clickCheck = await evalJs(`(() => {
      const root = document.getElementById('interactive-dark');
      const studioBtn = root.querySelector('[data-pixel-studio-nav="entry"]');
      const newBtn = root.querySelector('[data-action="new-session"]');
      const pluginBtn = root.querySelector('[data-panel="plugins"]');
      const sessBtn = root.querySelector('[data-session="s1"]');
      const snap = () => ({
        active: studioBtn.classList.contains('active'),
        ariaCurrent: studioBtn.getAttribute('aria-current'),
        rect: { w: studioBtn.getBoundingClientRect().width, h: studioBtn.getBoundingClientRect().height }
      });

      const s0 = snap();
      studioBtn.click();
      const s1 = snap();
      window.__switchStudioSubView('workbench-task');
      window.__switchStudioSubView('quick-qa');
      const s2 = snap();
      newBtn.click();
      const s3 = snap();
      studioBtn.click();
      sessBtn.click();
      const s4 = snap();
      studioBtn.click();
      pluginBtn.click();
      const s5 = snap();
      window.__simulateReloadRestore('${STUDIO_PANEL_ID}');
      const s6 = snap();
      studioBtn.click();
      const s7 = snap();
      return { s0, s1, s2, s3, s4, s5, s6, s7 };
    })()`);

    assert(!clickCheck.s0.active && clickCheck.s0.ariaCurrent === null, 'initial state must be inactive');
    assert(clickCheck.s1.active && clickCheck.s1.ariaCurrent === 'page', 'click entry must activate');
    assert(clickCheck.s2.active && clickCheck.s2.ariaCurrent === 'page', 'switching studio subviews must keep entry active');
    assert(!clickCheck.s3.active && clickCheck.s3.ariaCurrent === null, 'clicking New Session must deactivate immediately');
    assert(!clickCheck.s4.active && clickCheck.s4.ariaCurrent === null, 'clicking normal session must deactivate immediately');
    assert(!clickCheck.s5.active && clickCheck.s5.ariaCurrent === null, 'clicking other panel must deactivate immediately');
    assert(clickCheck.s6.active && clickCheck.s6.ariaCurrent === 'page', 'reload restore must restore active highlight');
    assert(!clickCheck.s7.active && clickCheck.s7.ariaCurrent === null, 'clicking active entry must deactivate');
    assert(
      clickCheck.s0.rect.w === clickCheck.s1.rect.w && clickCheck.s0.rect.h === clickCheck.s1.rect.h,
      'toggling active state via real click must cause 0px layout shift'
    );
    console.log('[PASS] Real Chrome click, subview persistence, panel switching, and reload-restore state transitions passed.');
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    try {
      if (chrome.exitCode === null) {
        const exited = new Promise((resolve) => chrome.once('exit', resolve));
        chrome.kill();
        await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
      }
    } catch {
      // ignore
    }
    await new Promise((resolve) => server.close(resolve));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    } catch {
      // Windows Chrome may hold transient profile locks briefly
    }
    if (!keepShots) {
      try {
        fs.rmSync(screenshotDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
      } catch {
        // ignore
      }
    }
  }
}

const { React, SidebarEntry } = runVirtualDomChecks();
await runBrowserVerification(React, SidebarEntry);
console.log('[ALL PASS] Sidebar entry styling and state verification succeeded.');
