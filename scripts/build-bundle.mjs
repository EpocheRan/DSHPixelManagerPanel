import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const nodeBin = process.execPath;
const tscBin = path.resolve(root, 'node_modules/typescript/bin/tsc');
const distDir = path.resolve(root, 'dist');
const tmpClientDir = path.resolve(root, '.tmp-client-cjs');

// 1. Clean & compile full Host + shared ESM output into dist/
fs.rmSync(distDir, { recursive: true, force: true });
execFileSync(nodeBin, [tscBin, '--outDir', 'dist'], { stdio: 'inherit', cwd: root });

// 2. Compile Client subset + dependency-free bento-core to CommonJS in a temp dir
fs.rmSync(tmpClientDir, { recursive: true, force: true });
const clientEntries = [
  'src/contracts/snapshot-delta.ts',
  'src/layout/bento-core.ts',
  'src/client/types.ts',
  'src/client/icons.ts',
  'src/client/provider-icons.data.ts',
  'src/client/provider-icons.mapping.ts',
  'src/client/provider-icons.ts',
  'src/client/task-drawer-layout.ts',
  'src/client/studio-ui-state.ts',
  'src/client/styles.ts',
  'src/client/worktree-palette.ts',
  'src/client/merge-ui-state.ts',
  'src/client/api.ts',
  'src/client/session-viewing.ts',
  'src/client/desk-lifecycle.ts',
  'src/client/task-timer.ts',
  'src/client/sidebar-right-bridge.ts',
  'src/client/components/SidebarEntry.ts',
  'src/client/components/PmTimelineMinimap.ts',
  'src/client/components/NativeConversationHost.ts',
  'src/client/components/PixelStudioCanvas.ts',
  'src/client/components/TaskDrawer.ts',
  'src/client/components/TaskModelPicker.ts',
  'src/client/components/PixelSettingsSection.ts',
  'src/client/components/PmDeliverableTray.ts',
  'src/client/status-record-table.ts',
  'src/client/components/PmHistorySnapshotDrawer.ts',
  'src/client/components/PmWorkbench.ts',
  'src/client/components/StudioMainPanel.ts',
  'src/client/index.ts'
];

execFileSync(
  nodeBin,
  [
    tscBin,
    '--target',
    'ES2023',
    '--module',
    'CommonJS',
    '--moduleResolution',
    'Node',
    '--strict',
    '--skipLibCheck',
    '--esModuleInterop',
    '--rootDir',
    'src',
    '--outDir',
    '.tmp-client-cjs',
    ...clientEntries
  ],
  { stdio: 'inherit', cwd: root }
);

// 3. Collect compiled CJS modules and emit self-contained window.__ModuleLoader__.load bundle
function walkJsFiles(dir, baseDir = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkJsFiles(full, baseDir));
    } else if (entry.name.endsWith('.js')) {
      const rel = path.relative(baseDir, full).replace(/\\/g, '/');
      out.push({ id: rel, code: fs.readFileSync(full, 'utf8') });
    }
  }
  return out;
}

const modules = walkJsFiles(tmpClientDir);
fs.rmSync(tmpClientDir, { recursive: true, force: true });

const moduleTableLines = modules.map(
  ({ id, code }) => `  ${JSON.stringify(id)}: function(require, module, exports) {\n${code}\n  }`
);

const bundleSource = `// Auto-generated DSH Web Client module for dsh-pixel-manager-panel
window.__ModuleLoader__.load({
  id: 'dsh-pixel-manager-panel',
  factory(hostRequire) {
    const React = hostRequire('react');
    const modules = {
${moduleTableLines.join(',\n')}
    };
    const cache = Object.create(null);
    function normalizeId(fromId, spec) {
      if (!spec.startsWith('.')) return spec;
      const baseParts = fromId.split('/').slice(0, -1);
      for (const seg of spec.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') baseParts.pop();
        else baseParts.push(seg);
      }
      let resolved = baseParts.join('/');
      if (!resolved.endsWith('.js')) resolved += '.js';
      return resolved;
    }
    function localRequire(fromId, spec) {
      if (spec === 'react') return React;
      const targetId = normalizeId(fromId, spec);
      if (cache[targetId]) return cache[targetId].exports;
      const fn = modules[targetId];
      if (!fn) throw new Error('[dsh-pixel-manager-panel] Missing bundled client module: ' + targetId);
      const mod = { exports: {} };
      cache[targetId] = mod;
      fn((nextSpec) => localRequire(targetId, nextSpec), mod, mod.exports);
      return mod.exports;
    }
    const entry = localRequire('client/index.js', './index.js');
    return entry.createClientPlugin(React);
  }
});
`;

const clientOutPath = path.join(distDir, 'client', 'client.js');
fs.mkdirSync(path.dirname(clientOutPath), { recursive: true });
fs.writeFileSync(clientOutPath, bundleSource, 'utf8');

// 4. Syntax check emitted client bundle
new Function('window', bundleSource);

// 5. Verify no forbidden Emoji or raw HTML sinks leaked into client bundle
const emojiMatch = bundleSource.match(/\p{Extended_Pictographic}/gu);
if (emojiMatch) {
  throw new Error(`[build-bundle] Emoji found in dist/client/client.js: ${emojiMatch.join(', ')}`);
}
if (/\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML\s*\(/.test(bundleSource)) {
  throw new Error('[build-bundle] Forbidden raw HTML sink found in dist/client/client.js');
}

console.log(
  `[OK] Built DSH bundle: dist/host/index.js + dist/client/client.js (${modules.length} client modules, ${bundleSource.length} bytes)`
);
