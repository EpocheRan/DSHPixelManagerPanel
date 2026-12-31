import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// 1. Build full Host + Client bundle into dist/
execFileSync(process.execPath, ['scripts/build-bundle.mjs'], {
  stdio: 'inherit'
});

const distEntry = pathToFileURL(path.resolve(process.cwd(), 'dist/index.js')).href;
const mod = await import(distEntry);

// 2. Verify TypeBox Leader, Task & Bento Grid alignment invariants
const sampleLeaders = [
  { id: 'pm-a', name: 'DSHProductManager', short: 'ProductMgr', accent: '#5b8def', quickQa: null, pmRunning: true, chat: [] },
  { id: 'pm-b', name: 'DSHCortexCV', short: 'CortexCV', accent: '#a78bfa', quickQa: null, chat: [] }
];

const sampleTasks = Array.from({ length: 4 }, (_, i) => ({
  id: `t-${i}`,
  pmId: 'pm-a',
  status: i === 0 ? 'error' : 'running',
  subagents: i,
  title: `任务 ${i + 1}`,
  progress: '执行中',
  logs: []
}));

sampleLeaders.forEach((l) => mod.assertValidContract(mod.PmLeaderSchema, l, l.id));
sampleTasks.forEach((t) => mod.assertValidContract(mod.OfficeTaskSchema, t, t.id));
mod.assertValidContract(
  mod.StudioUiStateSchema,
  { version: 1, pixelScale: 1.75, drawerExpanded: false, drawerExpandedHeight: 250 },
  'StudioUiState'
);
mod.assertValidContract(
  mod.PmAttachmentBatchSchema,
  {
    sourceSessionId: 'pm-sess-1',
    sourceTurn: 1,
    sourceSeq: 4,
    capturedAt: new Date().toISOString(),
    images: [{ attachmentId: 'img-1', mediaType: 'image/png', name: 'shot.png', bytes: 1024 }],
    files: [{ attachmentId: 'file-1', name: 'spec.txt', bytes: 128 }]
  },
  'PmAttachmentBatch'
);
mod.assertValidContract(
  mod.ForwardedAttachmentsSummarySchema,
  {
    images: 1,
    files: 1,
    skippedImages: 0,
    skippedFiles: 0,
    source: 'prior_turn',
    sourceSessionId: 'pm-sess-1',
    sourceTurn: 1,
    sourceSeq: 4,
    turnsAgo: 1
  },
  'ForwardedAttachmentsSummary'
);

// PM stop-loss controls (stop_session / revoke_desk): input + result contracts
for (const action of mod.PM_STUDIO_ACTIONS) {
  mod.assertValidContract(mod.PmStudioActionSchema, action, 'PmStudioAction');
}
if (!mod.PM_STUDIO_ACTIONS.includes('stop_session') || !mod.PM_STUDIO_ACTIONS.includes('revoke_desk')) {
  throw new Error('PM_STUDIO_ACTIONS must expose stop_session and revoke_desk');
}
mod.assertValidContract(
  mod.PmStopSessionInputSchema,
  { action: 'stop_session', pmId: 'pm-a', sessionId: 'sess-desk-1' },
  'PmStopSessionInput'
);
const stopResultSample = {
  ok: true,
  async: false,
  action: 'stop_session',
  status: 'stopped',
  sessionId: 'sess-desk-1',
  requestedSessionId: 'sess-desk-1',
  workspaceName: 'Demo',
  kind: 'desk',
  title: '修复登录',
  stop: { turnCancelled: true, killedJobs: 1, jobsStillStopping: 0, interruptedSubagents: 0, droppedQueuedPrompts: 0 },
  worktreeBranch: 'pm/fix-login',
  nextStep: '会话已停止'
};
mod.assertValidContract(mod.PmStopSessionResultSchema, stopResultSample, 'PmStopSessionResult');
mod.assertValidContract(
  mod.PmRevokeDeskInputSchema,
  { action: 'revoke_desk', pmId: 'pm-a', sessionId: 'sess-desk-1', confirmUnmerged: true },
  'PmRevokeDeskInput'
);
const revokeResultSample = {
  ok: false,
  async: false,
  action: 'revoke_desk',
  status: 'blocked',
  sessionId: 'sess-desk-1',
  workspaceName: 'Demo',
  stop: { turnCancelled: true, killedJobs: 0, jobsStillStopping: 0, interruptedSubagents: 0, droppedQueuedPrompts: 0 },
  worktree: {
    hadWorktree: true,
    branch: 'pm/fix-login',
    worktreeRemoved: false,
    branchDeleted: false,
    aheadCommits: 0,
    dirtyFiles: 2
  },
  cleanup: {
    sessionArchived: false,
    canvasCleared: false,
    readStateCleared: false,
    awaitingCleared: false,
    feedbackEventsCleared: 0,
    messageEnvelopesCleared: 0,
    cardsRemoved: 0
  },
  blocked: true,
  code: 'UNCOMMITTED_CHANGES',
  error: '存在未提交改动',
  dirtyPaths: ['src/a.ts', 'src/b.ts'],
  nextStep: '等待人工决策'
};
mod.assertValidContract(mod.PmRevokeDeskResultSchema, revokeResultSample, 'PmRevokeDeskResult');
for (const [label, schema, payload] of [
  ['PmStopSessionResult', mod.PmStopSessionResultSchema, { ...stopResultSample, status: 'silently_ok' }],
  ['PmRevokeDeskResult', mod.PmRevokeDeskResultSchema, { ...revokeResultSample, status: 'silently_ok' }]
]) {
  let rejected = false;
  try {
    mod.assertValidContract(schema, payload, label);
  } catch {
    rejected = true;
  }
  if (!rejected) {
    throw new Error(`${label} must reject an unknown status (no silent success)`);
  }
}

// Engine-level dispatch dedup / redispatch ledger contracts
mod.assertValidContract(
  mod.TaskFingerprintSchema,
  { key: 't:0a1b2c3d4e5f60718293a4b5c6d7e8f901234567', basis: 'title', label: '修复登录' },
  'TaskFingerprint'
);
for (const failureClass of ['self_healable', 'not_self_healable', 'unknown']) {
  mod.assertValidContract(mod.TaskFailureClassSchema, failureClass, 'TaskFailureClass');
}
const ledgerSample = {
  fingerprint: 't:0a1b2c3d4e5f60718293a4b5c6d7e8f901234567',
  title: '修复登录',
  mutationClass: 'repo_mutation',
  attempts: [
    {
      sessionId: 'sess-desk-1',
      dispatchedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      outcome: 'failed',
      failureReason: 'HTTP 429 rate limit exceeded',
      failureClass: 'self_healable',
      branch: 'pm/fix-login',
      artifactPaths: ['docs/reports/login.html']
    },
    {
      sessionId: 'sess-desk-2',
      dispatchedAt: new Date().toISOString(),
      outcome: 'running',
      redispatchOf: 'sess-desk-1',
      redispatchReason: 'HTTP 429 rate limit exceeded'
    }
  ],
  redispatchCount: 1
};
mod.assertValidContract(mod.TaskDispatchLedgerEntrySchema, ledgerSample, 'TaskDispatchLedgerEntry');
mod.assertValidContract(
  mod.TaskDispatchDuplicateRefSchema,
  { sessionId: 'sess-desk-1', title: '修复登录', status: 'running' },
  'TaskDispatchDuplicateRef'
);
{
  let rejected = false;
  try {
    mod.assertValidContract(
      mod.TaskDispatchLedgerEntrySchema,
      { ...ledgerSample, attempts: [{ ...ledgerSample.attempts[0], outcome: 'silently_ok' }] },
      'TaskDispatchLedgerEntry'
    );
  } catch {
    rejected = true;
  }
  if (!rejected) {
    throw new Error('TaskDispatchLedgerEntry must reject an unknown attempt outcome (no silent success)');
  }
}
mod.assertValidContract(
  mod.PmAutoFeedbackEventSchema,
  {
    id: 'fb-1',
    kind: 'desk_done',
    sessionId: 'sess-desk-1',
    title: '优化 PM 聊天栏',
    summary: '工位「优化 PM 聊天栏」已完成',
    deliverableCount: 1,
    createdAt: new Date().toISOString()
  },
  'PmAutoFeedbackEvent'
);
mod.assertValidContract(
  mod.DeliverablePreviewResponseSchema,
  {
    ok: true,
    fileName: 'report.html',
    displayPath: 'docs/reports/report.html',
    category: 'html',
    mimeType: 'text/html',
    sizeBytes: 1024,
    contentKind: 'html',
    content: '<!doctype html><html></html>',
    truncated: false
  },
  'DeliverablePreviewResponse'
);

const res = mod.computeBentoPodLayouts(sampleLeaders, sampleTasks, {
  podW: 132,
  podH: 58,
  gapX: 8,
  gapY: 8,
  padTop: 38,
  gridStartX: 10,
  gridCols: 3
});

const pmA = res.layouts.find((x) => x.leaderId === 'pm-a');
const pmB = res.layouts.find((x) => x.leaderId === 'pm-b');
if (!pmA || pmA.colSpan !== 2 || pmA.desksPerRow !== 8 || !pmB || pmB.col !== 2 || pmB.row !== 0) {
  throw new Error(`Unexpected Bento grid layout: ${JSON.stringify(res.layouts)}`);
}

// 3. Verify controlled prompt registry & loader
if (!Array.isArray(mod.PROMPT_REGISTRY) || mod.PROMPT_REGISTRY.length < 2) {
  throw new Error('PROMPT_REGISTRY must contain registered prompts');
}
const promptChars = mod.verifyAllManagedPrompts();
if (promptChars <= 0 || promptChars > mod.GLOBAL_PROMPT_MAX_CHARS) {
  throw new Error(`Invalid prompt total chars: ${promptChars}`);
}

// 4. Verify v4 Context Governor (DSH owns compaction; plugin handoffs only when compactionCount >= 1 && ratio >= 80%)
const dNoCompact = mod.evaluateContextGovernance({
  pressureTokens: 82000,
  contextWindow: 100000,
  compactionCount: 0
});
if (dNoCompact.action !== 'none') {
  throw new Error(`Expected none when DSH has not compacted yet, got ${dNoCompact.action}`);
}

const dLoopWarn = mod.evaluateContextGovernance({
  pressureTokens: 50000,
  contextWindow: 100000,
  compactionCount: 0,
  toolErrorLoop: true
});
if (dLoopWarn.action !== 'warn') {
  throw new Error(`Expected warn on tool error loop, got ${dLoopWarn.action}`);
}

const dForcedHandoff = mod.evaluateContextGovernance({
  pressureTokens: 82000,
  contextWindow: 100000,
  compactionCount: 1
});
if (dForcedHandoff.action !== 'handoff') {
  throw new Error(`Expected handoff when compacted >= 1 and ratio >= 80%, got ${dForcedHandoff.action}`);
}

const packetText = mod.formatHandoffPacketMarkdown({
  goal: '完成 M1-M3 工程落地',
  gitRef: 'main@abc1234',
  completed: ['已搭建存储底座'],
  decisions: ['零工作区污染'],
  nextSteps: ['安装并验证插件'],
  sourceSessionId: 'sess-001'
});
if (packetText.length > 1200 || !packetText.includes('main@abc1234')) {
  throw new Error('Handoff packet invariant violated');
}

// 5. Verify DSH-root zero-pollution storage + soft-unbind + 3-anchor recovery
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pixel-pm-test-'));
const fakeDshHome = path.join(tmpRoot, 'dsh-home');
const fakeRepo = path.join(tmpRoot, 'clean-repo');
fs.mkdirSync(fakeRepo, { recursive: true });
fs.writeFileSync(path.join(fakeRepo, 'AGENTS.md'), '# Rules\n', 'utf8');

try {
  const store = new mod.PmStore(fakeDshHome);
  const ws1 = { workspaceId: 'ws-1', name: 'DemoProj', path: fakeRepo };
  const bundle = store.ensureProjectArchive(ws1);

  // Hard invariant: ZERO hidden files written inside user project directory!
  const repoFiles = fs.readdirSync(fakeRepo);
  if (repoFiles.length !== 1 || repoFiles[0] !== 'AGENTS.md') {
    throw new Error(`Workspace pollution detected: ${JSON.stringify(repoFiles)}`);
  }

  store.appendPmMessage(bundle.meta.archiveId, ws1.name, { role: 'user', text: '测试持久化消息' });
  store.syncSoftUnbinds(new Set()); // simulate deleting workspace
  const unbound = store.listUnboundArchives({ workspaceId: 'ws-2', name: 'DemoProj', path: fakeRepo });
  if (unbound.length !== 1 || unbound[0].matchReason !== 'path') {
    throw new Error(`Expected soft-unbound archive matched by path, got ${JSON.stringify(unbound)}`);
  }

  const rebound = store.rebindArchive({ workspaceId: 'ws-2', name: 'DemoProj', path: fakeRepo }, bundle.meta.archiveId);
  if (rebound.meta.workspaceId !== 'ws-2' || rebound.meta.unboundAt !== null) {
    throw new Error('Rebind archive failed to restore workspaceId');
  }
  if (rebound.meta.createdAt !== bundle.meta.createdAt) {
    throw new Error('Rebind archive changed createdAt');
  }
  if (rebound.timeline.flatMap((segment) => segment.messages).every((message) => message.text !== '测试持久化消息')) {
    throw new Error('Rebind archive lost its persisted timeline');
  }

  // Metadata ownership must never be silently overwritten by a different workspace or creation branch.
  let rejectedBindingOverwrite = false;
  try {
    store.saveMeta({ ...rebound.meta, workspaceId: 'ws-3' });
  } catch {
    rejectedBindingOverwrite = true;
  }
  if (!rejectedBindingOverwrite || store.getMetaByArchiveId(bundle.meta.archiveId)?.workspaceId !== 'ws-2') {
    throw new Error('saveMeta silently allowed a cross-workspace binding overwrite');
  }

  // Verify PM tool policy defaults to full_access (unauthorized restrictions forbidden) and Quick QA retains authorized read-only boundary
  if (mod.DEFAULT_GLOBAL_PREFERENCES.pmToolPolicy !== 'full_access') {
    throw new Error(`DEFAULT_GLOBAL_PREFERENCES.pmToolPolicy must default to full_access, got ${mod.DEFAULT_GLOBAL_PREFERENCES.pmToolPolicy}`);
  }
  const defaultPmPolicy = mod.resolvePmAgentToolPolicy();
  if (defaultPmPolicy.mode !== 'full_access' || defaultPmPolicy.restrict !== null || defaultPmPolicy.guard !== null) {
    throw new Error(`Default PM tool policy must apply zero restrict/guard: ${JSON.stringify(defaultPmPolicy)}`);
  }
  const optInPmPolicy = mod.resolvePmAgentToolPolicy('dispatcher_only');
  if (
    optInPmPolicy.mode !== 'dispatcher_only' ||
    !optInPmPolicy.restrict?.allow?.includes('pixel_pm_studio') ||
    typeof optInPmPolicy.guard !== 'function' ||
    optInPmPolicy.guard({ name: 'pixel_pm_studio' }) !== undefined ||
    !String(optInPmPolicy.guard({ name: 'cua_run_code' }) ?? '').includes('PM 工具权限')
  ) {
    throw new Error('Explicit dispatcher_only opt-in policy contract violated');
  }
  const qaPolicy = mod.resolveQuickQaToolPolicy();
  if (qaPolicy.mode !== 'read_only' || !qaPolicy.restrict.deny?.includes('write') || qaPolicy.guard !== null) {
    throw new Error(`Quick QA read-only policy contract violated: ${JSON.stringify(qaPolicy)}`);
  }

  // Verify Host module exports cleanly
  const hostEntry = pathToFileURL(path.resolve(process.cwd(), 'dist/host/index.js')).href;
  const hostMod = await import(hostEntry);
  if (typeof hostMod.apply !== 'function') {
    throw new Error('Host plugin must export apply(ctx)');
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('[OK] TypeBox contracts, Bento grid, Context Governor, Zero-Pollution Store & DSH bundle verified.');
