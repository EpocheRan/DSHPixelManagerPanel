import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installStudioSidebarRightBridge } from '../dist/client/sidebar-right-bridge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME_CANDIDATES = [
  path.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
];

function findBrowser() {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function createObservable(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    getSnapshot() {
      return value;
    },
    set(next) {
      value = next;
      for (const fn of [...listeners]) fn();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    }
  };
}

function createHarness(config = {}) {
  const activePanelId = createObservable(config.initialPanelId ?? 'pixel-studio');
  const mounted = createObservable(config.initialMounted);
  const currentUiSession = createObservable({ key: config.initialSelectedSession });
  const sessionsState = createObservable({
    ids: Object.keys(config.sessionsById ?? {}),
    byId: config.sessionsById ?? {}
  });
  const workspacesState = createObservable({
    items: config.workspaces ?? [],
    archivedSessionIds: config.archivedSessionIds ?? []
  });

  const calls = {
    selectPanel: [],
    openSession: [],
    openWorkspace: [],
    openResource: [],
    openTab: [],
    openContent: [],
    openResourceIn: [],
    openTabIn: [],
    retain: [],
    releaseRetain: [],
    stat: [],
    desktopOpen: [],
    windowOpen: [],
    notices: []
  };

  let adoptedSurface = Boolean(config.initialMounted);
  const mountDelayMs = config.mountDelayMs ?? 15;
  const blockSurfaceMount = config.blockSurfaceMount ?? false;

  const scheduleMount = (sessionId) => {
    if (blockSurfaceMount) return;
    setTimeout(() => {
      adoptedSurface = true;
      mounted.set(sessionId);
    }, mountDelayMs);
  };

  const layout = {
    panelInfo: {
      getSnapshot: () => ({ activePanelId: activePanelId.getSnapshot() }),
      subscribe: activePanelId.subscribe
    },
    selectPanel(panelId) {
      calls.selectPanel.push(panelId);
      activePanelId.set(panelId);
      if (panelId === null) {
        const selected = currentUiSession.getSnapshot().key;
        if (selected) scheduleMount(selected);
      } else {
        mounted.set(undefined);
      }
    }
  };

  const uiWorkspace = config.disableUiWorkspace
    ? undefined
    : {
        openSession(sessionId) {
          calls.openSession.push(sessionId);
          currentUiSession.set({ key: sessionId });
          activePanelId.set(null);
          scheduleMount(sessionId);
        },
        async openWorkspace(workspaceId) {
          calls.openWorkspace.push(workspaceId);
          const createdId = `session-blank-${workspaceId}`;
          const prev = sessionsState.getSnapshot();
          sessionsState.set({
            ids: [...prev.ids, createdId],
            byId: {
              ...prev.byId,
              [createdId]: { id: createdId, cwd: 'D:\\DSHPixelManagerPanel', blank: true, updatedAt: Date.now() }
            }
          });
          currentUiSession.set({ key: createdId });
          activePanelId.set(null);
          scheduleMount(createdId);
        }
      };

  const requireMounted = () => {
    const sid = mounted.getSnapshot();
    if (!sid || !adoptedSurface) {
      throw new Error('sidebarRight: no session surface is mounted');
    }
    return sid;
  };

  const sidebarRight = {
    mounted,
    async retain(sessionId, signal) {
      calls.retain.push(sessionId);
      if (blockSurfaceMount) {
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('Sidebar retention aborted')), { once: true });
        });
      }
      await new Promise((resolve) => setTimeout(resolve, mountDelayMs + 5));
      if (signal.aborted) throw new Error('Sidebar retention aborted');
      return () => {
        calls.releaseRetain.push(sessionId);
      };
    },
    openResource(address, options) {
      if (!address.startsWith('dsh-resource://')) {
        throw new Error(`sidebarRight: no registered tab type claims "${address}"`);
      }
      const sid = requireMounted();
      calls.openResource.push({ mountedSessionId: sid, address, options });
    },
    openTab(kind, options) {
      const sid = requireMounted();
      calls.openTab.push({ mountedSessionId: sid, kind, options });
    },
    openContent(kind, content, options) {
      const sid = requireMounted();
      calls.openContent.push({ mountedSessionId: sid, kind, content, options });
    },
    openResourceIn(sessionId, address, options) {
      calls.openResourceIn.push({ sessionId, address, options });
    },
    openTabIn(sessionId, kind, options) {
      calls.openTabIn.push({ sessionId, kind, options });
      return `tab-${kind}`;
    }
  };

  const remote = {
    workspaceFiles: {
      async stat(sessionId, location) {
        calls.stat.push({ sessionId, location });
        if (config.denyStat) return { ok: false };
        return { ok: true, value: { absolutePath: config.statResolvedPath ?? location.path } };
      }
    },
    desktopFiles: {
      async canOpen() {
        return { ok: true, value: config.desktopCanOpen ?? true };
      },
      async open(request) {
        calls.desktopOpen.push(request);
        return { ok: true };
      }
    }
  };

  const services = new Map([
    ['layout', layout],
    ['sidebarRight', sidebarRight],
    ['sessions', { list: sessionsState, refresh: async () => undefined }],
    ['workspaces', { list: workspacesState }],
    ['uiSession', { adapter: { current: currentUiSession } }],
    ['remote', remote]
  ]);
  if (uiWorkspace) services.set('uiWorkspace', uiWorkspace);

  const ctx = {
    get: (name) => services.get(name),
    slots: { inject: () => () => undefined, register: () => () => undefined },
    effect: (fn) => fn() ?? (() => undefined)
  };

  return { ctx, sidebarRight, layout, mounted, activePanelId, calls };
}

async function waitUntil(predicate, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

async function testPmChatLinkReusesSelectedNativeSessionSurface() {
  const h = createHarness({
    initialPanelId: 'pixel-studio',
    initialMounted: undefined,
    initialSelectedSession: 'sess-native-main',
    sessionsById: {
      'sess-pm-side': { id: 'sess-pm-side', cwd: 'D:\\DSHPixelManagerPanel', origin: 'side', updatedAt: 500 },
      'sess-native-main': {
        id: 'sess-native-main',
        cwd: 'D:\\DSHPixelManagerPanel',
        updatedAt: 400,
        retainedBy: { mainView: 1 }
      }
    },
    workspaces: [
      { workspaceId: 'ws-1', path: 'D:\\DSHPixelManagerPanel', sessionIds: ['sess-native-main'] }
    ]
  });

  const dispose = installStudioSidebarRightBridge(h.ctx, {
    studioPanelId: 'pixel-studio',
    getActiveEmbeddedSessionId: () => 'sess-pm-side',
    onFallbackNotice: (m) => h.calls.notices.push(m)
  });

  const reportUri =
    'dsh-resource://file/session/sess-pm-side/D:/DSHPixelManagerPanel/docs/reports/reboot-session-audit-2026-12-29.html';
  assert.doesNotThrow(() => {
    h.sidebarRight.openResource(reportUri, { params: { line: 12 } });
  });

  await waitUntil(() => h.calls.openResource.length === 1);
  assert.deepEqual(h.calls.selectPanel, [null], 'Should reveal existing native mainView session without clobbering it');
  assert.equal(h.calls.openSession.length, 0, 'Should not expose hidden PM side session via openSession');
  assert.equal(h.calls.openResource[0].mountedSessionId, 'sess-native-main');
  assert.equal(h.calls.openResource[0].address, reportUri);
  assert.deepEqual(h.calls.openResource[0].options, { params: { line: 12 } });
  assert.deepEqual(h.calls.releaseRetain, ['sess-native-main'], 'Temporary retain hold must be released');
  assert.equal(h.calls.notices.length, 0);
  dispose();
}

async function testPostRebootNoSelectedSessionSelectsWorkspaceSession() {
  const h = createHarness({
    initialPanelId: 'pixel-studio',
    initialMounted: undefined,
    initialSelectedSession: undefined,
    sessionsById: {
      'sess-pm-side': { id: 'sess-pm-side', cwd: 'D:\\DSHPixelManagerPanel', origin: 'side', updatedAt: 900 },
      'sess-ws-archived': { id: 'sess-ws-archived', cwd: 'D:\\DSHPixelManagerPanel', updatedAt: 850 },
      'sess-ws-older': { id: 'sess-ws-older', cwd: 'D:\\DSHPixelManagerPanel', updatedAt: 200 },
      'sess-ws-latest': { id: 'sess-ws-latest', cwd: 'D:\\DSHPixelManagerPanel', updatedAt: 700 }
    },
    workspaces: [
      {
        workspaceId: 'ws-1',
        path: 'D:\\DSHPixelManagerPanel',
        sessionIds: ['sess-ws-archived', 'sess-ws-older', 'sess-ws-latest']
      }
    ],
    archivedSessionIds: ['sess-ws-archived']
  });

  const dispose = installStudioSidebarRightBridge(h.ctx, {
    studioPanelId: 'pixel-studio',
    getActiveEmbeddedSessionId: () => 'sess-pm-side'
  });

  const reportUri =
    'dsh-resource://file/session/sess-pm-side/D:/DSHPixelManagerPanel/docs/reports/reboot-session-audit-2026-12-29.html';
  h.sidebarRight.openResource(reportUri);

  await waitUntil(() => h.calls.openResource.length === 1);
  assert.deepEqual(h.calls.openSession, ['sess-ws-latest'], 'Post-reboot must select newest non-archived workspace session');
  assert.equal(h.calls.openResource[0].mountedSessionId, 'sess-ws-latest');
  assert.equal(h.calls.openResource[0].address, reportUri);
  dispose();
}

async function testPostRebootEmptyWorkspaceConnectsBlankSession() {
  const h = createHarness({
    initialPanelId: 'pixel-studio',
    initialMounted: undefined,
    initialSelectedSession: undefined,
    sessionsById: {
      'sess-pm-side': { id: 'sess-pm-side', cwd: 'D:\\DSHPixelManagerPanel', origin: 'side', updatedAt: 900 }
    },
    workspaces: [{ workspaceId: 'ws-empty', path: 'D:\\DSHPixelManagerPanel', sessionIds: [] }]
  });

  const dispose = installStudioSidebarRightBridge(h.ctx, {
    studioPanelId: 'pixel-studio',
    getActiveEmbeddedSessionId: () => 'sess-pm-side'
  });

  const uri = 'dsh-resource://file/session/sess-pm-side/D:/DSHPixelManagerPanel/README.md';
  h.sidebarRight.openResource(uri);

  await waitUntil(() => h.calls.openResource.length === 1);
  assert.deepEqual(h.calls.openWorkspace, ['ws-empty']);
  assert.equal(h.calls.openResource[0].mountedSessionId, 'session-blank-ws-empty');
  dispose();
}

async function testDeskSessionOpensOwnNativeSurface() {
  const h = createHarness({
    initialPanelId: 'pixel-studio',
    initialMounted: undefined,
    initialSelectedSession: 'sess-other',
    sessionsById: {
      'sess-desk-1': { id: 'sess-desk-1', cwd: 'D:\\DSHPixelManagerPanel', updatedAt: 800 },
      'sess-other': { id: 'sess-other', cwd: 'D:\\Other', updatedAt: 400, retainedBy: { mainView: 1 } }
    },
    workspaces: [{ workspaceId: 'ws-1', path: 'D:\\DSHPixelManagerPanel', sessionIds: ['sess-desk-1'] }]
  });

  const dispose = installStudioSidebarRightBridge(h.ctx, {
    studioPanelId: 'pixel-studio',
    getActiveEmbeddedSessionId: () => 'sess-desk-1'
  });

  const uri = 'dsh-resource://file/session/sess-desk-1/src/client/index.ts';
  h.sidebarRight.openResource(uri);

  await waitUntil(() => h.calls.openResource.length === 1);
  assert.deepEqual(h.calls.openSession, ['sess-desk-1'], 'First-class desk session should mount its own surface');
  assert.equal(h.calls.openResource[0].mountedSessionId, 'sess-desk-1');
  dispose();
}

async function testMultipleEntrypointsContextMenuAndTabs() {
  const h = createHarness({
    initialPanelId: 'pixel-studio',
    initialMounted: undefined,
    initialSelectedSession: 'sess-main',
    sessionsById: {
      'sess-pm-side': { id: 'sess-pm-side', cwd: 'D:\\DSHPixelManagerPanel', origin: 'side', updatedAt: 900 },
      'sess-main': { id: 'sess-main', cwd: 'D:\\DSHPixelManagerPanel', updatedAt: 500, retainedBy: { mainView: 1 } }
    },
    workspaces: [{ workspaceId: 'ws-1', path: 'D:\\DSHPixelManagerPanel', sessionIds: ['sess-main'] }]
  });

  const dispose = installStudioSidebarRightBridge(h.ctx, {
    studioPanelId: 'pixel-studio',
    getActiveEmbeddedSessionId: () => 'sess-pm-side'
  });

  // 1. Right-click context menu openResourceIn (float)
  const floatUri = 'dsh-resource://file/session/sess-pm-side/D:/DSHPixelManagerPanel/AGENTS.md';
  h.sidebarRight.openResourceIn('sess-pm-side', floatUri, { destination: 'float' });
  await waitUntil(() => h.calls.openResource.length === 1);
  assert.deepEqual(h.calls.openResource[0].options, { destination: 'float' });

  // Return to studio (surface unmounts again)
  h.layout.selectPanel('pixel-studio');
  assert.equal(h.mounted.getSnapshot(), undefined);

  // 2. Changes review resource
  const reviewUri = 'dsh-resource://changes-review/sess-pm-side/10';
  h.sidebarRight.openResource(reviewUri, { params: { index: 0 } });
  await waitUntil(() => h.calls.openResource.length === 2);
  assert.equal(h.calls.openResource[1].address, reviewUri);

  // 3. Compaction summary openContent
  h.layout.selectPanel('pixel-studio');
  h.sidebarRight.openContent('compaction-summary', { summaryMarkdown: '# Summary' });
  await waitUntil(() => h.calls.openContent.length === 1);
  assert.equal(h.calls.openContent[0].kind, 'compaction-summary');

  // 4. External link openTab('browser')
  h.layout.selectPanel('pixel-studio');
  h.sidebarRight.openTab('browser', { params: { url: 'https://example.com/docs' } });
  await waitUntil(() => h.calls.openTab.length === 1);
  assert.equal(h.calls.openTab[0].kind, 'browser');

  dispose();
}

async function testFallbackToVerifiedDesktopOpenAndSecurityChecks() {
  // 1. Authorized local fallback when no surface can be mounted
  const h = createHarness({
    initialPanelId: 'pixel-studio',
    initialMounted: undefined,
    disableUiWorkspace: true,
    blockSurfaceMount: true,
    sessionsById: {
      'sess-pm-side': { id: 'sess-pm-side', cwd: 'D:\\DSHPixelManagerPanel', origin: 'side', updatedAt: 900 }
    },
    statResolvedPath: 'D:\\DSHPixelManagerPanel\\docs\\reports\\reboot-session-audit-2026-12-29.html'
  });

  const dispose = installStudioSidebarRightBridge(h.ctx, {
    studioPanelId: 'pixel-studio',
    mountTimeoutMs: 60,
    openWindow: (url) => h.calls.windowOpen.push(url),
    onFallbackNotice: (m) => h.calls.notices.push(m)
  });

  const uri = 'dsh-resource://file/session/sess-pm-side/docs/reports/reboot-session-audit-2026-12-29.html';
  h.sidebarRight.openResource(uri);

  await waitUntil(() => h.calls.desktopOpen.length === 1);
  assert.equal(h.calls.stat.length, 1, 'Must verify path via workspaceFiles.stat before desktop open');
  assert.equal(
    h.calls.desktopOpen[0].path,
    'D:\\DSHPixelManagerPanel\\docs\\reports\\reboot-session-audit-2026-12-29.html'
  );

  // 2. Remote host file must NEVER fall back to local desktopFiles.open
  h.sidebarRight.openResource('dsh-resource://file/session/sess-pm-side/etc/hosts?host=ssh-remote-1');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(h.calls.desktopOpen.length, 1, 'Remote host file must never trigger local desktop open');

  // 3. Browser tab fallback opens safe https URL, blocks javascript: URL
  h.sidebarRight.openTab('browser', { params: { url: 'https://example.com/report' } });
  await waitUntil(() => h.calls.windowOpen.length === 1);
  assert.equal(h.calls.windowOpen[0], 'https://example.com/report');

  h.sidebarRight.openTab('browser', { params: { url: 'javascript:alert(1)' } });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(h.calls.windowOpen.length, 1, 'Unsafe URL protocol must be rejected');

  dispose();

  // 4. Denied stat must NEVER call desktopFiles.open (no permission/path bypass)
  const denied = createHarness({
    initialPanelId: 'pixel-studio',
    initialMounted: undefined,
    disableUiWorkspace: true,
    blockSurfaceMount: true,
    denyStat: true,
    sessionsById: {
      'sess-pm-side': { id: 'sess-pm-side', cwd: 'D:\\DSHPixelManagerPanel', origin: 'side', updatedAt: 900 }
    }
  });
  const disposeDenied = installStudioSidebarRightBridge(denied.ctx, {
    studioPanelId: 'pixel-studio',
    mountTimeoutMs: 50,
    onFallbackNotice: (m) => denied.calls.notices.push(m)
  });

  denied.sidebarRight.openResource('dsh-resource://file/session/sess-pm-side/C:/Windows/System32/config/SAM');
  await waitUntil(() => denied.calls.notices.length === 1);
  assert.equal(denied.calls.stat.length, 1);
  assert.equal(denied.calls.desktopOpen.length, 0, 'Stat denial must prevent local desktop open');
  disposeDenied();
}

async function testNativeSessionAndOtherPanelsPassThroughAndDisposeRestores() {
  const h = createHarness({
    initialPanelId: null,
    initialMounted: 'sess-native',
    initialSelectedSession: 'sess-native',
    sessionsById: {
      'sess-native': { id: 'sess-native', cwd: 'D:\\DSHPixelManagerPanel', updatedAt: 100 }
    }
  });

  const origOpenResource = h.sidebarRight.openResource;
  const origOpenTab = h.sidebarRight.openTab;
  const dispose = installStudioSidebarRightBridge(h.ctx, { studioPanelId: 'pixel-studio' });

  // Native session: direct synchronous pass-through, no panel switches
  const nativeUri = 'dsh-resource://file/session/sess-native/README.md';
  h.sidebarRight.openResource(nativeUri);
  assert.equal(h.calls.openResource.length, 1);
  assert.equal(h.calls.openResource[0].mountedSessionId, 'sess-native');
  assert.equal(h.calls.selectPanel.length, 0);
  assert.equal(h.calls.openSession.length, 0);

  // Other plugin's global panel: zero hijacking (still throws original error as expected by host)
  h.layout.selectPanel('other-plugin-panel');
  assert.throws(
    () => h.sidebarRight.openResource(nativeUri),
    /sidebarRight: no session surface is mounted/,
    'Must not hijack other plugins panels'
  );

  // Invalid address even inside pixel-studio: preserves original wiring error
  h.layout.selectPanel('pixel-studio');
  assert.throws(
    () => h.sidebarRight.openResource('not-a-resource://bad'),
    /no registered tab type claims/
  );

  // Dispose restores exact original function references
  dispose();
  assert.equal(h.sidebarRight.openResource, origOpenResource);
  assert.equal(h.sidebarRight.openTab, origOpenTab);

  // Class-prototype SidebarRightController leaves zero own shadowing properties after dispose
  class ProtoSidebarRight {
    mounted = createObservable(undefined);
    openResource() {}
    openTab() {}
    openContent() {}
  }
  const protoInstance = new ProtoSidebarRight();
  const protoCtx = {
    get: (name) => (name === 'sidebarRight' ? protoInstance : undefined),
    slots: { inject: () => () => undefined, register: () => () => undefined },
    effect: (fn) => fn() ?? (() => undefined)
  };
  const disposeProto = installStudioSidebarRightBridge(protoCtx, { studioPanelId: 'pixel-studio' });
  assert.equal(Object.prototype.hasOwnProperty.call(protoInstance, 'openResource'), true);
  disposeProto();
  assert.equal(Object.prototype.hasOwnProperty.call(protoInstance, 'openResource'), false);
  assert.equal(protoInstance.openResource, ProtoSidebarRight.prototype.openResource);
}

async function testBuiltClientBundleWiresSidebarRightBridge() {
  const bundlePath = path.join(ROOT, 'dist', 'client', 'client.js');
  assert.ok(fs.existsSync(bundlePath), 'dist/client/client.js must exist before running bundle integration check');
  const code = fs.readFileSync(bundlePath, 'utf8');
  let registered = null;
  const fakeWindow = {
    __ModuleLoader__: {
      load(entry) {
        registered = entry;
      }
    }
  };
  new Function('window', code)(fakeWindow);
  assert.ok(registered && typeof registered.factory === 'function', 'Client bundle should register via __ModuleLoader__');
  const plugin = registered.factory(() => ({
    createElement: () => null,
    Fragment: Symbol('Fragment'),
    useState: (v) => [v, () => undefined],
    useEffect: () => undefined,
    useRef: (v) => ({ current: v }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn
  }));

  const h = createHarness({
    initialPanelId: 'pixel-studio',
    initialMounted: undefined,
    initialSelectedSession: 'sess-native-1',
    sessionsById: {
      'sess-pm': { id: 'sess-pm', cwd: 'D:\\DSHPixelManagerPanel', origin: 'side', updatedAt: 500 },
      'sess-native-1': {
        id: 'sess-native-1',
        cwd: 'D:\\DSHPixelManagerPanel',
        updatedAt: 400,
        retainedBy: { mainView: 1 }
      }
    },
    workspaces: [{ workspaceId: 'ws-1', path: 'D:\\DSHPixelManagerPanel', sessionIds: ['sess-native-1'] }]
  });

  const disposers = [];
  const origDocument = globalThis.document;
  globalThis.document = {
    createElement: () => ({ dataset: {}, textContent: '', remove: () => undefined }),
    head: { appendChild: () => undefined },
    querySelector: () => null
  };

  try {
    const mockCtx = {
      ...h.ctx,
      inject(deps, cb) {
        if (deps.includes('sidebarRight')) {
          cb({
            ...h.ctx,
            effect(fn) {
              const d = fn();
              if (typeof d === 'function') disposers.push(d);
              return () => undefined;
            }
          });
        }
      },
      effect(fn) {
        const d = fn();
        if (typeof d === 'function') disposers.push(d);
        return () => undefined;
      }
    };

    const origOpen = h.sidebarRight.openResource;
    plugin.apply(mockCtx);
    assert.notEqual(h.sidebarRight.openResource, origOpen, 'Client plugin apply() must install sidebarRight bridge');

    h.sidebarRight.openResource('dsh-resource://file/session/sess-pm/D:/DSHPixelManagerPanel/docs/reports/reboot-session-audit-2026-12-29.html');
    await waitUntil(() => h.calls.openResource.length === 1);
    assert.equal(h.calls.openResource[0].mountedSessionId, 'sess-native-1');

    for (const d of disposers) d();
    assert.equal(h.sidebarRight.openResource, origOpen, 'Plugin teardown must cleanly restore sidebarRight.openResource');
  } finally {
    globalThis.document = origDocument;
  }
}

async function testRealChromeFileLinkClickBeforeAndAfterBridge() {
  const browserPath = findBrowser();
  if (!browserPath) {
    console.log('[SKIP] No local Chrome/Edge found for headless browser check');
    return;
  }

  const clientJs = fs.readFileSync(path.join(ROOT, 'dist', 'client', 'client.js'), 'utf8');
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  body { margin: 0; font-family: "Segoe UI", sans-serif; background: #141418; color: #ececf1; display: grid; grid-template-columns: 1fr 440px; height: 100vh; }
  .panel { padding: 20px; border-right: 1px solid #2b2b34; }
  .sidebar-right { padding: 20px; background: #1c1c23; display: flex; flex-direction: column; gap: 12px; }
  .sidebar-right[hidden] { display: none; }
  .file-link { background: #262936; color: #7dd3fc; border: 1px solid #3a4158; border-radius: 6px; padding: 6px 10px; cursor: pointer; font-size: 13px; }
  .modal-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.65); display: flex; align-items: center; justify-content: center; }
  .modal { background: #232329; border: 1px solid #3a3a45; border-radius: 12px; padding: 20px 24px; width: 420px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; background: #164e63; color: #67e8f9; }
</style>
</head>
<body>
  <div class="panel" id="main-col">
    <h3 id="panel-title">虚拟工作室 · PM 对话</h3>
    <div data-pixel-studio-session="sess-pm-hidden" data-pixel-studio-role="pm">
      <p>HTML 报告已生成：</p>
      <button id="report-link" type="button" class="file-link">reboot-session-audit-2026-12-29.html</button>
    </div>
  </div>
  <div class="sidebar-right" id="rightbar" hidden>
    <div><span class="badge" id="rb-surface"></span></div>
    <h4 id="rb-title" style="margin:0;"></h4>
    <pre id="rb-uri" style="white-space:pre-wrap;font-size:12px;color:#93c5fd;"></pre>
    <div id="rb-body" style="padding:12px;background:#111116;border-radius:8px;font-size:13px;"></div>
  </div>
  <div id="modal-root"></div>
<script src="/client.js"></script>
<script>
  const makeObs = (init) => {
    let val = init;
    const subs = new Set();
    return {
      getSnapshot: () => val,
      set: (next) => { val = next; subs.forEach((fn) => fn()); },
      subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); }
    };
  };

  const panelObs = makeObs({ activePanelId: 'pixel-studio' });
  const mountedObs = makeObs(undefined);
  const currentSessionObs = makeObs({ key: undefined });
  const sessionsObs = makeObs({
    ids: ['sess-pm-hidden', 'sess-ws-main'],
    byId: {
      'sess-pm-hidden': { id: 'sess-pm-hidden', cwd: 'D:\\\\DSHPixelManagerPanel', origin: 'side', updatedAt: 900 },
      'sess-ws-main': { id: 'sess-ws-main', cwd: 'D:\\\\DSHPixelManagerPanel', updatedAt: 800 }
    }
  });
  const workspacesObs = makeObs({
    items: [{ workspaceId: 'ws-pm', path: 'D:\\\\DSHPixelManagerPanel', sessionIds: ['sess-ws-main'] }],
    archivedSessionIds: []
  });

  const rightbarEl = document.getElementById('rightbar');
  const panelTitleEl = document.getElementById('panel-title');
  const modalRootEl = document.getElementById('modal-root');

  const mountSurface = (sid) => {
    panelObs.set({ activePanelId: null });
    panelTitleEl.textContent = '原生会话视图 · ' + sid;
    setTimeout(() => {
      mountedObs.set(sid);
      rightbarEl.hidden = false;
      document.getElementById('rb-surface').textContent = 'mounted: ' + sid;
    }, 20);
  };

  const sidebarRight = {
    mounted: mountedObs,
    retain: (sid) => new Promise((resolve) => setTimeout(() => resolve(() => undefined), 25)),
    openResource(address) {
      const sid = mountedObs.getSnapshot();
      if (!sid) throw new Error('sidebarRight: no session surface is mounted');
      document.getElementById('rb-title').textContent = '文档预览：reboot-session-audit-2026-12-29.html';
      document.getElementById('rb-uri').textContent = address;
      document.getElementById('rb-body').textContent = '已成功通过原生 DSH 右侧栏加载并渲染 HTML 报告预览（无报错弹窗）。';
      window.__E2E_OPENED.push({ sid, address });
    },
    openTab() {},
    openContent() {},
    openResourceIn() {},
    openTabIn() {}
  };

  const services = new Map([
    ['layout', { panelInfo: panelObs, selectPanel: (id) => { panelObs.set({ activePanelId: id }); if (id !== null) { mountedObs.set(undefined); rightbarEl.hidden = true; } } }],
    ['sidebarRight', sidebarRight],
    ['sessions', { list: sessionsObs, refresh: async () => undefined }],
    ['workspaces', { list: workspacesObs }],
    ['uiSession', { adapter: { current: currentSessionObs } }],
    ['uiWorkspace', { openSession: (sid) => { currentSessionObs.set({ key: sid }); mountSurface(sid); } }]
  ]);

  const ctx = {
    get: (k) => services.get(k),
    slots: { inject: () => () => undefined, register: () => () => undefined },
    inject: (deps, cb) => { if (deps.includes('sidebarRight')) cb(ctx); },
    effect: (fn) => fn() ?? (() => undefined)
  };

  window.__E2E_OPENED = [];
  window.__E2E_ERRORS = [];
  window.__INSTALL_PLUGIN = () => {
    const plugin = window.__REGISTERED_PLUGIN.factory(() => ({
      createElement: () => null, Fragment: Symbol('F'),
      useState: (v) => [v, () => undefined], useEffect: () => undefined,
      useRef: (v) => ({ current: v }), useMemo: (f) => f(), useCallback: (f) => f
    }));
    plugin.apply(ctx);
  };

  const showErrorModal = (msg) => {
    modalRootEl.textContent = '';
    const bg = document.createElement('div');
    bg.className = 'modal-backdrop';
    bg.setAttribute('data-e2e-error-dialog', 'true');
    const box = document.createElement('div');
    box.className = 'modal';
    const h = document.createElement('h3');
    h.textContent = '无法打开文件';
    const p = document.createElement('p');
    p.textContent = msg;
    box.appendChild(h);
    box.appendChild(p);
    bg.appendChild(box);
    modalRootEl.appendChild(bg);
  };

  document.getElementById('report-link').addEventListener('click', () => {
    const uri = 'dsh-resource://file/session/sess-pm-hidden/D:/DSHPixelManagerPanel/docs/reports/reboot-session-audit-2026-12-29.html';
    Promise.resolve()
      .then(() => sidebarRight.openResource(uri))
      .catch((err) => {
        window.__E2E_ERRORS.push(err.message);
        showErrorModal(err.message);
      });
  });

  window.__CLEAR_MODAL = () => { modalRootEl.textContent = ''; };
</script>
</body>
</html>`;

  const wrappedClientJs = `window.__ModuleLoader__ = { load(entry) { window.__REGISTERED_PLUGIN = entry; } };\n${clientJs}`;
  const server = http.createServer((req, res) => {
    if (req.url === '/client.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(wrappedClientJs);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-sr-chrome-'));

  const chrome = spawn(
    browserPath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let ws;
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Chrome DevTools startup timeout')), 12000);
      chrome.stderr.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      chrome.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early (${code})`));
      });
    });

    const httpBase = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '');
    const targets = await (await fetch(`${httpBase}/json/list`)).json();
    const pageTarget = targets.find((t) => t.type === 'page') ?? targets[0];
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'No CDP page target found');

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let seq = 1;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });

    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = seq++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });

    const evalJs = async (expression) => {
      const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) throw new Error(`Page eval error: ${JSON.stringify(res.exceptionDetails)}`);
      return res.result?.value;
    };

    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
    await waitUntil(async () => false, 100).catch(() => undefined);
    for (let i = 0; i < 40; i++) {
      const ready = await evalJs('Boolean(window.__INSTALL_PLUGIN)');
      if (ready) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // Control: click BEFORE installing plugin bridge -> reproduces exact error modal
    await evalJs('document.getElementById("report-link").click()');
    await new Promise((r) => setTimeout(r, 80));
    const beforeState = await evalJs(`({
      errors: window.__E2E_ERRORS.slice(),
      hasModal: Boolean(document.querySelector('[data-e2e-error-dialog]')),
      opened: window.__E2E_OPENED.length
    })`);
    assert.equal(beforeState.hasModal, true, 'Control click before bridge should show error modal');
    assert.match(beforeState.errors[0] ?? '', /sidebarRight: no session surface is mounted/);
    assert.equal(beforeState.opened, 0);

    // Install real built dist/client/client.js plugin bridge and click again
    await evalJs('window.__CLEAR_MODAL(); window.__INSTALL_PLUGIN(); document.getElementById("report-link").click();');
    let afterState = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      afterState = await evalJs(`({
        hasModal: Boolean(document.querySelector('[data-e2e-error-dialog]')),
        opened: window.__E2E_OPENED.slice(),
        rightbarHidden: document.getElementById('rightbar').hidden,
        rbTitle: document.getElementById('rb-title').textContent
      })`);
      if (afterState.opened.length === 1) break;
    }
    assert.equal(afterState.hasModal, false, 'Clicking file link after bridge must NOT open error dialog');
    assert.equal(afterState.rightbarHidden, false, 'Right sidebar surface must become visible');
    assert.equal(afterState.opened.length, 1);
    assert.equal(afterState.opened[0].sid, 'sess-ws-main');
    assert.match(afterState.rbTitle, /reboot-session-audit-2026-12-29\.html/);

    const shotOut = process.env['SAVE_SCREENSHOT_PATH'];
    if (shotOut) {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      fs.mkdirSync(path.dirname(shotOut), { recursive: true });
      fs.writeFileSync(shotOut, Buffer.from(shot.data, 'base64'));
    }
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    chrome.kill();
    server.close();
    await new Promise((r) => setTimeout(r, 150));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Windows Chrome child processes may release temp profile handles slightly after kill.
    }
  }
}

await testPmChatLinkReusesSelectedNativeSessionSurface();
await testPostRebootNoSelectedSessionSelectsWorkspaceSession();
await testPostRebootEmptyWorkspaceConnectsBlankSession();
await testDeskSessionOpensOwnNativeSurface();
await testMultipleEntrypointsContextMenuAndTabs();
await testFallbackToVerifiedDesktopOpenAndSecurityChecks();
await testNativeSessionAndOtherPanelsPassThroughAndDisposeRestores();
await testBuiltClientBundleWiresSidebarRightBridge();
await testRealChromeFileLinkClickBeforeAndAfterBridge();

console.log('[PASS] All 9 sidebarRight compatibility bridge regression scenarios (including real Chrome DOM click) passed.');
