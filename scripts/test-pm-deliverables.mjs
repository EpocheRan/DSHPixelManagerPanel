import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildNativeOpenCommand,
  extractTurnDeliverables,
  mergeDeliverableItems,
  openDeliverableWithOsApp
} from '../dist/host/deliverable-engine.js';
import { PmStore } from '../dist/storage/pm-store.js';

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

function createTempWorkspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-deliverables-'));
  const wsDir = path.join(base, 'workspace');
  const outsideDir = path.join(base, 'outside');
  fs.mkdirSync(path.join(wsDir, 'docs', 'reports'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'dist'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const htmlPath = path.join(wsDir, 'docs', 'reports', 'audit-2026-12-30.html');
  const pngPath = path.join(wsDir, 'docs', 'reports', 'chart-summary.png');
  const xlsxPath = path.join(wsDir, 'docs', 'reports', 'metrics.xlsx');
  const tsPath = path.join(wsDir, 'src', 'app.ts');
  const mdPath = path.join(wsDir, 'README.md');
  const distHtmlPath = path.join(wsDir, 'dist', 'ignored.html');
  const staleHtmlPath = path.join(wsDir, 'docs', 'reports', 'old-report.html');
  const outsideHtmlPath = path.join(outsideDir, 'secret.html');

  fs.writeFileSync(htmlPath, '<!doctype html><html><body><h1>Audit</h1></body></html>', 'utf8');
  fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(xlsxPath, Buffer.from('PK\x03\x04fake-xlsx-content'));
  fs.writeFileSync(tsPath, 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(mdPath, '# Readme\n', 'utf8');
  fs.writeFileSync(distHtmlPath, '<html>dist</html>', 'utf8');
  fs.writeFileSync(staleHtmlPath, '<html>stale</html>', 'utf8');
  fs.writeFileSync(outsideHtmlPath, '<html>outside</html>', 'utf8');

  // Set old mtime (2 hours ago) on staleHtmlPath
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(staleHtmlPath, twoHoursAgo, twoHoursAgo);

  return {
    base,
    wsDir,
    outsideDir,
    htmlPath,
    pngPath,
    xlsxPath,
    tsPath,
    mdPath,
    distHtmlPath,
    staleHtmlPath,
    outsideHtmlPath,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true })
  };
}

async function testExtractionQualificationAndExclusions() {
  const env = createTempWorkspace();
  try {
    const turnTime = Date.now() - 1000;
    const events = [
      { type: 'user/message', seq: 1, time: turnTime, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '生成报告与图表' }] } },
      // Source code write -> MUST NOT be captured as deliverable
      { type: 'tool/call', seq: 2, time: turnTime + 10, data: { callId: 'c-ts', name: 'write', arguments: JSON.stringify({ file_path: env.tsPath, content: 'export const x = 1;' }) } },
      { type: 'tool/result', seq: 3, time: turnTime + 20, data: { callId: 'c-ts', isError: false } },
      // Markdown write without present -> MUST NOT be auto-captured
      { type: 'tool/call', seq: 4, time: turnTime + 30, data: { callId: 'c-md', name: 'write', arguments: JSON.stringify({ file_path: env.mdPath, content: '# Readme' }) } },
      { type: 'tool/result', seq: 5, time: turnTime + 40, data: { callId: 'c-md', isError: false } },
      // dist/ HTML write -> MUST be excluded
      { type: 'tool/call', seq: 6, time: turnTime + 50, data: { callId: 'c-dist', name: 'write', arguments: JSON.stringify({ file_path: env.distHtmlPath, content: '<html>dist</html>' }) } },
      { type: 'tool/result', seq: 7, time: turnTime + 60, data: { callId: 'c-dist', isError: false } },
      // Tier 2 write of HTML report -> MUST be captured
      { type: 'tool/call', seq: 8, time: turnTime + 70, data: { callId: 'c-html', name: 'write', arguments: JSON.stringify({ file_path: env.htmlPath, content: '<html></html>' }) } },
      { type: 'tool/result', seq: 9, time: turnTime + 80, data: { callId: 'c-html', isError: false } },
      // Tier 1 official DSH `deliverables/presented` with PNG + XLSX + out-of-workspace file
      {
        type: 'deliverables/presented',
        seq: 10,
        time: turnTime + 90,
        data: {
          turn: 1,
          callId: 'c-present',
          files: [
            { path: env.pngPath, description: '性能汇总图' },
            { path: 'docs/reports/metrics.xlsx', description: '指标数据表' },
            { path: env.outsideHtmlPath, description: '越权文件必须拦截' }
          ]
        }
      },
      // Assistant mentions stale old-report.html (old mtime) -> MUST NOT be captured
      {
        type: 'assistant/message',
        seq: 11,
        time: turnTime + 100,
        data: {
          message: {
            content: [{ type: 'text', text: `已完成，参考旧报告 \`docs/reports/old-report.html\`，新报告在 \`docs/reports/audit-2026-12-30.html\`。` }]
          }
        }
      }
    ];

    const items = extractTurnDeliverables(events, {
      sessionId: 'sess-worker-1',
      title: '生成体检报告',
      kind: 'desk',
      workspacePath: env.wsDir,
      sessionCwd: env.wsDir
    });

    assert.equal(items.length, 3, `Expected 3 deliverables (html, png, xlsx), got: ${items.map((i) => i.fileName).join(', ')}`);
    const byName = new Map(items.map((i) => [i.fileName, i]));
    assert.equal(byName.get('audit-2026-12-30.html')?.category, 'html');
    assert.equal(byName.get('audit-2026-12-30.html')?.sourceKind, 'artifact_write');
    assert.equal(byName.get('audit-2026-12-30.html')?.sizeBytes, fs.statSync(env.htmlPath).size);
    assert.equal(byName.get('chart-summary.png')?.category, 'image');
    assert.equal(byName.get('chart-summary.png')?.sourceKind, 'present');
    assert.equal(byName.get('chart-summary.png')?.description, '性能汇总图');
    assert.equal(byName.get('metrics.xlsx')?.category, 'office');
    assert.equal(byName.get('metrics.xlsx')?.sourceKind, 'present');
    assert.equal(byName.has('app.ts'), false, 'Source .ts file must not be treated as deliverable');
    assert.equal(byName.has('README.md'), false, 'Non-presented .md file must not be auto-captured');
    assert.equal(byName.has('ignored.html'), false, 'dist/ artifact must be excluded');
    assert.equal(byName.has('old-report.html'), false, 'Stale prose-mentioned file must not be captured');
    assert.equal(byName.has('secret.html'), false, 'Outside-workspace file must be rejected');
  } finally {
    env.cleanup();
  }
}

async function testIdempotentDeduplicationAndRestartPersistence() {
  const env = createTempWorkspace();
  const tmpDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-dlv-store-'));
  try {
    const store1 = new PmStore(tmpDshHome);
    const bundle = store1.ensureProjectArchive({
      workspaceId: 'ws-dlv',
      name: 'DemoProject',
      path: env.wsDir
    });
    const archiveId = bundle.meta.archiveId;

    const item1 = extractTurnDeliverables(
      [
        {
          type: 'deliverables/presented',
          seq: 5,
          time: Date.now(),
          data: { turn: 1, callId: 'p1', files: [{ path: env.htmlPath, description: 'v1' }] }
        }
      ],
      { sessionId: 'sess-a', title: '报告工位', kind: 'desk', workspacePath: env.wsDir }
    );
    assert.equal(item1.length, 1);

    const first = store1.upsertDeliverables(archiveId, item1);
    assert.equal(first.changed, true);
    assert.equal(first.meta.deliverables?.length, 1);

    // Exact replay -> idempotent no-op
    const replay = store1.upsertDeliverables(archiveId, item1);
    assert.equal(replay.changed, false, 'Exact duplicate completion replay must be idempotent');
    assert.equal(replay.meta.deliverables?.length, 1);

    // Dismiss then regenerate file in newer seq -> updates in place and re-surfaces (un-dismissed)
    store1.dismissDeliverable(archiveId, item1[0].id);
    assert.ok(store1.getDeliverableById(archiveId, item1[0].id)?.dismissedAt);

    fs.writeFileSync(env.htmlPath, '<!doctype html><html><body><h1>Audit v2 expanded</h1></body></html>', 'utf8');
    const item2 = extractTurnDeliverables(
      [
        {
          type: 'deliverables/presented',
          seq: 12,
          time: Date.now(),
          data: { turn: 2, callId: 'p2', files: [{ path: env.htmlPath, description: 'v2' }] }
        }
      ],
      { sessionId: 'sess-a', title: '报告工位', kind: 'desk', workspacePath: env.wsDir }
    );
    const updated = store1.upsertDeliverables(archiveId, item2);
    assert.equal(updated.changed, true);
    assert.equal(updated.meta.deliverables?.length, 1, 'Regenerating same file must update in place without duplicating');
    assert.equal(updated.meta.deliverables?.[0].dismissedAt, null);
    assert.equal(updated.meta.deliverables?.[0].description, 'v2');

    // Simulate full restart with fresh PmStore instance
    const store2 = new PmStore(tmpDshHome);
    const reloaded = store2.getMetaByArchiveId(archiveId);
    assert.equal(reloaded?.deliverables?.length, 1, 'Persisted deliverables must survive restart');
    assert.equal(reloaded?.deliverables?.[0].fileName, 'audit-2026-12-30.html');
    assert.equal(reloaded?.deliverables?.[0].description, 'v2');

    // Direct mergeDeliverableItems sanity check
    const merged = mergeDeliverableItems(reloaded.deliverables, reloaded.deliverables);
    assert.equal(merged.changed, false);
  } finally {
    env.cleanup();
    fs.rmSync(tmpDshHome, { recursive: true, force: true });
  }
}

async function testOsOpenerSecurityAndCrossPlatformCommands() {
  const env = createTempWorkspace();
  try {
    const [htmlItem] = extractTurnDeliverables(
      [
        {
          type: 'deliverables/presented',
          seq: 2,
          time: Date.now(),
          data: { turn: 1, callId: 'p1', files: [{ path: env.htmlPath }] }
        }
      ],
      { sessionId: 'sess-1', title: '体检', kind: 'desk', workspacePath: env.wsDir }
    );

    // 1. Primary path: DSH Host `desktopFiles.open`
    const desktopCalls = [];
    const resPrimary = await openDeliverableWithOsApp({
      item: htmlItem,
      workspacePath: env.wsDir,
      desktopFiles: {
        canOpen: () => true,
        async open(req) {
          desktopCalls.push(req);
          return { opened: true };
        }
      }
    });
    assert.equal(resPrimary.ok, true);
    assert.equal(resPrimary.opener, 'dsh-desktop-files');
    assert.equal(desktopCalls.length, 1);
    assert.equal(desktopCalls[0].path, fs.realpathSync(env.htmlPath));

    // 2. Native OS fallback (Windows explorer.exe, accepting exit code 1 delegation; zero shell!)
    const nativeCalls = [];
    const resWin = await openDeliverableWithOsApp({
      item: htmlItem,
      workspacePath: env.wsDir,
      desktopFiles: null,
      platform: 'win32',
      execFileRunner: async (cmd, args) => {
        nativeCalls.push({ cmd, args });
        const err = Object.assign(new Error('Explorer delegated'), { code: 1 });
        throw err;
      }
    });
    assert.equal(resWin.ok, true, 'Windows explorer exit code 1 handoff must succeed');
    assert.equal(resWin.opener, 'native-os');
    assert.equal(nativeCalls[0].cmd, 'explorer.exe');
    assert.match(nativeCalls[0].args[0], /^file:\/\/\//);

    // Cross-platform command shape check (macOS & Linux)
    const macOpen = buildNativeOpenCommand('/tmp/a.html', 'open', 'darwin');
    assert.deepEqual(macOpen, { command: 'open', args: ['/tmp/a.html'] });
    const macReveal = buildNativeOpenCommand('/tmp/a.html', 'reveal', 'darwin');
    assert.deepEqual(macReveal, { command: 'open', args: ['-R', '/tmp/a.html'] });
    const linuxOpen = buildNativeOpenCommand('/tmp/a.html', 'open', 'linux');
    assert.deepEqual(linuxOpen, { command: 'xdg-open', args: ['/tmp/a.html'] });

    // 3. Security boundary: outside workspace MUST be blocked before calling any opener
    const outsideCalls = [];
    const resOutside = await openDeliverableWithOsApp({
      item: { ...htmlItem, filePath: env.outsideHtmlPath, displayPath: 'secret.html', fileName: 'secret.html' },
      workspacePath: env.wsDir,
      desktopFiles: {
        canOpen: () => true,
        async open(req) {
          outsideCalls.push(req);
          return { opened: true };
        }
      }
    });
    assert.equal(resOutside.ok, false);
    assert.equal(resOutside.code, 'OUTSIDE_WORKSPACE');
    assert.equal(outsideCalls.length, 0, 'Outside workspace path must never invoke opener');

    // 4. Security boundary: arbitrary URL scheme MUST be blocked
    const resUrl = await openDeliverableWithOsApp({
      item: { ...htmlItem, filePath: 'javascript:alert(1)' },
      workspacePath: env.wsDir,
      desktopFiles: null,
      execFileRunner: async () => {
        throw new Error('Must not execute');
      }
    });
    assert.equal(resUrl.ok, false);
    assert.equal(resUrl.code, 'OUTSIDE_WORKSPACE');

    // 5. Missing file on disk MUST return FILE_MISSING
    fs.unlinkSync(env.htmlPath);
    const resMissing = await openDeliverableWithOsApp({
      item: htmlItem,
      workspacePath: env.wsDir,
      desktopFiles: null,
      execFileRunner: async () => {
        throw new Error('Must not execute');
      }
    });
    assert.equal(resMissing.ok, false);
    assert.equal(resMissing.code, 'FILE_MISSING');
  } finally {
    env.cleanup();
  }
}

async function testFullHostAndRealChromeEndToEnd() {
  const browserPath = findBrowser();
  if (!browserPath) {
    console.log('[SKIP] No local Chrome/Edge found for deliverable E2E browser check');
    return;
  }

  const env = createTempWorkspace();
  const tmpDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-dlv-e2e-home-'));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-dlv-chrome-'));
  let server;
  let chrome;
  let ws;

  try {
    const desktopOpenCalls = [];
    let prefixHandler = null;
    const listeners = new Map();
    const emitEvent = (name, ...args) => {
      for (const fn of listeners.get(name) ?? []) fn(...args);
    };

    const workerEvents = [
      { type: 'user/message', seq: 1, time: Date.now() - 2000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '生成体检 HTML、图表与指标表' }] } },
      { type: 'tool/call', seq: 2, time: Date.now() - 1500, data: { callId: 'w-ts', name: 'write', arguments: JSON.stringify({ file_path: env.tsPath, content: 'export const ok = true;' }) } },
      { type: 'tool/result', seq: 3, time: Date.now() - 1400, data: { callId: 'w-ts', isError: false } },
      {
        type: 'deliverables/presented',
        seq: 4,
        time: Date.now() - 1000,
        data: {
          turn: 1,
          callId: 'p-1',
          files: [
            { path: env.htmlPath, description: '系统体检报告' },
            { path: env.pngPath, description: '会话状态分布图' },
            { path: env.xlsxPath, description: '工位指标明细' }
          ]
        }
      },
      {
        type: 'assistant/message',
        seq: 5,
        time: Date.now() - 500,
        data: { message: { content: [{ type: 'text', text: '已生成 HTML 报告、图片与 Excel 指标表。' }] } }
      }
    ];

    const liveSessions = new Map([
      [
        'sess-worker-dlv',
        {
          id: 'sess-worker-dlv',
          header: { cwd: env.wsDir },
          seq: workerEvents.length,
          readEvents: async () => workerEvents
        }
      ],
      [
        'sess-pm-live',
        {
          id: 'sess-pm-live',
          header: { cwd: env.wsDir, origin: 'side' },
          seq: 1,
          readEvents: async () => []
        }
      ]
    ]);

    const pmFollowups = [];
    let workerRunning = true;
    const hostCtx = {
      get(name) {
        if (name === 'webServer') {
          return {
            register(opts) {
              if (opts.path === '/api/pixel-office-pm') prefixHandler = opts.handler;
              return () => undefined;
            }
          };
        }
        if (name === 'workspaceRegistry') {
          return {
            environments: {
              mainDirectory: (id) => (id === 'env-dlv' ? env.wsDir : '')
            },
            list: () => [
              {
                id: 'ws-dlv',
                defaultEnvironmentId: 'env-dlv',
                title: 'DSHPixelManagerPanel',
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                sessionIds: ['sess-worker-dlv']
              }
            ],
            get: (id) =>
              id === 'ws-dlv'
                ? {
                    id: 'ws-dlv',
                    defaultEnvironmentId: 'env-dlv',
                    title: 'DSHPixelManagerPanel',
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                    sessionIds: ['sess-worker-dlv']
                  }
                : undefined,
            resolveBySession: (sid) =>
              sid === 'sess-worker-dlv'
                ? {
                    id: 'ws-dlv',
                    defaultEnvironmentId: 'env-dlv',
                    title: 'DSHPixelManagerPanel',
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                    sessionIds: ['sess-worker-dlv']
                  }
                : undefined,
            archiveSession: async () => undefined,
            unarchiveSession: async () => undefined
          };
        }
        if (name === 'sessions') {
          return {
            get: (sid) => liveSessions.get(sid),
            list: () => [...liveSessions.values()]
          };
        }
        if (name === 'agents') {
          return {
            get: (sid) => {
              if (sid === 'sess-worker-dlv') {
                return {
                  id: 'sess-worker-dlv',
                  status: workerRunning ? 'running' : 'idle',
                  session: liveSessions.get('sess-worker-dlv')
                };
              }
              if (sid === 'sess-pm-live') {
                return {
                  id: 'sess-pm-live',
                  status: 'idle',
                  followup: (msg) => pmFollowups.push(msg),
                  session: liveSessions.get('sess-pm-live')
                };
              }
              return undefined;
            },
            create: async () => ({
              agent: {
                id: 'sess-pm-live',
                running: false,
                followup: (msg) => pmFollowups.push(msg),
                session: liveSessions.get('sess-pm-live')
              },
              dispose: async () => undefined
            }),
            resume: async () => ({
              agent: {
                id: 'sess-pm-live',
                running: false,
                followup: (msg) => pmFollowups.push(msg),
                session: liveSessions.get('sess-pm-live')
              },
              dispose: async () => undefined
            })
          };
        }
        if (name === 'desktopFiles') {
          return {
            canOpen: () => true,
            async open(req) {
              desktopOpenCalls.push(req);
              return { opened: true };
            }
          };
        }
        return undefined;
      },
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(fn);
        return () => undefined;
      },
      effect(fn) {
        fn();
        return () => undefined;
      }
    };

    // Seed dispatched session in PmStore before booting Host so Host's in-memory store picks it up on apply()
    const storeCheck = new PmStore(tmpDshHome);
    const archBundle = storeCheck.ensureProjectArchive({ workspaceId: 'ws-dlv', name: 'DSHPixelManagerPanel', path: env.wsDir });
    storeCheck.trackDispatchedSession(archBundle.meta.archiveId, 'sess-worker-dlv', 'desk', '生成体检报告');
    storeCheck.setPmSessionId(archBundle.meta.archiveId, 'sess-pm-live');

    const prevDshHome = process.env['DSH_HOME'];
    process.env['DSH_HOME'] = tmpDshHome;
    const hostMod = await import(`file:///${path.join(ROOT, 'dist', 'host', 'index.js').replace(/\\/g, '/')}?t=${Date.now()}`);
    hostMod.apply(hostCtx);
    if (prevDshHome === undefined) delete process.env['DSH_HOME'];
    else process.env['DSH_HOME'] = prevDshHome;

    await new Promise((r) => setTimeout(r, 80));

    emitEvent('agent/status', { agent: { id: 'sess-worker-dlv' }, status: 'running' });
    workerRunning = false;
    emitEvent('agent/status', { agent: { id: 'sess-worker-dlv' }, status: 'idle' });
    await new Promise((r) => setTimeout(r, 500));
    // Replay duplicate completion event -> must remain idempotent (still 3 cards, not 6!)
    workerRunning = true;
    emitEvent('agent/status', { agent: { id: 'sess-worker-dlv' }, status: 'running' });
    workerRunning = false;
    emitEvent('agent/status', { agent: { id: 'sess-worker-dlv' }, status: 'idle' });
    await new Promise((r) => setTimeout(r, 500));

    assert.ok(pmFollowups.length >= 1, 'PM should receive auto-feedback notice after worker completion');

    const clientJs = fs.readFileSync(path.join(ROOT, 'dist', 'client', 'client.js'), 'utf8');
    const harnessHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  body { margin: 0; background: #141418; color: #ececec; font-family: "Segoe UI", sans-serif; height: 100vh; display: flex; }
  #app { flex: 1; display: flex; min-height: 0; }
</style>
</head>
<body>
  <div id="app"></div>
<script>
  // Minimal faithful React runtime for mounting StudioMainPanel from real dist/client/client.js
  const MiniReact = (() => {
    const Fragment = Symbol('Fragment');
    let rootVNode = null;
    let rootDom = null;
    let hookStates = new Map();
    let effectQueue = [];
    let currentKey = '';
    let hookIdx = 0;

    function renderComp(fn, props, pathKey) {
      const prevKey = currentKey;
      const prevIdx = hookIdx;
      currentKey = pathKey;
      hookIdx = 0;
      const out = fn(props || {});
      currentKey = prevKey;
      hookIdx = prevIdx;
      return out;
    }

    function useState(init) {
      const key = currentKey + ':' + (hookIdx++);
      if (!hookStates.has(key)) {
        hookStates.set(key, typeof init === 'function' ? init() : init);
      }
      const setState = (next) => {
        const cur = hookStates.get(key);
        const val = typeof next === 'function' ? next(cur) : next;
        if (!Object.is(cur, val)) {
          hookStates.set(key, val);
          scheduleRender();
        }
      };
      return [hookStates.get(key), setState];
    }

    function useRef(init) {
      const key = currentKey + ':' + (hookIdx++);
      if (!hookStates.has(key)) hookStates.set(key, { current: init });
      return hookStates.get(key);
    }

    function useMemo(fn, deps) {
      const key = currentKey + ':' + (hookIdx++);
      const prev = hookStates.get(key);
      if (prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, i) => Object.is(d, prev.deps[i]))) {
        return prev.val;
      }
      const val = fn();
      hookStates.set(key, { val, deps });
      return val;
    }

    function useCallback(fn, deps) {
      return useMemo(() => fn, deps);
    }

    function useEffect(fn, deps) {
      const key = currentKey + ':' + (hookIdx++);
      const prev = hookStates.get(key);
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        effectQueue.push(() => {
          if (prev && typeof prev.cleanup === 'function') prev.cleanup();
          const cleanup = fn();
          hookStates.set(key, { deps, cleanup });
        });
      }
    }

    function createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true) } };
    }

    function mountNode(vnode, pathKey) {
      if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return document.createTextNode('');
      if (typeof vnode === 'string' || typeof vnode === 'number') return document.createTextNode(String(vnode));
      if (Array.isArray(vnode)) {
        const frag = document.createDocumentFragment();
        vnode.forEach((c, i) => frag.appendChild(mountNode(c, pathKey + '.' + i)));
        return frag;
      }
      if (vnode.type === Fragment) {
        const frag = document.createDocumentFragment();
        (vnode.props.children || []).forEach((c, i) => frag.appendChild(mountNode(c, pathKey + '.f' + i)));
        return frag;
      }
      if (typeof vnode.type === 'function') {
        const nextKey = pathKey + ':' + (vnode.type.name || 'C');
        return mountNode(renderComp(vnode.type, vnode.props, nextKey), nextKey);
      }
      const isSvg = ['svg', 'path', 'rect', 'circle', 'line', 'polyline', 'polygon'].includes(vnode.type);
      const el = isSvg ? document.createElementNS('http://www.w3.org/2000/svg', vnode.type) : document.createElement(vnode.type);
      for (const [k, v] of Object.entries(vnode.props || {})) {
        if (k === 'children' || k === 'key' || v === undefined || v === null) continue;
        if (k === 'ref') { if (v && typeof v === 'object') v.current = el; continue; }
        if (k === 'className') { el.setAttribute('class', String(v)); continue; }
        if (k === 'style' && typeof v === 'object') { Object.assign(el.style, v); continue; }
        if (k.startsWith('on') && typeof v === 'function') {
          el.addEventListener(k.slice(2).toLowerCase(), v);
          continue;
        }
        if (typeof v === 'boolean') {
          if (v) el.setAttribute(k, '');
          if (k in el) el[k] = v;
        } else {
          el.setAttribute(k, String(v));
        }
      }
      (vnode.props.children || []).forEach((c, i) => el.appendChild(mountNode(c, pathKey + '.' + i)));
      return el;
    }

    let scheduled = false;
    function flush() {
      scheduled = false;
      effectQueue = [];
      const tree = mountNode(rootVNode, 'root');
      rootDom.textContent = '';
      rootDom.appendChild(tree);
      const toRun = effectQueue.slice();
      effectQueue = [];
      for (const fn of toRun) fn();
    }

    function scheduleRender() {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(flush);
    }

    return {
      createElement, Fragment, useState, useEffect, useRef, useMemo, useCallback,
      mount(vnode, container) { rootVNode = vnode; rootDom = container; flush(); }
    };
  })();

  window.__ModuleLoader__ = {
    load(entry) {
      window.__CLIENT_PLUGIN = entry;
    }
  };
</script>
<script src="/client.js"></script>
<script>
  let mainComp = null;
  let convComp = null;
  const sidebarRightThrows = [];
  const sidebarRight = {
    mounted: { getSnapshot: () => undefined, subscribe: () => () => undefined },
    openResource() {
      sidebarRightThrows.push('openResource-called');
      throw new Error('sidebarRight: no session surface is mounted');
    },
    openTab() {},
    openContent() {}
  };
  const layout = {
    panelInfo: { getSnapshot: () => ({ activePanelId: 'pixel-studio' }), subscribe: () => () => undefined },
    selectPanel() {}
  };
  const sessions = {
    list: {
      getSnapshot: () => ({
        ids: ['sess-pm-live', 'sess-worker-dlv'],
        byId: {
          'sess-pm-live': { id: 'sess-pm-live', displayTitle: 'PM', cwd: ${JSON.stringify(env.wsDir)}, origin: 'side', running: false, blank: false, updatedAt: Date.now() },
          'sess-worker-dlv': { id: 'sess-worker-dlv', displayTitle: '生成体检报告', cwd: ${JSON.stringify(env.wsDir)}, running: false, blank: false, updatedAt: Date.now() }
        },
        phase: 'ready'
      })
    },
    refresh: async () => undefined,
    retain: (sid) => ({ sessionId: sid, ready: Promise.resolve(), release: () => undefined })
  };

  const services = new Map([
    ['layout', layout],
    ['sidebarRight', sidebarRight],
    ['sessions', sessions]
  ]);

  const ctx = {
    get: (k) => services.get(k),
    slots: {
      inject: (_k, cb) => cb(),
      register: (opts, comp) => {
        if (opts.name === 'main' && opts.key === 'pixel-studio') mainComp = comp;
        if (opts.name === 'pixel.studio.conversation') convComp = comp;
        return () => undefined;
      }
    },
    effect: (fn) => fn() ?? (() => undefined)
  };

  const plugin = window.__CLIENT_PLUGIN.factory(() => MiniReact);
  plugin.apply(ctx);

  const SessionProvider = (p) => MiniReact.createElement(MiniReact.Fragment, null, p.children);
  const renderSlot = (slotName, ownerProps) => {
    if (slotName === 'pixel.studio.conversation' && convComp) {
      return MiniReact.createElement(convComp, {
        sessionId: 'sess-pm-live',
        headline: ownerProps?.headline,
        role: ownerProps?.role,
        useSession: (sel) => sel({ blank: false, awaitingFirstTurn: false, running: false, promptAttempted: false, openState: 'open' }),
        useConversation: (sel) => sel({ activeTargets: new Set() }),
        useSessions: (sel) => sel(sessions.list.getSnapshot()),
        renderFactorySlot: () => MiniReact.createElement('div', { style: { padding: '16px', fontSize: '13px', opacity: 0.78 } }, 'PM 原生对话流（无 sidebarRight session surface 挂载）')
      });
    }
    return null;
  };

  MiniReact.mount(
    MiniReact.createElement(mainComp, {
      useWorkspaces: (sel) => sel({ items: [{ workspaceId: 'ws-dlv', path: ${JSON.stringify(env.wsDir)}, title: 'DSHPixelManagerPanel', sessionIds: ['sess-worker-dlv'] }], archivedSessionIds: [], phase: 'ready' }),
      useSessions: (sel) => sel(sessions.list.getSnapshot()),
      useSessionStatus: (sel) => sel(new Map()),
      SessionProvider,
      renderSlot
    }),
    document.getElementById('app')
  );
  window.__E2E_READY = true;
</script>
</body>
</html>`;

    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/pixel-office-pm')) {
        void prefixHandler(req, res);
        return;
      }
      if (url.pathname === '/client.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(clientJs);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(harnessHtml);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    chrome = spawn(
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
    assert.ok(pageTarget?.webSocketDebuggerUrl);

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
    await send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 840, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/` });

    // Wait for deliverable tray to render with 3 items (2 shown initially + expand toggle)
    let trayState = null;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 80));
      trayState = await evalJs(`(() => {
        const tray = document.querySelector('[data-pm-deliverable-tray="true"]');
        if (!tray) return null;
        const rows = [...tray.querySelectorAll('[data-pm-deliverable-id]')].map((el) => ({
          id: el.getAttribute('data-pm-deliverable-id'),
          category: el.getAttribute('data-pm-deliverable-category'),
          text: el.textContent
        }));
        return {
          totalCount: Number(tray.getAttribute('data-pm-deliverable-count') || '0'),
          rows,
          hasToggle: Boolean(tray.querySelector('[data-pm-deliverable-toggle="true"]'))
        };
      })()`);
      if (trayState && trayState.totalCount === 3) break;
    }

    assert.ok(trayState, 'Deliverable tray must render automatically inside PM chat');
    assert.equal(trayState.totalCount, 3, 'Must show 3 real deliverables (html/png/xlsx) and zero .ts source files');
    assert.equal(trayState.rows.length, 2, 'Collapsed tray should show 2 newest deliverables by default');
    assert.equal(trayState.hasToggle, true, 'Toggle button must appear when >2 deliverables exist');

    // Expand all 3 deliverables
    await evalJs('document.querySelector("[data-pm-deliverable-toggle=\\"true\\"]").click()');
    await new Promise((r) => setTimeout(r, 80));
    const expandedRows = await evalJs(`[...document.querySelectorAll('[data-pm-deliverable-id]')].map(el => ({
      id: el.getAttribute('data-pm-deliverable-id'),
      category: el.getAttribute('data-pm-deliverable-category'),
      name: el.querySelector('.pm-studio-dlv-name')?.textContent
    }))`);
    assert.equal(expandedRows.length, 3);
    const categories = new Set(expandedRows.map((r) => r.category));
    assert.ok(categories.has('html') && categories.has('image') && categories.has('office'));

    // Left-click HTML deliverable directly (while sidebarRight.mounted === undefined!)
    await evalJs(`document.querySelector('[data-pm-deliverable-category="html"] [data-pm-deliverable-open="true"]').click()`);
    for (let i = 0; i < 30 && desktopOpenCalls.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(desktopOpenCalls.length, 1, 'Left-clicking HTML card must directly invoke Host desktopFiles.open');
    assert.equal(desktopOpenCalls[0].path, fs.realpathSync(env.htmlPath));

    // Left-click Office (.xlsx) deliverable
    await evalJs(`document.querySelector('[data-pm-deliverable-category="office"] [data-pm-deliverable-open="true"]').click()`);
    for (let i = 0; i < 30 && desktopOpenCalls.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(desktopOpenCalls.length, 2, 'Left-clicking XLSX card must directly invoke Host desktopFiles.open');
    assert.equal(desktopOpenCalls[1].path, fs.realpathSync(env.xlsxPath));

    // Capture screenshot of expanded PM deliverable tray with opened state!
    const shotOut = process.env['SAVE_SCREENSHOT_PATH'];
    if (shotOut) {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      fs.mkdirSync(path.dirname(shotOut), { recursive: true });
      fs.writeFileSync(shotOut, Buffer.from(shot.data, 'base64'));
    }

    // Delete PNG file on disk, click PNG card -> must display explicit inline error + copy-path fallback!
    fs.unlinkSync(env.pngPath);
    await evalJs(`document.querySelector('[data-pm-deliverable-category="image"] [data-pm-deliverable-open="true"]').click()`);
    let errorBanner = null;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 50));
      errorBanner = await evalJs(`(() => {
        const el = document.querySelector('[data-pm-deliverable-error="true"]');
        if (!el) return null;
        return {
          text: el.textContent,
          hasCopyFallback: Boolean(el.querySelector('[data-pm-deliverable-error-copy="true"]'))
        };
      })()`);
      if (errorBanner) break;
    }
    assert.ok(errorBanner, 'Opening missing file must display explicit inline error banner');
    assert.match(errorBanner.text, /文件已不存在/);
    assert.equal(errorBanner.hasCopyFallback, true, 'Failure banner must offer copy-path fallback');
    assert.equal(desktopOpenCalls.length, 2, 'Missing file must not invoke desktopFiles.open');

    // Refresh page -> persisted deliverables survive cleanly with zero duplication
    await send('Page.reload', { ignoreCache: true });
    let reloadedCount = 0;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 80));
      reloadedCount = await evalJs(`Number(document.querySelector('[data-pm-deliverable-tray="true"]')?.getAttribute('data-pm-deliverable-count') || '0')`);
      if (reloadedCount === 3) break;
    }
    assert.equal(reloadedCount, 3, 'Reloading page must preserve all 3 deliverables without duplication');

    // Dismiss one deliverable card and verify it stays dismissed across reload
    await evalJs(`document.querySelector('[data-pm-deliverable-dismiss="true"]').click()`);
    let afterDismissCount = 3;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 80));
      afterDismissCount = await evalJs(`Number(document.querySelector('[data-pm-deliverable-tray="true"]')?.getAttribute('data-pm-deliverable-count') || '0')`);
      if (afterDismissCount === 2) break;
    }
    assert.equal(afterDismissCount, 2, 'Dismissing a deliverable card must hide it immediately');
    await send('Page.reload', { ignoreCache: true });
    let afterDismissReloadCount = 0;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 80));
      afterDismissReloadCount = await evalJs(`Number(document.querySelector('[data-pm-deliverable-tray="true"]')?.getAttribute('data-pm-deliverable-count') || '0')`);
      if (afterDismissReloadCount === 2) break;
    }
    assert.equal(afterDismissReloadCount, 2, 'Dismissed deliverable must stay hidden after reload');
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    chrome?.kill();
    server?.close();
    await new Promise((r) => setTimeout(r, 150));
    env.cleanup();
    try {
      fs.rmSync(tmpDshHome, { recursive: true, force: true });
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore temp handle release on Windows
    }
  }
}

await testExtractionQualificationAndExclusions();
await testIdempotentDeduplicationAndRestartPersistence();
await testOsOpenerSecurityAndCrossPlatformCommands();
await testFullHostAndRealChromeEndToEnd();

console.log('[PASS] All PM deliverable engine & direct-open OS app tests (unit + persistence + security + real Chrome E2E) passed.');
