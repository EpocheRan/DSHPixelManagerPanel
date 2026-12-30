import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DRAWER_FILTERS_COLLAPSE_MAX_WIDTH, DRAWER_SEARCH_ICON_MAX_WIDTH } from '../dist/client/task-drawer-layout.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
];

function findBrowser() {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

/**
 * 浏览器端最小 React 运行时。
 * 只实现本仓库客户端组件在真实 DOM 中渲染与交互所需的最小钩子集合：
 * - 保留受控输入框（input）的焦点与光标，避免整树重绘打断真实键入；
 * - 将 React 的 onChange 映射到原生 input 事件；
 * - 在 DOM 替换后恢复焦点，接近真实 React 的节点复用行为。
 */
const MINI_REACT_SOURCE = `
const MiniReact = (() => {
  const Fragment = Symbol('Fragment');
  let roots = [];
  let currentComp = null;
  let hookIdx = 0;
  const compStates = new Map();
  let renderQueued = false;
  let replacingDom = false;

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    queueMicrotask(() => {
      renderQueued = false;
      for (const r of roots) r.render();
    });
  }

  function createElement(type, props, ...children) {
    const flat = [];
    const push = (c) => {
      if (Array.isArray(c)) { for (const x of c) push(x); }
      else if (c !== null && c !== undefined && c !== false && c !== true) flat.push(c);
    };
    push(children);
    return { type, props: { ...(props || {}), children: flat } };
  }

  function ensureState(key) {
    if (!compStates.has(key)) compStates.set(key, { hooks: [], effects: [] });
    return compStates.get(key);
  }

  function useState(init) {
    const st = currentComp;
    const idx = hookIdx++;
    if (idx >= st.hooks.length) st.hooks.push(typeof init === 'function' ? init() : init);
    const set = (next) => {
      const prev = st.hooks[idx];
      const val = typeof next === 'function' ? next(prev) : next;
      if (!Object.is(prev, val)) {
        st.hooks[idx] = val;
        scheduleRender();
      }
    };
    return [st.hooks[idx], set];
  }

  function useRef(init) {
    const st = currentComp;
    const idx = hookIdx++;
    if (idx >= st.hooks.length) st.hooks.push({ current: init });
    return st.hooks[idx];
  }

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true;
    return false;
  }

  function useMemo(factory, deps) {
    const st = currentComp;
    const idx = hookIdx++;
    if (idx >= st.hooks.length || depsChanged(st.hooks[idx].deps, deps)) {
      st.hooks[idx] = { value: factory(), deps };
    }
    return st.hooks[idx].value;
  }

  function useCallback(fn, deps) { return useMemo(() => fn, deps); }

  function useEffect(fn, deps) {
    const st = currentComp;
    const idx = hookIdx++;
    const prev = st.hooks[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      st.hooks[idx] = { deps, cleanup: prev ? prev.cleanup : null, pending: fn };
      st.effects.push(idx);
    }
  }

  function renderNode(vnode, pathKey, activeKeys) {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return document.createTextNode('');
    if (typeof vnode === 'string' || typeof vnode === 'number') return document.createTextNode(String(vnode));
    if (Array.isArray(vnode)) {
      const frag = document.createDocumentFragment();
      vnode.forEach((c, i) => frag.appendChild(renderNode(c, pathKey + '/' + i, activeKeys)));
      return frag;
    }
    if (vnode.type === Fragment) {
      const frag = document.createDocumentFragment();
      (vnode.props.children || []).forEach((c, i) => frag.appendChild(renderNode(c, pathKey + '/f' + i, activeKeys)));
      return frag;
    }
    if (typeof vnode.type === 'function') {
      const key = pathKey + ':' + (vnode.type.name || 'fn') + ':' + (vnode.props.key ?? '');
      activeKeys.add(key);
      const st = ensureState(key);
      const prevComp = currentComp;
      const prevIdx = hookIdx;
      currentComp = st;
      hookIdx = 0;
      const out = vnode.type(vnode.props);
      currentComp = prevComp;
      hookIdx = prevIdx;
      return renderNode(out, key, activeKeys);
    }
    const isSvg = ['svg', 'path', 'rect', 'circle', 'line', 'polyline', 'polygon'].includes(vnode.type);
    const el = isSvg ? document.createElementNS('http://www.w3.org/2000/svg', vnode.type) : document.createElement(vnode.type);
    const props = vnode.props || {};
    for (const [k, v] of Object.entries(props)) {
      if (k === 'children' || k === 'key' || v === undefined || v === null) continue;
      if (k === 'ref') {
        if (typeof v === 'function') v(el);
        else v.current = el;
      } else if (k === 'className') {
        el.setAttribute('class', String(v));
      } else if (k === 'style' && typeof v === 'object') {
        Object.assign(el.style, v);
      } else if (k === 'onChange' && typeof v === 'function') {
        el.addEventListener('input', v);
      } else if (k === 'onBlur' && typeof v === 'function') {
        // 整树重绘会移除正在聚焦的旧节点并触发原生 blur；真实 React 复用节点不会触发，
        // 因此重绘窗口内的 blur 必须忽略，避免受控输入被自己的重绘误判为“失焦”。
        el.addEventListener('blur', (event) => {
          if (!replacingDom) v(event);
        });
      } else if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'value' && ('value' in el)) {
        el.value = String(v);
      } else if (k === 'disabled' && ('disabled' in el)) {
        el.disabled = Boolean(v);
      } else if (isSvg && (k === 'strokeWidth' || k === 'strokeLinecap' || k === 'strokeLinejoin')) {
        el.setAttribute(k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase()), String(v));
      } else {
        el.setAttribute(k, String(v));
      }
    }
    for (let i = 0; i < (props.children || []).length; i++) {
      el.appendChild(renderNode(props.children[i], pathKey + '/' + i, activeKeys));
    }
    if ((vnode.type === 'select' || vnode.type === 'input') && props.value !== undefined && props.value !== null) {
      el.value = String(props.value);
    }
    return el;
  }

  function captureFocus(container) {
    const ae = document.activeElement;
    if (!ae || ae === document.body || !container.contains(ae)) return null;
    const path = [];
    let node = ae;
    while (node && node !== container) {
      const parent = node.parentElement;
      if (!parent) break;
      path.unshift(Array.prototype.indexOf.call(parent.children, node));
      node = parent;
    }
    return {
      tag: ae.tagName,
      path,
      start: typeof ae.selectionStart === 'number' ? ae.selectionStart : null,
      end: typeof ae.selectionEnd === 'number' ? ae.selectionEnd : null
    };
  }

  function restoreFocus(container, info) {
    if (!info) return;
    let el = container;
    for (const index of info.path) {
      el = el.children[index];
      if (!el) return;
    }
    if (info.tag && el.tagName !== info.tag) return;
    try {
      el.focus({ preventScroll: true });
      if (info.start !== null && typeof el.setSelectionRange === 'function') el.setSelectionRange(info.start, info.end);
    } catch {}
  }

  function mount(container, renderFn) {
    const entry = {
      render() {
        const activeKeys = new Set();
        const focus = captureFocus(container);
        const dom = renderNode(renderFn(), 'root:' + container.id, activeKeys);
        replacingDom = true;
        container.innerHTML = '';
        container.appendChild(dom);
        restoreFocus(container, focus);
        replacingDom = false;
        for (const [k, st] of [...compStates.entries()]) {
          if (k.startsWith('root:' + container.id) && !activeKeys.has(k)) {
            for (const h of st.hooks) { if (h && typeof h.cleanup === 'function') h.cleanup(); }
            compStates.delete(k);
          }
        }
        for (const k of activeKeys) {
          const st = compStates.get(k);
          if (!st || st.effects.length === 0) continue;
          const pending = st.effects.splice(0);
          for (const idx of pending) {
            const h = st.hooks[idx];
            if (typeof h.cleanup === 'function') h.cleanup();
            h.cleanup = h.pending() || null;
            h.pending = null;
          }
        }
      }
    };
    roots.push(entry);
    entry.render();
    return entry;
  }

  return { createElement, Fragment, useState, useEffect, useRef, useMemo, useCallback, mount, scheduleRender };
})();
`;

const leader = {
  id: 'pm-a',
  workspaceId: 'ws-a',
  name: 'DSHPixelManagerPanel',
  short: 'DSHPixel',
  accent: '#4e8ef7'
};

const tasks = [
  {
    id: 'task-1',
    pmId: 'pm-a',
    sessionId: 'sess-1',
    title: '修复任务抽屉筛选栏换行',
    status: 'running',
    updatedAt: '2026-12-29T12:00:00.000Z',
    progress: '正在调整工具栏布局',
    subagents: 1
  },
  {
    id: 'task-2',
    pmId: 'pm-a',
    sessionId: 'sess-2',
    title: '排查侧栏闪烁',
    status: 'running',
    updatedAt: '2026-12-29T12:01:00.000Z',
    progress: '复现中',
    subagents: 0
  },
  {
    id: 'task-3',
    pmId: 'pm-a',
    sessionId: 'sess-3',
    title: '验证搜索框动态宽度',
    status: 'running',
    updatedAt: '2026-12-29T12:02:00.000Z',
    progress: '等待验收',
    subagents: 0
  },
  {
    id: 'task-4',
    pmId: 'pm-a',
    sessionId: 'sess-4',
    title: '修复窄屏筛选按钮',
    status: 'error',
    updatedAt: '2026-12-29T12:03:00.000Z',
    errorMsg: '构建失败：布局溢出',
    subagents: 0
  },
  {
    id: 'task-5',
    pmId: 'pm-a',
    sessionId: 'sess-5',
    title: '确认筛选计数同步',
    status: 'confirm',
    updatedAt: '2026-12-29T12:04:00.000Z',
    question: '折叠后是否保留计数？',
    subagents: 0
  },
  {
    id: 'task-6',
    pmId: 'pm-a',
    sessionId: 'sess-6',
    title: '补齐 OpenSpec 场景',
    status: 'done',
    updatedAt: '2026-12-29T12:05:00.000Z',
    progress: '已完成',
    subagents: 0
  }
];

// 3 位计数夹具：全部 120 / 报错 12 / 待确认 8 / 刚完成 5 / 工作中 95。
// 用于验证 660px 折叠阈值在更宽计数文案下仍能给动态搜索留出 ≥150px 且不换行、不横向溢出。
const manyTasks = Array.from({ length: 120 }, (_, index) => {
  const status = index >= 115 ? 'done' : index >= 107 ? 'confirm' : index >= 95 ? 'error' : 'running';
  return {
    id: `many-${index + 1}`,
    pmId: leader.id,
    sessionId: `sess-many-${index + 1}`,
    title: `批量筛选验证任务 ${index + 1}`,
    status,
    updatedAt: '2026-12-29T12:10:00.000Z',
    progress: '批量验证',
    subagents: 0
  };
});

const CASES = [
  { id: 'case-wide', width: 900, label: 'Wide · 900px — 全部 5 项筛选 + 动态搜索（最大 280px）同上行' },
  { id: 'case-default', width: 680, label: 'Default wide · 680px — 1440 窗口默认抽屉宽度，搜索随空间收缩' },
  { id: 'case-medium', width: 560, label: 'Medium · 560px — 筛选折叠为左置「筛选」按钮，搜索保持动态输入' },
  { id: 'case-threshold', width: 370, label: 'Threshold · 370px — 搜索仍为输入框（低于 360px 才收成 icon）' },
  { id: 'case-narrow', width: 340, label: 'Narrow · 340px — 「筛选」按钮 + 搜索 icon，搜索点击后整行浮层展开' },
  { id: 'case-ultra', width: 200, label: 'Ultra narrow · 200px — 仅保图标与选中计数，零横向溢出' },
  {
    id: 'case-counts',
    width: 661,
    label: '3-digit counts · 661px — 全部 120 / 报错 12 / 待确认 8 / 刚完成 5 / 工作中 95'
  },
  { id: 'case-resize', width: 900, label: 'Resize probe · 900px — 动态跨断点验证' }
];

const casesHtml = CASES.map(
  (c) => `
  <div class="case" data-case="${c.id}">
    <div class="case-label">${c.label}</div>
    <div class="stage" id="${c.id}" style="width:${c.width}px"><div class="mount" id="mount-${c.id}"></div></div>
  </div>`
).join('\n');

const appSource = `
import { createTaskDrawer } from '/dist/client/components/TaskDrawer.js';
import { STUDIO_CSS } from '/dist/client/styles.js';
document.getElementById('studio-style').textContent = STUDIO_CSS;

const data = ${JSON.stringify({ leader, tasks, manyTasks, cases: CASES })};
const h = MiniReact.createElement;
const Drawer = createTaskDrawer(MiniReact);
const baseProps = {
  leaders: [data.leader],
  tasks: data.tasks,
  activePmId: data.leader.id,
  onSelectTask: () => {},
  onOpenNativeSession: () => {},
  onMarkRead: () => {},
  onRetryTask: () => {},
  onFocusMergeBranch: () => {}
};

for (const c of data.cases) {
  const host = document.getElementById('mount-' + c.id);
  const props = c.id === 'case-counts' ? { ...baseProps, tasks: data.manyTasks } : baseProps;
  MiniReact.mount(host, () => h(Drawer, props));
  const head = host.querySelector('.pm-studio-drawer-head');
  if (head) head.click();
}
await new Promise((r) => setTimeout(r, 80));

const norm = (value) => String(value == null ? '' : value).replace(/\\s+/g, ' ').trim();
const emojiRe = /[\\u{1F300}-\\u{1FAFF}\\u{2600}-\\u{27BF}]/u;
const vis = (el) => Boolean(el) && getComputedStyle(el).display !== 'none' && el.getClientRects().length > 0;

function el(caseId, selector) {
  return document.querySelector('#' + caseId + ' ' + selector);
}
function all(caseId, selector) {
  return [...document.querySelectorAll('#' + caseId + ' ' + selector)];
}
function centerY(rect) {
  return (rect.top + rect.bottom) / 2;
}

window.__T = {
  norm,
  el,
  all,
  click(caseId, selector) {
    const node = el(caseId, selector);
    if (!node) throw new Error('Missing click target: ' + caseId + ' ' + selector);
    node.click();
    return true;
  },
  clickOption(caseId, label) {
    const options = all(caseId, '.pm-studio-filter-option');
    const target = options.find((node) => norm(node.querySelector('.pm-studio-filter-option-label')?.textContent) === label);
    if (!target) throw new Error('Missing filter option: ' + label + ' in ' + caseId);
    target.click();
    return true;
  },
  focus(caseId, selector) {
    const node = el(caseId, selector);
    if (!node) throw new Error('Missing focus target: ' + caseId + ' ' + selector);
    node.focus();
    return document.activeElement === node;
  },
  blur(caseId, selector) {
    const node = el(caseId, selector);
    if (!node) throw new Error('Missing blur target: ' + caseId + ' ' + selector);
    node.blur();
    return document.activeElement !== node;
  },
  setWidth(caseId, width) {
    const stage = document.getElementById(caseId);
    stage.style.width = width + 'px';
    return width;
  },
  rowIds(caseId) {
    return all(caseId, '.pm-studio-task-row').map((node) => node.getAttribute('data-task-id'));
  },
  menuOptions(caseId) {
    return all(caseId, '.pm-studio-filter-option').map((node) => ({
      label: norm(node.querySelector('.pm-studio-filter-option-label')?.textContent),
      count: norm(node.querySelector('.pm-studio-st-cnt')?.textContent),
      checked: node.getAttribute('aria-checked'),
      tabIndex: node.getAttribute('tabindex'),
      active: node.classList.contains('active'),
      role: node.getAttribute('role'),
      visible: vis(node),
      hasSvg: Boolean(node.querySelector('svg[aria-hidden="true"]')),
      countColor: (() => {
        const count = node.querySelector('.pm-studio-st-cnt');
        return count ? getComputedStyle(count).color : null;
      })(),
      rect: (() => {
        const r = node.getBoundingClientRect();
        return { left: r.left, right: r.right, width: r.width };
      })()
    }));
  },
  activeInfo() {
    const ae = document.activeElement;
    if (!ae || ae === document.body) return null;
    return {
      tag: ae.tagName,
      cls: ae.getAttribute('class') || '',
      text: norm(ae.textContent),
      ariaLabel: ae.getAttribute('aria-label'),
      id: ae.id || null,
      role: ae.getAttribute('role')
    };
  },
  measure(caseId) {
    const stage = document.getElementById(caseId);
    const stageRect = stage.getBoundingClientRect();
    const drawer = el(caseId, '.pm-studio-drawer');
    const toolbar = el(caseId, '.pm-studio-drawer-toolbar');
    const tabs = all(caseId, '.pm-studio-st-tab');
    const toggle = el(caseId, '.pm-studio-filter-toggle');
    const search = el(caseId, '.pm-studio-search');
    const icon = el(caseId, '.pm-studio-search-icon');
    const menu = el(caseId, '.pm-studio-filter-menu');
    const input = el(caseId, '.pm-studio-search input');
    const clear = el(caseId, '.pm-studio-search-clear');
    const toggleChip = el(caseId, '.pm-studio-filter-toggle-chip');
    const toggleLabel = el(caseId, '.pm-studio-filter-toggle-label');
    const toggleChipName = el(caseId, '.pm-studio-filter-toggle-chip-name');
    const toolbarRect = toolbar.getBoundingClientRect();
    const searchRect = search.getBoundingClientRect();
    const iconRect = icon.getBoundingClientRect();
    const toggleRect = toggle.getBoundingClientRect();
    const tabsVisible = tabs.some(vis);
    const toggleVisible = vis(toggle);
    const searchVisible = vis(search);
    const iconVisible = vis(icon);
    const overlay = searchVisible && getComputedStyle(search).position === 'absolute';
    const leftControl = toggleVisible ? toggleRect : (tabsVisible ? tabs[0].getBoundingClientRect() : null);
    const rightControl = searchVisible ? searchRect : (iconVisible ? iconRect : null);
    const activeTab = tabs.find((node) => node.classList.contains('active'));
    const svgs = [...toolbar.querySelectorAll('svg')];
    const drawerRect = drawer.getBoundingClientRect();
    const menuRect = menu ? menu.getBoundingClientRect() : null;
    const rowIds = all(caseId, '.pm-studio-task-row').map((node) => node.getAttribute('data-task-id'));
    const empty = el(caseId, '.pm-studio-drawer-empty');
    const activeInfo = (() => {
      const ae = document.activeElement;
      if (!ae || ae === document.body) return null;
      return {
        tag: ae.tagName,
        cls: ae.getAttribute('class') || '',
        text: norm(ae.textContent),
        ariaLabel: ae.getAttribute('aria-label'),
        id: ae.id || null,
        role: ae.getAttribute('role')
      };
    })();

    return {
      caseId,
      width: Math.round(stageRect.width),
      stageTop: stageRect.top,
      stageBottom: stageRect.bottom,
      drawerWidth: Math.round(drawerRect.width),
      drawerHeight: Math.round(drawerRect.height),
      toolbarHeight: Math.round(toolbarRect.height * 10) / 10,
      toolbarTop: toolbarRect.top,
      toolbarLeft: toolbarRect.left,
      toolbarRight: toolbarRect.right,
      toolbarScroll: toolbar.scrollWidth,
      toolbarClient: toolbar.clientWidth,
      toolbarOverflow: toolbar.scrollWidth - toolbar.clientWidth,
      drawerOverflow: drawer.scrollWidth - drawer.clientWidth,
      tabsVisible,
      visibleTabCount: tabs.filter(vis).length,
      tabs: tabs.map((node) => ({
        text: norm(node.textContent),
        active: node.classList.contains('active'),
        pressed: node.getAttribute('aria-pressed'),
        visible: vis(node)
      })),
      activeTabText: activeTab ? norm(activeTab.textContent) : null,
      toggleVisible,
      toggleWidth: Math.round(toggleRect.width * 10) / 10,
      toggleText: norm(toggle.textContent),
      toggleAria: toggle.getAttribute('aria-label'),
      toggleTitle: toggle.getAttribute('title'),
      toggleExpanded: toggle.getAttribute('aria-expanded'),
      toggleHasPopup: toggle.getAttribute('aria-haspopup'),
      toggleControls: toggle.getAttribute('aria-controls'),
      toggleOpen: toggle.classList.contains('open'),
      toggleActive: toggle.classList.contains('active'),
      toggleChipVisible: Boolean(toggleChip) && vis(toggleChip),
      toggleChipText: toggleChip ? norm(toggleChip.textContent) : null,
      toggleLabelVisible: Boolean(toggleLabel) && vis(toggleLabel),
      toggleChipNameVisible: Boolean(toggleChipName) && vis(toggleChipName),
      searchVisible,
      searchWidth: Math.round(searchRect.width * 10) / 10,
      searchPosition: getComputedStyle(search).position,
      searchLeft: searchRect.left,
      searchRight: searchRect.right,
      searchTop: searchRect.top,
      searchBottom: searchRect.bottom,
      overlay,
      searchAria: input.getAttribute('aria-label'),
      searchPlaceholder: input.getAttribute('placeholder'),
      searchRole: search.getAttribute('role'),
      inputValue: input.value,
      clearVisible: vis(clear),
      clearAria: clear ? clear.getAttribute('aria-label') : null,
      clearTitle: clear ? clear.getAttribute('title') : null,
      iconVisible,
      iconWidth: Math.round(iconRect.width * 10) / 10,
      iconAria: icon.getAttribute('aria-label'),
      iconTitle: icon.getAttribute('title'),
      iconExpanded: icon.getAttribute('aria-expanded'),
      iconControls: icon.getAttribute('aria-controls'),
      iconActive: icon.classList.contains('active'),
      iconDotVisible: vis(el(caseId, '.pm-studio-search-icon-dot')),
      menuVisible: vis(menu),
      menuOpenUp: Boolean(menu) && menu.classList.contains('open-up'),
      menuRole: menu ? menu.getAttribute('role') : null,
      menuAria: menu ? menu.getAttribute('aria-label') : null,
      menuRect: menuRect
        ? {
            left: menuRect.left,
            right: menuRect.right,
            top: menuRect.top,
            bottom: menuRect.bottom,
            width: menuRect.width,
            height: menuRect.height
          }
        : null,
      menuWithinStage: menuRect
        ? menuRect.left >= stageRect.left - 0.5 &&
          menuRect.right <= stageRect.right + 0.5 &&
          menuRect.top >= stageRect.top - 0.5 &&
          menuRect.bottom <= stageRect.bottom + 0.5
        : null,
      options: window.__T.menuOptions(caseId),
      leftControl: leftControl
        ? { left: leftControl.left, right: leftControl.right, top: leftControl.top, bottom: leftControl.bottom, width: leftControl.width }
        : null,
      rightControl: rightControl
        ? { left: rightControl.left, right: rightControl.right, top: rightControl.top, bottom: rightControl.bottom, width: rightControl.width }
        : null,
      sameRow: leftControl && rightControl ? Math.abs(centerY(leftControl) - centerY(rightControl)) <= 2 : null,
      overlap: leftControl && rightControl ? leftControl.right > rightControl.left + 0.5 : null,
      leftAtLeft: leftControl ? Math.abs(leftControl.left - (toolbarRect.left + 14)) <= 1.5 : null,
      rightAtRight: rightControl ? Math.abs(rightControl.right - (toolbarRect.right - 14)) <= 1.5 : null,
      searchInsideToolbar: searchVisible
        ? searchRect.left >= toolbarRect.left + 7 &&
          searchRect.right <= toolbarRect.right - 7 &&
          searchRect.top >= toolbarRect.top &&
          searchRect.bottom <= toolbarRect.bottom
        : null,
      iconInsideToolbar: iconVisible
        ? iconRect.left >= toolbarRect.left + 13 &&
          iconRect.right <= toolbarRect.right - 13 &&
          iconRect.top >= toolbarRect.top &&
          iconRect.bottom <= toolbarRect.bottom
        : null,
      rowIds,
      rowCount: rowIds.length,
      emptyText: empty ? norm(empty.textContent) : null,
      activeInfo,
      dataSearchOpen: toolbar.getAttribute('data-search-open'),
      svgCount: svgs.length,
      allSvgHidden: svgs.every((node) => node.getAttribute('aria-hidden') === 'true'),
      imgCount: toolbar.querySelectorAll('img, image, [src], [href]').length,
      emoji: emojiRe.test(toolbar.innerText || '')
    };
  }
};

window.__READY__ = true;
`;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>TaskDrawer Filter/Search Responsive Regression</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 16px;
    background: #0d0f13;
    color: #ececec;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  }
  .case { margin-bottom: 14px; }
  .case-label { font-size: 11px; color: #9ca3af; margin-bottom: 4px; line-height: 16px; }
  .stage {
    position: relative;
    height: 320px;
    background: #141418;
    outline: 1px solid #262630;
  }
  .mount { position: static; }
  #studio-style { display: none; }
</style>
</head>
<body>
${casesHtml}
<style id="studio-style"></style>
<script type="module">
${MINI_REACT_SOURCE}
${appSource}
</script>
</body>
</html>`;

const screenshotArgIndex = process.argv.indexOf('--screenshot-dir');
const screenshotDir = screenshotArgIndex >= 0 ? process.argv[screenshotArgIndex + 1] : null;

async function main() {
  const browserBin = findBrowser();
  assert(browserBin, 'No Chrome/Edge executable found for the real-browser TaskDrawer layout test');

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (url.pathname.startsWith('/dist/')) {
      const file = path.join(ROOT, url.pathname.replace(/^\//, ''));
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(fs.readFileSync(file));
        return;
      }
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const debugPort = 19600 + Math.floor(Math.random() * 300);
  const chrome = spawn(
    browserBin,
    ['--headless=new', '--disable-gpu', '--no-sandbox', `--remote-debugging-port=${debugPort}`, '--window-size=1000,2800', 'about:blank'],
    { stdio: 'ignore' }
  );

  let ws = null;
  try {
    let wsUrl = null;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        const pages = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        const page = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
        if (page) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // waiting for CDP endpoint
      }
    }
    assert(wsUrl, 'Failed to connect to headless Chrome CDP endpoint');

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
      const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) {
        throw new Error(`Page evaluation failed: ${JSON.stringify(res.exceptionDetails)}`);
      }
      return res.result?.value;
    };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const flush = async () => {
      await evalJs(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0))))`);
      await sleep(20);
    };
    const T = async (expression) => evalJs(`window.__T.${expression}`);
    const measure = (caseId) => evalJs(`window.__T.measure(${JSON.stringify(caseId)})`);

    const activeInfo = () => evalJs(`window.__T.activeInfo()`);

    const pressKey = async (key, modifiers = 0) => {
      const meta = {
        Enter: { code: 'Enter', vk: 13 },
        Escape: { code: 'Escape', vk: 27 },
        ArrowDown: { code: 'ArrowDown', vk: 40 },
        ArrowUp: { code: 'ArrowUp', vk: 38 },
        Home: { code: 'Home', vk: 36 },
        End: { code: 'End', vk: 35 },
        Tab: { code: 'Tab', vk: 9 }
      }[key];
      assert(meta, `Unknown key ${key}`);
      await send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key,
        code: meta.code,
        windowsVirtualKeyCode: meta.vk,
        nativeVirtualKeyCode: meta.vk,
        modifiers,
        ...(key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {})
      });
      await send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code: meta.code,
        windowsVirtualKeyCode: meta.vk,
        nativeVirtualKeyCode: meta.vk,
        modifiers
      });
      await flush();
    };

    const insertText = async (text) => {
      await send('Input.insertText', { text });
      await flush();
    };

    const realClick = async (selector) => {
      const point = await evalJs(
        `(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) return null; const r = node.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`
      );
      assert(point, `Missing real click target: ${selector}`);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
      await flush();
    };

    // 点击元素内部指定偏移（用于验证点击搜索框图标/内边距不收起浮层）。
    const realClickAt = async (selector, offsetX) => {
      const point = await evalJs(
        `(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) return null; const r = node.getBoundingClientRect(); return { x: r.left + ${offsetX}, y: r.top + r.height / 2 }; })()`
      );
      assert(point, `Missing real click target: ${selector}`);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
      await flush();
    };

    const captureCase = async (caseId, fileName, pauseMs = 180) => {
      if (!screenshotDir) return;
      await sleep(pauseMs);
      const clip = await evalJs(
        `(() => { const stage = document.getElementById(${JSON.stringify(caseId)}); const box = stage.parentElement.getBoundingClientRect(); return { x: box.left + window.scrollX, y: box.top + window.scrollY, width: box.width, height: box.height }; })()`
      );
      const shot = await send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false,
        clip: { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1 }
      });
      fs.mkdirSync(screenshotDir, { recursive: true });
      fs.writeFileSync(path.join(screenshotDir, fileName), Buffer.from(shot.data, 'base64'));
      console.log(`[SCREENSHOT] ${fileName} (${Math.round(clip.width)}x${Math.round(clip.height)} CSS px)`);
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1000,
      height: 3200,
      deviceScaleFactor: 1.5,
      mobile: false
    });
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/` });

    let ready = false;
    for (let i = 0; i < 80; i++) {
      await sleep(100);
      ready = await evalJs('Boolean(window.__READY__)');
      if (ready) break;
    }
    assert(ready, 'TaskDrawer harness page did not become ready');

    const assertLayout = (m, context, options = {}) => {
      const where = `${context} [${m.caseId} @ ${m.width}px]`;
      assert(Math.abs(m.toolbarHeight - 41) <= 1.5, `${where}: toolbar must stay single-row (height ${m.toolbarHeight}px)`);
      assert(m.toolbarOverflow <= 1, `${where}: toolbar horizontal overflow ${m.toolbarOverflow}px`);
      // 抽屉头部的作用域胶囊在 <320px 时超出抽屉属于既有行为（不在本次工具栏范围）；
      // 工具栏本身在任何宽度下都不得横向溢出。
      if (m.width >= 320) {
        assert(m.drawerOverflow <= 1, `${where}: drawer horizontal overflow ${m.drawerOverflow}px`);
      }
      assert(m.sameRow === true, `${where}: filter control and search control are not on the same row`);
      assert(!m.emoji, `${where}: emoji leaked into toolbar`);
      assert(m.imgCount === 0, `${where}: external image/link resource leaked into toolbar`);
      assert(m.svgCount > 0 && m.allSvgHidden, `${where}: toolbar icons must be aria-hidden SVG`);
      if (!options.overlay) {
        assert(m.leftControl && m.rightControl, `${where}: missing left or right control`);
        assert(!m.overlap, `${where}: filter control overlaps search control`);
        assert(m.leftAtLeft === true, `${where}: filter control must be left-aligned with 14px inset`);
        assert(m.rightAtRight === true, `${where}: search control must be right-aligned with 14px inset`);
      } else {
        assert(m.overlay === true, `${where}: expected full-row search overlay`);
        assert(m.searchInsideToolbar === true, `${where}: search overlay escaped the toolbar`);
        assert(m.dataSearchOpen === 'true', `${where}: toolbar data-search-open must be true while overlay is open`);
      }
      if (m.searchVisible && !m.overlay) {
        assert(m.searchWidth >= 150 - 1 && m.searchWidth <= 280 + 1, `${where}: dynamic search width ${m.searchWidth}px out of [150, 280]`);
        assert(m.searchInsideToolbar === true, `${where}: inline search escaped the toolbar`);
        assert(m.searchPosition === 'static', `${where}: inline search must not be positioned`);
        assert(m.searchRole === 'search', `${where}: search shell must keep role=search`);
        assert(m.searchAria === '搜索任务或项目', `${where}: search input aria-label mismatch`);
        assert(m.searchPlaceholder === '搜索任务或项目...', `${where}: search placeholder mismatch`);
      }
      if (m.iconVisible) {
        assert(m.iconInsideToolbar === true, `${where}: search icon escaped the toolbar`);
        assert(Boolean(m.iconAria && m.iconTitle), `${where}: search icon must expose aria-label and title`);
        assert(m.iconWidth >= 26 && m.iconWidth <= 30, `${where}: search icon width ${m.iconWidth}px`);
      }
    };

    const assertCounts = (m, context) => {
      const expected = ['全部6', '报错1', '待确认1', '刚完成1', '工作中3'];
      if (m.tabsVisible) {
        const visibleTexts = m.tabs.filter((tab) => tab.visible).map((tab) => tab.text);
        assert(JSON.stringify(visibleTexts) === JSON.stringify(expected), `${context}: visible filter tab counts changed: ${JSON.stringify(visibleTexts)}`);
      }
      assert(m.toggleAria !== null, `${context}: filter toggle must always expose aria-label`);
    };

    // ---------- 0. Initial responsive matrix ----------
    const initialCaseIds = ['case-wide', 'case-default', 'case-medium', 'case-threshold', 'case-narrow', 'case-ultra'];
    const initial = {};
    for (const id of initialCaseIds) initial[id] = await measure(id);
    const countsInitial = await measure('case-counts');

    assert(initial['case-wide'].visibleTabCount === 5 && !initial['case-wide'].toggleVisible, 'wide: all 5 tabs must be visible and toggle hidden');
    assert(initial['case-wide'].searchVisible && !initial['case-wide'].iconVisible, 'wide: dynamic search input must be visible, icon hidden');
    assert(Math.abs(initial['case-wide'].searchWidth - 280) <= 1, `wide: search must hit its 280px max, got ${initial['case-wide'].searchWidth}`);
    assert(initial['case-wide'].drawerHeight === 250, `wide: drawer height memory default changed (${initial['case-wide'].drawerHeight})`);

    assert(initial['case-default'].visibleTabCount === 5 && !initial['case-default'].toggleVisible, 'default 680: all 5 tabs must stay inline');
    assert(initial['case-default'].searchVisible, 'default 680: search input must stay inline');
    assert(initial['case-default'].searchWidth < 280, `default 680: search must shrink dynamically below max, got ${initial['case-default'].searchWidth}`);
    assert(initial['case-default'].searchWidth >= 240, `default 680: search should keep comfortable width, got ${initial['case-default'].searchWidth}`);

    assert(initial['case-medium'].toggleVisible && initial['case-medium'].visibleTabCount === 0, 'medium 560: filters must collapse into 筛选 button');
    assert(initial['case-medium'].searchVisible && !initial['case-medium'].iconVisible, 'medium 560: search must stay as dynamic input');
    assert(initial['case-medium'].toggleText === '筛选', `medium 560: toggle label mismatch: ${initial['case-medium'].toggleText}`);

    assert(initial['case-threshold'].toggleVisible && initial['case-threshold'].searchVisible, 'threshold 370: expected 筛选 button + inline search input');
    assert(initial['case-threshold'].searchWidth < 280 && initial['case-threshold'].searchWidth >= 260, `threshold 370: search should be dynamic and near max, got ${initial['case-threshold'].searchWidth}`);
    assert(!initial['case-threshold'].iconVisible, 'threshold 370: search icon must stay hidden above 360px');

    assert(initial['case-narrow'].toggleVisible && initial['case-narrow'].iconVisible, 'narrow 340: expected 筛选 button + search icon');
    assert(!initial['case-narrow'].searchVisible, 'narrow 340: search input must remain hidden until icon is activated');
    assert(!initial['case-narrow'].overlay, 'narrow 340: search overlay must start closed');
    assert(initial['case-narrow'].iconAria === '搜索任务或项目', `narrow 340: icon aria-label mismatch: ${initial['case-narrow'].iconAria}`);
    assert(initial['case-narrow'].iconTitle === '搜索任务或项目', `narrow 340: icon title mismatch: ${initial['case-narrow'].iconTitle}`);
    assert(initial['case-narrow'].iconExpanded === 'false', 'narrow 340: search icon aria-expanded must start false');
    assert(initial['case-narrow'].iconControls === 'pm-studio-task-search-input', 'narrow 340: search icon aria-controls must point at the search input');

    assert(initial['case-ultra'].toggleVisible && initial['case-ultra'].iconVisible, 'ultra 200: expected 筛选 button + search icon');
    assert(initial['case-ultra'].toggleLabelVisible === false, 'ultra 200: toggle label text should collapse to icons only');

    for (const id of initialCaseIds) {
      const m = initial[id];
      assertLayout(m, 'initial');
      assertCounts(m, `initial ${id}`);
      assert(m.rowCount === 6, `${id}: expected 6 rows, got ${m.rowCount}`);
      assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-1', 'task-2', 'task-3', 'task-4', 'task-5', 'task-6']), `${id}: initial rows changed`);
      assert(!m.clearVisible, `${id}: clear button must be hidden without a query`);
      assert(m.activeInfo === null, `${id}: no control should be focused initially`);
      assert(m.toggleTitle === '筛选', `${id}: toggle title must start as 筛选, got ${m.toggleTitle}`);
      assert(m.toggleAria === (m.toggleChipVisible ? `筛选（当前：全部，6 项）` : '筛选') || m.toggleVisible === false, `${id}: unexpected initial toggle aria-label ${m.toggleAria}`);
    }

    // 3 位计数夹具：661px 仍应完整内联 5 项筛选与动态搜索、无换行、无横向溢出。
    assert(
      countsInitial.visibleTabCount === 5 && countsInitial.tabsVisible && !countsInitial.toggleVisible,
      '3-digit counts: 661px must stay in the inline wide layout'
    );
    assert(
      JSON.stringify(countsInitial.tabs.filter((tab) => tab.visible).map((tab) => tab.text)) ===
        JSON.stringify(['全部120', '报错12', '待确认8', '刚完成5', '工作中95']),
      `3-digit counts: visible tab counts mismatch: ${JSON.stringify(countsInitial.tabs)}`
    );
    assert(countsInitial.searchVisible && countsInitial.searchWidth >= 150, `3-digit counts: 661px search must keep >=150px, got ${countsInitial.searchWidth}`);
    assert(
      countsInitial.rowCount === 120 && countsInitial.rowIds.includes('many-1') && countsInitial.rowIds.includes('many-120'),
      `3-digit counts: expected 120 many-task rows (rows=${countsInitial.rowCount} first=${countsInitial.rowIds[0]} last=${countsInitial.rowIds[countsInitial.rowIds.length - 1]})`
    );
    assertLayout(countsInitial, '3-digit counts at 661px');
    console.log('[PASS] 1. Initial responsive matrix: wide / default / compact / threshold / icon / ultra layouts verified.');

    await captureCase('case-wide', 'task-drawer-toolbar-wide-900.png');
    await captureCase('case-default', 'task-drawer-toolbar-default-680.png');
    await captureCase('case-medium', 'task-drawer-toolbar-medium-560.png');
    await captureCase('case-narrow', 'task-drawer-toolbar-narrow-340-icon.png');
    await captureCase('case-ultra', 'task-drawer-toolbar-ultra-200.png');
    if (screenshotDir) {
      await sleep(120);
      const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      fs.mkdirSync(screenshotDir, { recursive: true });
      fs.writeFileSync(path.join(screenshotDir, 'task-drawer-toolbar-matrix.png'), Buffer.from(shot.data, 'base64'));
      console.log('[SCREENSHOT] task-drawer-toolbar-matrix.png (full matrix)');
    }

    // 3 位计数夹具跨断点：661（内联）→ 660（折叠）→ 680 / 900（内联），全程不换行、不横向溢出。
    const countsResize = async (width) => {
      await T(`setWidth('case-counts', ${width})`);
      await flush();
      await sleep(55);
      return measure('case-counts');
    };
    let countsCase = await countsResize(660);
    assert(countsCase.toggleVisible && !countsCase.tabsVisible, '3-digit counts 660: filters must collapse at the breakpoint');
    assert(countsCase.searchVisible && countsCase.searchWidth === 280, `3-digit counts 660: search must expand to 280px, got ${countsCase.searchWidth}`);
    assert(countsCase.rowCount === 120, '3-digit counts 660: rows must stay intact');
    assertLayout(countsCase, '3-digit counts 660 compact');
    countsCase = await countsResize(680);
    assert(countsCase.tabsVisible && countsCase.searchVisible, '3-digit counts 680: full tabs expected');
    assert(countsCase.searchWidth >= 150, `3-digit counts 680: search must stay >=150px, got ${countsCase.searchWidth}`);
    assertLayout(countsCase, '3-digit counts 680');
    countsCase = await countsResize(900);
    assert(Math.abs(countsCase.searchWidth - 280) <= 1, `3-digit counts 900: search must hit 280px max, got ${countsCase.searchWidth}`);
    assertLayout(countsCase, '3-digit counts 900');
    console.log('[PASS] 1b. 3-digit filter counts (120/12/8/5/95): inline at 661/680/900, compact at 660, zero overflow.');

    // ---------- 2. Narrow: 筛选按钮 keyboard / expand / select / feedback / counts / state ----------
    await T(`focus('case-narrow', '.pm-studio-filter-toggle')`);
    await flush();
    assert((await activeInfo())?.cls.includes('pm-studio-filter-toggle'), 'narrow: 筛选 button must be focusable');
    await pressKey('Enter');
    await sleep(170);
    let m = await measure('case-narrow');
    assert(m.menuVisible && m.menuRole === 'menu' && m.menuAria === '按状态筛选', 'narrow: Enter on 筛选 button must open the filter menu');
    assert(m.toggleExpanded === 'true' && m.toggleOpen === true, 'narrow: open menu must expose aria-expanded=true and open style');
    assert(m.toggleHasPopup === 'menu' && m.toggleControls === 'pm-studio-filter-menu', 'narrow: 筛选 button must expose aria-haspopup=menu and aria-controls');
    assert(
      m.options.length === 5 &&
        m.options.every((o) => o.role === 'menuitemradio' && o.visible && o.checked !== null) &&
        m.options.slice(1).every((o) => o.hasSvg),
      'narrow: filter menu must expose 5 visible menuitemradio options with 4 status SVG icons'
    );
    assert(m.options[0].hasSvg, 'narrow: checked 全部 must render its check SVG');
    assert(
      m.options[0].countColor === 'rgb(155, 155, 168)' && m.options[1].countColor === 'rgb(104, 104, 118)',
      `narrow: active option count must use the readable active color, got active=${m.options[0].countColor} inactive=${m.options[1].countColor}`
    );
    assert(JSON.stringify(m.options.map((o) => `${o.label}${o.count}`)) === JSON.stringify(['全部6', '报错1', '待确认1', '刚完成1', '工作中3']), `narrow: filter menu counts changed: ${JSON.stringify(m.options)}`);
    assert(m.options[0].checked === 'true' && m.options[0].tabIndex === '0', 'narrow: 全部 must be the checked roving item initially');
    assert(m.options.slice(1).every((o) => o.checked === 'false' && o.tabIndex === '-1'), 'narrow: non-active options must keep aria-checked=false and tabindex=-1');
    assert(
      m.menuWithinStage === true,
      `narrow: filter menu must stay inside the drawer stage, menu=${JSON.stringify(m.menuRect)} stage=${m.stageTop}..${m.stageBottom}`
    );
    assert(m.menuRect && m.menuRect.width >= 150, `narrow: filter menu must keep a comfortable width, got ${JSON.stringify(m.menuRect)}`);
    assert(
      m.options.every((o) => o.rect.left >= m.menuRect.left - 0.5 && o.rect.right <= m.menuRect.right + 0.5),
      `narrow: filter options must stay inside the menu, menu=${JSON.stringify(m.menuRect)} options=${JSON.stringify(m.options.map((o) => o.rect))}`
    );
    assert(m.activeInfo?.cls.includes('pm-studio-filter-option') && m.activeInfo.text.startsWith('全部'), `narrow: opening menu must focus active option, got ${JSON.stringify(m.activeInfo)}`);
    assertLayout(m, 'narrow menu open');
    await captureCase('case-narrow', 'task-drawer-toolbar-narrow-filter-menu.png');

    await pressKey('ArrowDown');
    assert((await activeInfo())?.text.startsWith('报错'), `narrow: ArrowDown must move focus to 报错, got ${JSON.stringify(await activeInfo())}`);
    await pressKey('ArrowUp');
    assert((await activeInfo())?.text.startsWith('全部'), 'narrow: ArrowUp must move focus back to 全部');
    await pressKey('ArrowDown');
    assert((await activeInfo())?.text.startsWith('报错'), 'narrow: second ArrowDown must move focus to 报错');
    await pressKey('End');
    assert((await activeInfo())?.text.startsWith('工作中'), 'narrow: End must focus last option');
    await pressKey('Home');
    assert((await activeInfo())?.text.startsWith('全部'), 'narrow: Home must focus first option');
    await pressKey('Escape');
    m = await measure('case-narrow');
    assert(!m.menuVisible, 'narrow: Escape must close the filter menu');
    assert(m.toggleExpanded === 'false' && m.toggleOpen === false, 'narrow: closed menu must reset aria-expanded and open style');
    assert(m.activeInfo?.cls.includes('pm-studio-filter-toggle'), `narrow: Escape must return focus to 筛选 button, got ${JSON.stringify(m.activeInfo)}`);

    // Real mouse click on the toggle must open, then a second click on the same toggle must close (no “close-then-reopen” race).
    await realClick('#case-narrow .pm-studio-filter-toggle');
    await sleep(170);
    m = await measure('case-narrow');
    assert(m.menuVisible && m.activeInfo?.cls.includes('pm-studio-filter-option'), 'narrow: real click on 筛选 must open menu and focus active option');
    await realClick('#case-narrow .pm-studio-filter-toggle');
    await sleep(80);
    m = await measure('case-narrow');
    assert(!m.menuVisible, 'narrow: second real click on 筛选 must close the menu');
    assert(m.toggleExpanded === 'false', 'narrow: toggling menu closed by button must reset aria-expanded');
    assert(m.activeInfo?.cls.includes('pm-studio-filter-toggle'), `narrow: closing via toggle must keep focus on 筛选 button, got ${JSON.stringify(m.activeInfo)}`);

    // Real pointer path: open via mouse, then click the 报错 option with the real mouse.
    // The blur from the previously focused option must not close the menu before the click lands.
    await realClick('#case-narrow .pm-studio-filter-toggle');
    await sleep(170);
    await realClick('#case-narrow .pm-studio-filter-option:nth-child(2)');
    await sleep(80);
    m = await measure('case-narrow');
    assert(!m.menuVisible, 'narrow: selecting a filter must close the menu');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-4']), `narrow: 报错 filter must keep only error task, got ${JSON.stringify(m.rowIds)}`);
    assert(m.toggleVisible && m.toggleActive && m.toggleChipVisible, 'narrow: collapsed filter button must show active feedback');
    assert(m.toggleChipText === '报错1', `narrow: active feedback must expose 报错 + count, got ${m.toggleChipText}`);
    assert(m.toggleAria === '筛选（当前：报错，1 项）', `narrow: active toggle aria-label mismatch: ${m.toggleAria}`);
    assert(m.activeTabText === '报错1' && m.tabs.find((t) => t.text === '报错1')?.pressed === 'true', 'narrow: hidden tabs must keep the same filter state/counts');
    assert(m.activeInfo?.cls.includes('pm-studio-filter-toggle'), `narrow: selecting an option must return focus to 筛选 button, got ${JSON.stringify(m.activeInfo)}`);
    assertLayout(m, 'narrow filter active');
    await captureCase('case-narrow', 'task-drawer-toolbar-narrow-filter-active.png');
    assertCounts(m, 'narrow filter active');

    // Reopen: selected option is checked, counts survive; close with Escape.
    await T(`click('case-narrow', '.pm-studio-filter-toggle')`);
    await flush();
    m = await measure('case-narrow');
    assert(m.menuVisible, 'narrow: reopening menu must work');
    const errorOption = m.options.find((o) => o.label === '报错');
    assert(errorOption?.checked === 'true' && errorOption.active === true && errorOption.tabIndex === '0', 'narrow: reopened menu must reflect 报错 as active');
    assert(m.options.find((o) => o.label === '全部')?.checked === 'false', 'narrow: 全部 must no longer be checked');
    assert(m.options.find((o) => o.label === '报错')?.count === '1', 'narrow: 报错 count must survive collapse/expand');
    assert(m.activeInfo?.text.startsWith('报错'), 'narrow: reopened menu must focus the active option');
    // Shift+Tab 回到「筛选」按钮：菜单保持打开；此时 Escape 仍必须关闭菜单并把焦点留在按钮。
    await pressKey('Tab', 8);
    m = await measure('case-narrow');
    assert(m.menuVisible, 'narrow: Shift+Tab to the toggle must keep the menu open');
    assert(m.activeInfo?.cls.includes('pm-studio-filter-toggle'), `narrow: Shift+Tab must land on 筛选 button, got ${JSON.stringify(m.activeInfo)}`);
    await pressKey('Escape');
    m = await measure('case-narrow');
    assert(!m.menuVisible, 'narrow: Escape on 筛选 button must close an open menu');
    assert(m.toggleExpanded === 'false' && m.activeInfo?.cls.includes('pm-studio-filter-toggle'), 'narrow: Escape from toggle must close and keep focus on the toggle');
    await flush();

    // Tabbing out of the filter menu (focus leaves the filter region) must close it automatically.
    await realClick('#case-narrow .pm-studio-filter-toggle');
    await sleep(170);
    await pressKey('Tab');
    m = await measure('case-narrow');
    assert(!m.menuVisible, 'narrow: focus leaving the filter region must close the menu');
    // 说明：本 harness 整树重绘会替换获得焦点的搜索 icon 节点，焦点目标可能落回 body；
    // 这里只锁定菜单已关闭且焦点不再停留在已关闭的菜单项上（真实 React 复用节点，焦点会落到搜索 icon）。
    assert(!m.activeInfo || !m.activeInfo.cls.includes('pm-studio-filter-option'), 'narrow: focus must not remain inside the closed filter menu');
    assert(m.toggleActive && m.toggleChipVisible, 'narrow: focus-out close must keep the active filter feedback');

    // Outside click closes the menu without losing the active filter.
    await realClick('#case-narrow .pm-studio-filter-toggle');
    await sleep(170);
    await realClickAt('#case-narrow .pm-studio-drawer-col-head', 300);
    await sleep(80);
    m = await measure('case-narrow');
    assert(!m.menuVisible, 'narrow: outside mousedown must close the filter menu');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-4']), 'narrow: outside click must not lose the active filter');
    assert(m.toggleActive && m.toggleChipVisible, 'narrow: outside click must keep active feedback');

    // Reset filter to 全部 through the menu.
    await realClick('#case-narrow .pm-studio-filter-toggle');
    await sleep(170);
    await realClick('#case-narrow .pm-studio-filter-option');
    await sleep(80);
    m = await measure('case-narrow');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-1', 'task-2', 'task-3', 'task-4', 'task-5', 'task-6']), 'narrow: 全部 must restore all rows');
    assert(!m.toggleChipVisible && !m.toggleActive, 'narrow: 全部 must clear active feedback on 筛选 button');
    assert(m.toggleAria === '筛选', `narrow: toggle aria-label must reset, got ${m.toggleAria}`);
    console.log('[PASS] 2. Narrow filter: keyboard open, roving focus, counts, active feedback, Escape/outside close, state preserved.');

    // ---------- 3. Narrow: search icon -> overlay -> typing -> clear / Escape / blur ----------
    await T(`focus('case-narrow', '.pm-studio-search-icon')`);
    await flush();
    assert((await activeInfo())?.cls.includes('pm-studio-search-icon'), 'narrow search: icon must be keyboard focusable');
    await pressKey('Enter');
    m = await measure('case-narrow');
    assert(m.overlay === true && m.searchVisible && m.searchPosition === 'absolute', 'narrow search: Enter on icon must expand the search overlay');
    assert(!m.iconVisible && m.dataSearchOpen === 'true', 'narrow search: icon must hide while overlay is open');
    assert(m.activeInfo?.tag === 'INPUT' && m.activeInfo.id === 'pm-studio-task-search-input', `narrow search: overlay must focus the input, got ${JSON.stringify(m.activeInfo)}`);
    assert(m.searchAria === '搜索任务或项目' && m.searchRole === 'search', 'narrow search: overlay input must keep aria-label and role=search');
    assert(m.iconExpanded === 'true', 'narrow search: icon aria-expanded must be true while overlay is open');
    assert(Math.abs(m.searchLeft - (m.toolbarLeft + 8)) <= 1.5 && Math.abs(m.searchRight - (m.toolbarRight - 8)) <= 1.5, `narrow search: overlay must span the toolbar row, got left=${m.searchLeft} right=${m.searchRight}`);
    assertLayout(m, 'narrow search overlay open', { overlay: true });

    // Clicking the search shell's icon/padding (not the input) must keep the overlay focused instead of collapsing it.
    await realClickAt('#case-narrow .pm-studio-search', 3);
    m = await measure('case-narrow');
    assert(m.overlay === true && m.activeInfo?.tag === 'INPUT', `narrow search: clicking shell padding must keep overlay and focus input, got ${JSON.stringify(m.activeInfo)}`);

    await insertText('修复');
    m = await measure('case-narrow');
    assert(m.inputValue === '修复', `narrow search: typed query must be controlled, got ${m.inputValue}`);
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-1', 'task-4']), `narrow search: query must filter rows, got ${JSON.stringify(m.rowIds)}`);
    assert(
      m.clearVisible && m.clearAria === '清空搜索' && m.clearTitle === '清空搜索',
      `narrow search: clear button must be visible and accessible, got visible=${m.clearVisible} aria=${JSON.stringify(m.clearAria)} title=${JSON.stringify(m.clearTitle)}`
    );
    assert(m.overlay === true && m.activeInfo?.tag === 'INPUT', 'narrow search: typing must keep the overlay and focus intact');
    assertLayout(m, 'narrow search overlay typed', { overlay: true });
    await captureCase('case-narrow', 'task-drawer-toolbar-narrow-search-overlay.png');

    // IME composition: Escape cancels the candidate, so it must not clear the query or collapse the overlay.
    const imeBubbles = await evalJs(`(() => {
      let bubbles = 0;
      const onKeyDown = () => { bubbles += 1; };
      window.addEventListener('keydown', onKeyDown);
      const input = document.querySelector('#case-narrow .pm-studio-search input');
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true }));
      window.removeEventListener('keydown', onKeyDown);
      return bubbles;
    })()`);
    await flush();
    assert(imeBubbles === 0, `narrow search: IME composing Escape must not bubble to host-level Escape handlers, got ${imeBubbles}`);
    m = await measure('case-narrow');
    assert(m.overlay === true && m.inputValue === '修复', 'narrow search: IME composing Escape must not clear or collapse the search');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-1', 'task-4']), 'narrow search: IME composing Escape must keep filtered rows');

    // Keyboard: Tab from the input must reach 清空搜索 without closing the overlay; Enter then clears and collapses.
    await pressKey('Tab');
    m = await measure('case-narrow');
    assert(m.overlay === true && m.searchVisible, 'narrow search: Tab to the clear button must keep the overlay open');
    assert(m.activeInfo?.cls.includes('pm-studio-search-clear'), `narrow search: Tab must focus 清空搜索, got ${JSON.stringify(m.activeInfo)}`);
    assert(m.inputValue === '修复' && JSON.stringify(m.rowIds) === JSON.stringify(['task-1', 'task-4']), 'narrow search: Tab to clear must keep the query and rows');
    await pressKey('Enter');
    m = await measure('case-narrow');
    assert(m.inputValue === '' && m.rowCount === 6, 'narrow search: Enter on 清空搜索 must clear the query and restore rows');
    assert(!m.overlay && m.iconVisible && m.activeInfo?.cls.includes('pm-studio-search-icon'), `narrow search: keyboard clear must collapse and focus the icon, got ${JSON.stringify(m.activeInfo)}`);
    assert(m.iconExpanded === 'false', 'narrow search: icon aria-expanded must reset after keyboard clear');

    // Reopen via icon, type again and clear with a real mouse click (mousedown preventDefault keeps focus, click clears).
    await T(`click('case-narrow', '.pm-studio-search-icon')`);
    await flush();
    await insertText('修复');
    m = await measure('case-narrow');
    assert(m.overlay === true && m.inputValue === '修复', 'narrow search: overlay must reopen for mouse-clear coverage');
    assertLayout(m, 'narrow search overlay before mouse clear', { overlay: true });
    // Real mouse click on 清空搜索: mousedown preventDefault keeps focus, then clears and collapses.
    await realClick('#case-narrow .pm-studio-search-clear');
    await sleep(80);
    m = await measure('case-narrow');
    assert(m.inputValue === '', `narrow search: clear button must empty the query, got "${m.inputValue}"`);
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-1', 'task-2', 'task-3', 'task-4', 'task-5', 'task-6']), 'narrow search: clearing must restore all rows');
    assert(!m.overlay && !m.searchVisible && m.iconVisible, 'narrow search: clear must gracefully collapse back to the icon');
    assert(m.activeInfo?.cls.includes('pm-studio-search-icon'), `narrow search: clear must return focus to search icon, got ${JSON.stringify(m.activeInfo)}`);
    assert(!m.iconActive, 'narrow search: icon must not stay active after clearing');
    assertLayout(m, 'narrow search after clear');

    // Blur collapses the overlay while preserving the query and showing active feedback on the icon.
    await T(`click('case-narrow', '.pm-studio-search-icon')`);
    await flush();
    await insertText('侧栏');
    m = await measure('case-narrow');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-2']), `narrow search: 侧栏 must match one row, got ${JSON.stringify(m.rowIds)}`);
    await T(`blur('case-narrow', '.pm-studio-search input')`);
    await sleep(80);
    m = await measure('case-narrow');
    assert(!m.overlay && !m.searchVisible && m.iconVisible, 'narrow search: blur must collapse the overlay');
    assert(m.iconActive && m.iconDotVisible, 'narrow search: icon must show active feedback while a query is preserved');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-2']), 'narrow search: blur must keep the query filtering results');
    assert(m.iconAria === '搜索任务或项目（当前关键词：侧栏）', `narrow search: active icon aria-label must include the query, got ${m.iconAria}`);
    assert(m.iconTitle === '搜索任务或项目（当前关键词：侧栏）', `narrow search: active icon title must include the query, got ${m.iconTitle}`);
    assertLayout(m, 'narrow search blurred with query');
    await captureCase('case-narrow', 'task-drawer-toolbar-narrow-search-active-icon.png');

    // Reopen from icon: query is preserved and caret is at the end; Escape clears + collapses + returns focus to icon.
    await T(`click('case-narrow', '.pm-studio-search-icon')`);
    await flush();
    m = await measure('case-narrow');
    assert(m.overlay && m.inputValue === '侧栏', `narrow search: reopened overlay must preserve query, got "${m.inputValue}"`);
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-2']), 'narrow search: reopened overlay must keep rows filtered');
    assert(m.activeInfo?.tag === 'INPUT', 'narrow search: reopened overlay must focus the input');
    await pressKey('Escape');
    m = await measure('case-narrow');
    assert(m.inputValue === '' && m.overlay === false && m.iconVisible, 'narrow search: Escape must clear and collapse the overlay');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-1', 'task-2', 'task-3', 'task-4', 'task-5', 'task-6']), 'narrow search: Escape must restore all rows');
    assert(m.activeInfo?.cls.includes('pm-studio-search-icon'), `narrow search: Escape must return focus to icon, got ${JSON.stringify(m.activeInfo)}`);
    assert(!m.iconActive && !m.iconDotVisible, 'narrow search: Escape must clear active icon feedback');

    // Escape with empty query also closes the overlay and returns focus to icon.
    await pressKey('Enter');
    m = await measure('case-narrow');
    assert(m.overlay === true && m.activeInfo?.tag === 'INPUT', 'narrow search: Enter on focused icon must reopen overlay (empty query)');
    await pressKey('Escape');
    m = await measure('case-narrow');
    assert(m.overlay === false && m.iconVisible && m.activeInfo?.cls.includes('pm-studio-search-icon'), 'narrow search: Escape on empty query must collapse and refocus icon');

    // Whitespace-only query: clear button appears, but filtering/active feedback must treat it as empty.
    await pressKey('Enter');
    await insertText('   ');
    m = await measure('case-narrow');
    assert(m.overlay === true && m.inputValue === '   ' && m.rowCount === 6, 'narrow search: whitespace-only query must not filter rows');
    await T(`blur('case-narrow', '.pm-studio-search input')`);
    await sleep(80);
    m = await measure('case-narrow');
    assert(!m.overlay && m.iconVisible && m.rowCount === 6, 'narrow search: whitespace-only blur must collapse without filtering');
    assert(!m.iconActive && !m.iconDotVisible, 'narrow search: whitespace-only query must not mark the icon active');
    assert(m.iconAria === '搜索任务或项目' && m.iconTitle === '搜索任务或项目', `narrow search: whitespace-only icon labels must stay neutral, got aria=${m.iconAria} title=${m.iconTitle}`);
    await T(`click('case-narrow', '.pm-studio-search-icon')`);
    await flush();
    m = await measure('case-narrow');
    assert(m.overlay === true && m.inputValue === '   ', 'narrow search: whitespace-only query should be preserved for editing');
    await pressKey('Escape');
    m = await measure('case-narrow');
    assert(m.inputValue === '' && !m.overlay && m.activeInfo?.cls.includes('pm-studio-search-icon'), 'narrow search: Escape must clear whitespace and return focus to icon');
    console.log('[PASS] 3. Narrow search: icon keyboard open, real typing/filtering, clear, blur, Escape, focus return & active feedback.');

    // ---------- 4. Wide: inline tabs + dynamic search ----------
    assert(initial['case-wide'].tabs[0].pressed === 'true', 'wide: 全部 tab must expose aria-pressed=true');
    await T(`click('case-wide', '.pm-studio-st-tab')`);
    await flush();
    // First tab is 全部, active already. Click 报错 explicitly by index.
    await evalJs(`document.querySelectorAll('#case-wide .pm-studio-st-tab')[1].click()`);
    await flush();
    m = await measure('case-wide');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-4']), `wide: 报错 tab must filter to the error task, got ${JSON.stringify(m.rowIds)}`);
    assert(m.activeTabText === '报错1' && m.tabs[1].pressed === 'true' && m.tabs[0].pressed === 'false', 'wide: active tab state/aria-pressed mismatch');
    assertLayout(m, 'wide tab filter');
    await evalJs(`document.querySelectorAll('#case-wide .pm-studio-st-tab')[0].click()`);
    await flush();
    m = await measure('case-wide');
    assert(m.rowCount === 6, 'wide: 全部 tab must restore all rows');

    await T(`focus('case-wide', '.pm-studio-search input')`);
    await flush();
    await insertText('修复');
    m = await measure('case-wide');
    assert(m.inputValue === '修复' && JSON.stringify(m.rowIds) === JSON.stringify(['task-1', 'task-4']), `wide: inline search must filter rows, got ${JSON.stringify(m.rowIds)}`);
    assert(m.clearVisible, 'wide: inline search clear button must appear');
    assert(!m.overlay && m.searchPosition === 'static', 'wide: search must remain inline, never overlay');
    assertLayout(m, 'wide inline search typed');
    await captureCase('case-wide', 'task-drawer-toolbar-wide-search-typed.png');

    await realClick('#case-wide .pm-studio-search-clear');
    await sleep(80);
    m = await measure('case-wide');
    assert(m.inputValue === '' && m.rowCount === 6, 'wide: clear must reset query and rows');
    assert(m.activeInfo?.tag === 'INPUT' && m.activeInfo.id === 'pm-studio-task-search-input', 'wide: clear must refocus the inline search input');
    assert(!m.clearVisible, 'wide: clear button must disappear after clearing');

    // Existing Escape semantics on wide: clear query, keep focus in the inline input.
    await insertText('侧栏');
    m = await measure('case-wide');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-2']), 'wide: query must filter before Escape');
    await pressKey('Escape');
    m = await measure('case-wide');
    assert(m.inputValue === '' && m.rowCount === 6, 'wide: Escape must clear the query');
    assert(m.activeInfo?.tag === 'INPUT' && m.searchVisible && !m.overlay, 'wide: Escape must keep the inline search focused and visible');
    console.log('[PASS] 4. Wide: inline tabs, aria-pressed, dynamic search, real typing, clear & Escape semantics verified.');

    // ---------- 5. Medium: compact filter button + inline dynamic search ----------
    await T(`click('case-medium', '.pm-studio-filter-toggle')`);
    await flush();
    await T(`clickOption('case-medium', '报错')`);
    await flush();
    m = await measure('case-medium');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-4']) && m.toggleChipVisible && m.toggleChipText === '报错1', 'medium: collapsed filter selection must filter and show feedback');
    assert(m.searchVisible && !m.overlay, 'medium: search must stay inline next to the collapsed filter button');
    assertLayout(m, 'medium filter active');

    await T(`focus('case-medium', '.pm-studio-search input')`);
    await flush();
    await insertText('修复');
    m = await measure('case-medium');
    assert(m.inputValue === '修复' && JSON.stringify(m.rowIds) === JSON.stringify(['task-4']), 'medium: combined filter + search must apply');
    assertLayout(m, 'medium filter + search active');
    await captureCase('case-medium', 'task-drawer-toolbar-medium-560-filter-active.png');
    await realClick('#case-medium .pm-studio-search-clear');
    await sleep(80);
    await T(`click('case-medium', '.pm-studio-filter-toggle')`);
    await flush();
    await T(`clickOption('case-medium', '全部')`);
    await flush();
    m = await measure('case-medium');
    assert(m.rowCount === 6 && !m.toggleChipVisible, 'medium: resetting filter must restore rows and clear feedback');
    console.log('[PASS] 5. Medium: collapsed filter + inline dynamic search combine correctly.');

    // ---------- 6. Dynamic resize across every breakpoint ----------
    const resize = async (width) => {
      await T(`setWidth('case-resize', ${width})`);
      await flush();
      await sleep(55);
      return measure('case-resize');
    };

    m = await resize(900);
    assert(m.tabsVisible && m.visibleTabCount === 5 && m.toggleVisible === false, 'resize 900: full tabs expected');
    assert(Math.abs(m.searchWidth - 280) <= 1, `resize 900: search max expected, got ${m.searchWidth}`);
    assertLayout(m, 'resize 900');

    m = await resize(680);
    assert(m.tabsVisible && !m.toggleVisible, 'resize 680: full tabs expected above toggle breakpoint');
    assert(m.searchVisible && m.searchWidth < 280 && m.searchWidth >= 260, `resize 680: search must shrink dynamically, got ${m.searchWidth}`);
    assertLayout(m, 'resize 680');

    // 浮点宽度：CSS 容器查询按 used width 判定，JS 也必须用浮点宽度，避免 0.5px 断点带出现“CSS 已宽屏、JS 仍按折叠处理”。
    m = await resize(DRAWER_FILTERS_COLLAPSE_MAX_WIDTH + 0.5);
    assert(m.tabsVisible && !m.toggleVisible && m.searchVisible, `resize ${DRAWER_FILTERS_COLLAPSE_MAX_WIDTH + 0.5}: fractional width above collapse breakpoint must keep full tabs`);
    assertLayout(m, 'resize fractional just above filter breakpoint');

    m = await resize(DRAWER_FILTERS_COLLAPSE_MAX_WIDTH + 1);
    assert(m.tabsVisible && !m.toggleVisible && m.searchVisible, `resize ${DRAWER_FILTERS_COLLAPSE_MAX_WIDTH + 1}: full tabs expected just above collapse breakpoint`);
    assert(m.searchWidth >= 150, `resize ${DRAWER_FILTERS_COLLAPSE_MAX_WIDTH + 1}: search must stay >= 150px, got ${m.searchWidth}`);
    assertLayout(m, 'resize just above filter breakpoint');

    m = await resize(DRAWER_FILTERS_COLLAPSE_MAX_WIDTH);
    assert(m.toggleVisible && !m.tabsVisible && m.searchVisible, `resize ${DRAWER_FILTERS_COLLAPSE_MAX_WIDTH}: filters must collapse at the breakpoint`);
    assertLayout(m, 'resize at filter breakpoint');

    m = await resize(DRAWER_SEARCH_ICON_MAX_WIDTH + 1);
    assert(m.searchVisible && !m.iconVisible && m.toggleVisible, `resize ${DRAWER_SEARCH_ICON_MAX_WIDTH + 1}: search input must remain just above icon breakpoint`);
    assert(m.searchWidth >= 150, `resize ${DRAWER_SEARCH_ICON_MAX_WIDTH + 1}: search must stay >= 150px, got ${m.searchWidth}`);
    assertLayout(m, 'resize just above search breakpoint');

    m = await resize(DRAWER_SEARCH_ICON_MAX_WIDTH + 0.5);
    assert(m.searchVisible && !m.iconVisible && m.toggleVisible, `resize ${DRAWER_SEARCH_ICON_MAX_WIDTH + 0.5}: fractional width above icon breakpoint must keep the input`);
    assertLayout(m, 'resize fractional just above search breakpoint');

    m = await resize(DRAWER_SEARCH_ICON_MAX_WIDTH);
    assert(m.iconVisible && !m.searchVisible && m.toggleVisible, `resize ${DRAWER_SEARCH_ICON_MAX_WIDTH}: search must collapse to icon at the breakpoint`);
    assertLayout(m, 'resize at search breakpoint');

    for (const width of [320, 280, 240, 200]) {
      m = await resize(width);
      assert(m.toggleVisible && m.iconVisible && !m.searchVisible, `resize ${width}: icon layout expected`);
      assertLayout(m, `resize ${width}`);
    }
    m = await resize(900);
    assert(m.tabsVisible && m.searchVisible, 'resize back to 900: full layout must restore');

    // Preserve active filter across collapse/expand and close stale menu on widening.
    await evalJs(`document.querySelectorAll('#case-resize .pm-studio-st-tab')[1].click()`);
    await flush();
    m = await measure('case-resize');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-4']), 'resize: filter selection failed at 900');
    m = await resize(560);
    assert(m.toggleVisible && m.toggleActive && m.toggleChipText === '报错1', 'resize 560: active filter feedback must survive collapse');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-4']), 'resize 560: active filter must preserve rows');
    await T(`click('case-resize', '.pm-studio-filter-toggle')`);
    await flush();
    m = await measure('case-resize');
    assert(m.menuVisible, 'resize 560: filter menu must open');
    m = await resize(DRAWER_FILTERS_COLLAPSE_MAX_WIDTH + 0.5);
    assert(!m.menuVisible, 'resize 660.5: widening past the filter breakpoint must close the compact filter menu');
    assert(m.tabsVisible && m.activeTabText === '报错1' && JSON.stringify(m.rowIds) === JSON.stringify(['task-4']), 'resize 660.5: filter state must survive widening');
    assert(
      m.activeInfo?.cls.includes('pm-studio-st-tab') && m.activeInfo.text === '报错1',
      `resize 660.5: focus inside the closed menu must move to the visible active tab, got ${JSON.stringify(m.activeInfo)}`
    );

    for (const width of [660.5, 660, 420, 370, 361, 360, 320, 240, 200]) {
      m = await resize(width);
      if (width > DRAWER_FILTERS_COLLAPSE_MAX_WIDTH) {
        assert(m.tabsVisible && !m.toggleVisible, `resize active ${width}: tabs expected`);
        assert(m.activeTabText === '报错1', `resize active ${width}: active tab lost`);
      } else {
        assert(m.toggleVisible && !m.tabsVisible, `resize active ${width}: toggle expected`);
        assert(m.toggleActive && m.toggleChipVisible, `resize active ${width}: active feedback lost`);
        assert(m.toggleAria.includes('报错') && m.toggleAria.includes('1'), `resize active ${width}: toggle aria-label must include active filter, got ${m.toggleAria}`);
      }
      assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-4']), `resize active ${width}: filtered rows lost`);
      assertLayout(m, `resize active ${width}`);
      if (width <= DRAWER_SEARCH_ICON_MAX_WIDTH) {
        assert(m.iconVisible && !m.searchVisible, `resize active ${width}: icon layout expected`);
      } else {
        assert(m.searchVisible && !m.iconVisible, `resize active ${width}: inline search expected`);
        assert(m.searchWidth >= 150, `resize active ${width}: active filter chip must not squeeze search below 150px, got ${m.searchWidth}`);
      }
    }
    m = await resize(900);
    assert(m.tabsVisible && m.activeTabText === '报错1', 'resize active 900: full tabs & active state restored');
    await evalJs(`document.querySelectorAll('#case-resize .pm-studio-st-tab')[0].click()`);
    await flush();
    m = await measure('case-resize');
    assert(m.rowCount === 6, 'resize: reset to 全部 failed');

    // Focus on the toggle itself while widening: the toggle hides, so focus must move to the visible active tab.
    m = await resize(560);
    await realClick('#case-resize .pm-studio-filter-toggle');
    await sleep(170);
    await pressKey('Tab', 8);
    m = await measure('case-resize');
    assert(m.menuVisible && m.activeInfo?.cls.includes('pm-studio-filter-toggle'), `resize 560: Shift+Tab must put focus on the 筛选 toggle before widening, got ${JSON.stringify(m.activeInfo)}`);
    m = await resize(DRAWER_FILTERS_COLLAPSE_MAX_WIDTH + 0.5);
    assert(!m.menuVisible && m.tabsVisible, 'resize 660.5 with focus on toggle: menu must close and full tabs must show');
    assert(
      m.activeInfo?.cls.includes('pm-studio-st-tab') && m.activeInfo.text === '全部6',
      `resize 660.5 with focus on toggle: focus must move to the visible active tab, got ${JSON.stringify(m.activeInfo)}`
    );
    m = await resize(900);
    assert(m.tabsVisible && m.activeTabText === '全部6', 'resize 900: full layout must restore before search-state checks');

    // Search state survives resizing; widening resets overlay mode; narrowing re-collapses to an active icon.
    await T(`focus('case-resize', '.pm-studio-search input')`);
    await flush();
    await insertText('修复');
    m = await measure('case-resize');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-1', 'task-4']), 'resize search: query must filter at 900');
    m = await resize(560);
    assert(m.searchVisible && m.inputValue === '修复' && JSON.stringify(m.rowIds) === JSON.stringify(['task-1', 'task-4']), 'resize 560: inline search query and results must persist');
    m = await resize(360);
    assert(m.iconVisible && m.iconActive && m.iconDotVisible, 'resize 360: collapsed icon must show active search feedback');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-1', 'task-4']), 'resize 360: search results must persist while collapsed');
    await T(`click('case-resize', '.pm-studio-search-icon')`);
    await flush();
    m = await measure('case-resize');
    assert(m.overlay && m.inputValue === '修复' && m.activeInfo?.tag === 'INPUT', 'resize 360: overlay must open with preserved query');
    m = await resize(900);
    assert(!m.overlay && m.searchVisible && m.inputValue === '修复' && m.searchPosition === 'static', 'resize 900: widening must restore inline search with query');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-1', 'task-4']), 'resize 900: search results must persist');
    await realClick('#case-resize .pm-studio-search-clear');
    await sleep(80);
    m = await measure('case-resize');
    assert(m.inputValue === '' && m.rowCount === 6, 'resize search: clear must reset query and rows');
    console.log('[PASS] 6. Dynamic resize: thresholds, dynamic search width, filter/search state preservation, stale overlay cleanup.');

    // ---------- 7. Height memory / collapse-expand untouched ----------
    m = await measure('case-resize');
    assert(m.drawerHeight === 250, `height memory: expected default 250px, got ${m.drawerHeight}`);
    await evalJs(`document.querySelector('#case-resize .pm-studio-drawer-head').click()`);
    await flush();
    let collapsed = await evalJs(`(() => { const d = document.querySelector('#case-resize .pm-studio-drawer'); return { h: Math.round(d.getBoundingClientRect().height), toolbar: Boolean(d.querySelector('.pm-studio-drawer-toolbar')) }; })()`);
    assert(collapsed.h === 44 && collapsed.toolbar === false, `height memory: collapse must restore 44px header and hide toolbar, got ${JSON.stringify(collapsed)}`);
    await evalJs(`document.querySelector('#case-resize .pm-studio-drawer-head').click()`);
    await flush();
    m = await measure('case-resize');
    assert(m.drawerHeight === 250 && m.toolbarHeight > 38, `height memory: re-expand must restore 250px and toolbar, got ${m.drawerHeight}`);
    assert(m.rowCount === 6, 'height memory: rows must restore after collapse/expand');
    console.log('[PASS] 7. Drawer height memory & collapse/expand behavior unchanged (250px <-> 44px).');

    // ---------- 7b. Small saved height: filter menu opens upward and stays inside the drawer ----------
    m = await resize(560);
    assert(m.toggleVisible && m.drawerHeight === 250, 'small-height: expected compact 560px drawer at 250px');
    const dragHeight = async (deltaY) => {
      await evalJs(`(() => {
        const drag = document.querySelector('#case-resize .pm-studio-drawer-drag');
        const r = drag.getBoundingClientRect();
        const startY = r.top + 3;
        const clientX = r.left + 20;
        drag.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX, clientY: startY }));
        window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX, clientY: startY + ${deltaY} }));
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX, clientY: startY + ${deltaY} }));
      })()`);
      await flush();
      await sleep(40);
      return measure('case-resize');
    };
    m = await dragHeight(70);
    assert(m.drawerHeight === 180, `small-height: dragging down 70px must set 180px height, got ${m.drawerHeight}`);
    await T(`click('case-resize', '.pm-studio-filter-toggle')`);
    await flush();
    await sleep(170);
    m = await measure('case-resize');
    assert(m.menuVisible && m.menuOpenUp === true, 'small-height: filter menu must open upward below the default drawer height');
    assert(m.menuRect.bottom <= m.toolbarTop - 4, `small-height: upward menu must sit above the toolbar, menu=${JSON.stringify(m.menuRect)} toolbarTop=${m.toolbarTop}`);
    assert(m.menuWithinStage === true, `small-height: upward menu must stay inside the drawer stage, menu=${JSON.stringify(m.menuRect)}`);
    assertLayout(m, 'small-height upward menu');
    await pressKey('Escape');
    await flush();
    m = await dragHeight(-70);
    assert(m.drawerHeight === 250, `small-height: dragging back up must restore 250px height, got ${m.drawerHeight}`);
    console.log('[PASS] 7b. Small-height drawer (180px): filter menu flips upward, stays in stage; drag restores 250px.');

    // ---------- 8. Ultra narrow interactions ----------
    await T(`click('case-ultra', '.pm-studio-filter-toggle')`);
    await flush();
    await sleep(170);
    m = await measure('case-ultra');
    assert(m.menuVisible && m.menuWithinStage && m.options.every((o) => o.visible), 'ultra: filter menu must fit and expose all options at 200px');
    assert(m.options.every((o) => o.rect.right <= m.menuRect.right + 0.5 && o.rect.left >= m.menuRect.left - 0.5), 'ultra: filter options must not overflow the menu');
    await T(`clickOption('case-ultra', '报错')`);
    await flush();
    m = await measure('case-ultra');
    assert(JSON.stringify(m.rowIds) === JSON.stringify(['task-4']) && m.toggleActive, 'ultra: filter selection must work');
    assert(
      m.toggleVisible && m.toggleChipVisible && m.toggleLabelVisible === false && m.toggleChipNameVisible === false,
      'ultra: active feedback must keep icon + count while hiding text'
    );
    assert(m.toggleAria === '筛选（当前：报错，1 项）', `ultra: toggle aria-label must keep full feedback, got ${m.toggleAria}`);
    assertLayout(m, 'ultra filter active');
    await captureCase('case-ultra', 'task-drawer-toolbar-ultra-200-filter-active.png');
    await T(`click('case-ultra', '.pm-studio-search-icon')`);
    await flush();
    m = await measure('case-ultra');
    assert(m.overlay && m.searchVisible, 'ultra: search overlay must open at 200px');
    assertLayout(m, 'ultra search overlay', { overlay: true });
    await insertText('修复');
    m = await measure('case-ultra');
    assert(m.inputValue === '修复' && JSON.stringify(m.rowIds) === JSON.stringify(['task-4']), 'ultra: combined filter + search must work');
    assertLayout(m, 'ultra search typed', { overlay: true });
    await captureCase('case-ultra', 'task-drawer-toolbar-ultra-200-filter-search.png');
    await pressKey('Escape');
    m = await measure('case-ultra');
    assert(!m.overlay && m.iconVisible && JSON.stringify(m.rowIds) === JSON.stringify(['task-4']), 'ultra: Escape must collapse search while keeping filter');
    console.log('[PASS] 8. Ultra-narrow 200px: filter menu, chip feedback, search overlay & no overflow verified.');

    console.log('\n[DONE] TaskDrawer filter/search responsive regression suite passed.');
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

await main();
