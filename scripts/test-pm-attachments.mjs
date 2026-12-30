import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`PM Attachment Forwarding Test Failed: ${msg}`);
  }
}

async function createHarness({
  rejectImages = false,
  withHostPaths = false,
  withSessionQuery = false,
  extraWorkspace = false,
  dshHome = undefined,
  keepDshHomeOnCleanup = false
} = {}) {
  const tmpRoot = dshHome ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-att-test-'));
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = tmpRoot;

  const wsId = 'ws-att-1';
  const envId = 'env-att-1';
  const wsDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(wsDir, { recursive: true });

  const wsId2 = 'ws-att-2';
  const envId2 = 'env-att-2';
  const wsDir2 = path.join(tmpRoot, 'repo-2');
  if (extraWorkspace) fs.mkdirSync(wsDir2, { recursive: true });

  const attDir = path.join(tmpRoot, 'attachments');
  fs.mkdirSync(attDir, { recursive: true });
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-outside-'));
  const validImgPath = path.join(attDir, 'valid.png');
  const validFilePath = path.join(attDir, 'spec.txt');
  const missingImgPath = path.join(attDir, 'missing.png');
  const escapeImgPath = path.join(outsideDir, 'escape.png');
  fs.writeFileSync(validImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(validFilePath, Buffer.from('hello-spec-content', 'utf8'));
  fs.writeFileSync(escapeImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const pmSessionId = 'pm-session-att-1';
  const pmSessionId2 = 'pm-session-att-2';
  const sessionEvents = new Map([[pmSessionId, []]]);
  if (extraWorkspace) sessionEvents.set(pmSessionId2, []);
  const coldSessionEvents = new Map();
  const readEventsCalls = [];
  const liveSessions = new Map();
  const tokenPressures = new Map();
  const promptCalls = [];
  const uploadCalls = [];
  const archivedSessions = [];
  const eventListeners = new Map();
  let nextSessionIdx = 1;
  let registeredTool = null;

  const wsEntity = {
    id: wsId,
    defaultEnvironmentId: envId,
    title: 'AttachmentRepo',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sessionIds: []
  };
  const wsEntity2 = {
    id: wsId2,
    defaultEnvironmentId: envId2,
    title: 'OtherRepo',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sessionIds: []
  };
  const workspaces = extraWorkspace ? [wsEntity, wsEntity2] : [wsEntity];

  function registerLiveSession(sid, cwd = wsDir, origin = null, opts = {}) {
    const sess = {
      id: sid,
      get seq() {
        if (typeof opts.seq === 'number') return opts.seq;
        const list = sessionEvents.get(sid) ?? [];
        const maxSeq = list.reduce((m, e) => (typeof e?.seq === 'number' ? Math.max(m, e.seq) : m), -1);
        return maxSeq >= 0 ? maxSeq + 1 : list.length;
      },
      header: { id: sid, cwd, ...(origin ? { origin } : {}) },
      readEvents: async (fromSeq, toSeqExclusive) => {
        readEventsCalls.push({ sessionId: sid, fromSeq, toSeqExclusive });
        const list = sessionEvents.get(sid) ?? [];
        if (typeof fromSeq === 'number') {
          return list.filter(
            (e) =>
              typeof e?.seq === 'number' &&
              e.seq >= fromSeq &&
              (toSeqExclusive === undefined || e.seq < toSeqExclusive)
          );
        }
        return list;
      },
      snapshotEvents: () => sessionEvents.get(sid) ?? []
    };
    liveSessions.set(sid, sess);
    return sess;
  }

  registerLiveSession(pmSessionId, wsDir, 'side');
  if (extraWorkspace) registerLiveSession(pmSessionId2, wsDir2, 'side');

  const storedImages = new Map([
    [
      'img-1',
      {
        ref: { attachmentId: 'img-1', mediaType: 'image/png', bytes: 4, width: 10, height: 10, name: 'shot.png' },
        data: new Uint8Array([0x89, 0x50, 0x4e, 0x47])
      }
    ],
    [
      'img-old',
      {
        ref: { attachmentId: 'img-old', mediaType: 'image/jpeg', bytes: 3, width: 8, height: 8, name: 'old.jpg' },
        data: new Uint8Array([0xff, 0xd8, 0xff])
      }
    ],
    [
      'img-new',
      {
        ref: { attachmentId: 'img-new', mediaType: 'image/webp', bytes: 4, width: 12, height: 12, name: 'new.webp' },
        data: new Uint8Array([0x52, 0x49, 0x46, 0x46])
      }
    ],
    [
      'img-valid',
      {
        ref: { attachmentId: 'img-valid', mediaType: 'image/png', bytes: 4, width: 10, height: 10, name: 'valid.png' },
        data: new Uint8Array([0x89, 0x50, 0x4e, 0x47])
      }
    ],
    [
      'img-missing',
      {
        ref: { attachmentId: 'img-missing', mediaType: 'image/png', bytes: 4, width: 10, height: 10, name: 'missing.png' },
        data: new Uint8Array([0x89, 0x50, 0x4e, 0x47])
      }
    ],
    [
      'img-escape',
      {
        ref: { attachmentId: 'img-escape', mediaType: 'image/png', bytes: 4, width: 10, height: 10, name: 'escape.png' },
        data: new Uint8Array([0x89, 0x50, 0x4e, 0x47])
      }
    ],
    [
      'img-fake-auto',
      {
        ref: { attachmentId: 'img-fake-auto', mediaType: 'image/png', bytes: 4, width: 10, height: 10, name: 'fake.png' },
        data: new Uint8Array([0x89, 0x50, 0x4e, 0x47])
      }
    ]
  ]);

  const storedFiles = new Map([
    ['file-1', new Uint8Array(Buffer.from('hello-spec-content', 'utf8'))],
    ['file-old', new Uint8Array(Buffer.from('stale-file', 'utf8'))],
    ['file-new', new Uint8Array(Buffer.from('fresh-spec-v2', 'utf8'))],
    ['file-valid', new Uint8Array(Buffer.from('hello-spec-content', 'utf8'))],
    ['file-fake-auto', new Uint8Array(Buffer.from('fake-auto-file', 'utf8'))]
  ]);

  const services = new Map();
  services.set('workspaceRegistry', {
    environments: { mainDirectory: (id) => (id === envId2 ? wsDir2 : wsDir) },
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id),
    resolveBySession: (sid) => workspaces.find((w) => w.sessionIds.includes(sid)),
    archiveSession: async (sid) => {
      archivedSessions.push(sid);
    },
    unarchiveSession: async () => undefined
  });

  services.set('sessions', {
    get: (id) => liveSessions.get(id),
    list: () => [...liveSessions.values()],
    flush: async () => true
  });

  services.set('agents', {
    get: (id) => {
      const sess = liveSessions.get(id);
      return sess ? { id, session: sess, status: 'idle' } : undefined;
    },
    list: () => [...liveSessions.values()].map((sess) => ({ id: sess.id, session: sess, status: 'idle' })),
    create: async () => ({ agent: { id: 'mock-agent', status: 'idle' }, dispose: async () => undefined })
  });

  services.set('tokenMeter', {
    contextPressure: (sess) => tokenPressures.get(sess?.id)
  });

  if (withSessionQuery) {
    services.set('sessionQuery', {
      readTitleSnapshots: async () => [],
      readSession: async (sid) => {
        const events = coldSessionEvents.get(sid);
        return events ? { events } : undefined;
      }
    });
  }

  const attachmentHostPaths = new Map([
    ['img-valid', validImgPath],
    ['img-missing', missingImgPath],
    ['img-escape', escapeImgPath],
    ['file-valid', validFilePath]
  ]);

  services.set('attachments', {
    readImage: async (ref) => {
      const found = storedImages.get(ref.attachmentId);
      if (!found) throw new Error(`Missing image ${ref.attachmentId}`);
      return found;
    },
    readFileStream: async function* (ref) {
      const bytes = storedFiles.get(ref.attachmentId);
      if (!bytes) throw new Error(`Missing file ${ref.attachmentId}`);
      yield bytes;
    },
    ...(withHostPaths
      ? {
          imageHostPath: (ref) => attachmentHostPaths.get(ref.attachmentId),
          fileHostPath: (ref) => attachmentHostPaths.get(ref.attachmentId)
        }
      : {})
  });

  services.set('fileUploads', {
    uploadStream: async ({ sessionId, data, name }) => {
      const chunks = [];
      for await (const chunk of data) {
        chunks.push(Buffer.from(chunk));
      }
      const combined = Buffer.concat(chunks).toString('utf8');
      const receiptId = `rcpt-${sessionId}-${uploadCalls.length + 1}`;
      uploadCalls.push({ sessionId, name, content: combined, receiptId });
      return { receiptId, file: { attachmentId: `staged-${receiptId}`, name: name ?? 'file', bytes: combined.length } };
    }
  });

  services.set('sessionController', {
    list: async () => ({ items: [] }),
    create: async (req) => {
      const sid = `worker-session-${nextSessionIdx++}`;
      const targetWs = workspaces.find((w) => w.id === req?.workspaceId) ?? wsEntity;
      targetWs.sessionIds.push(sid);
      registerLiveSession(sid, targetWs === wsEntity2 ? wsDir2 : wsDir, undefined);
      return { sessionId: sid };
    },
    rename: async () => ({ ok: true }),
    resolveAgent: async (sid) => {
      const sess = liveSessions.get(sid);
      return sess ? { agent: { id: sid, session: sess, status: 'idle' } } : { error: { message: 'not found' } };
    },
    prompt: async (req) => {
      promptCalls.push(req);
      const hasImage = req.content.some((p) => p.type === 'image');
      if (rejectImages && hasImage) {
        const err = new Error('Model "text-only-model" does not support image input.');
        err.code = 'session/attachment-invalid';
        err.data = { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' };
        throw err;
      }
      return { accepted: true };
    }
  });

  services.set('webServer', {
    register: () => () => undefined
  });

  services.set('tools', {
    register: (def) => {
      registeredTool = def;
      return () => undefined;
    }
  });

  const effectDisposers = [];
  const ctx = {
    get: (name) => services.get(name),
    on: (event, listener) => {
      const list = eventListeners.get(event) ?? [];
      list.push(listener);
      eventListeners.set(event, list);
      return () => {
        const cur = eventListeners.get(event) ?? [];
        const idx = cur.indexOf(listener);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    effect: (fn) => {
      const dispose = fn();
      const fnDispose = typeof dispose === 'function' ? dispose : () => undefined;
      effectDisposers.push(fnDispose);
      return fnDispose;
    }
  };

  const hostMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'index.js')).href);
  hostMod.apply(ctx);
  assert(registeredTool && registeredTool.name === 'pixel_pm_studio', 'pixel_pm_studio tool must register');

  const storeMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'storage', 'pm-store.js')).href);
  const helperStore = new storeMod.PmStore();
  const snap = await registeredTool.execute({ action: 'snapshot', scope: 'all' });
  const leader = snap.leaders.find((l) => l.workspaceId === wsId);
  assert(leader && leader.archiveId, 'leader archiveId must exist');
  if (!helperStore.getMetaByArchiveId(leader.archiveId)?.pmSessionId) {
    helperStore.setPmSessionId(leader.archiveId, pmSessionId);
  }

  let leader2 = null;
  if (extraWorkspace) {
    leader2 = snap.leaders.find((l) => l.workspaceId === wsId2);
    assert(leader2 && leader2.archiveId, 'leader2 archiveId must exist');
    if (!helperStore.getMetaByArchiveId(leader2.archiveId)?.pmSessionId) {
      helperStore.setPmSessionId(leader2.archiveId, pmSessionId2);
    }
  }

  return {
    tmpRoot,
    wsId,
    wsDir,
    pmId: leader.id,
    archiveId: leader.archiveId,
    pmSessionId,
    ...(leader2 ? { pmId2: leader2.id, archiveId2: leader2.archiveId, pmSessionId2 } : {}),
    tool: registeredTool,
    store: helperStore,
    liveSessions,
    sessionEvents,
    coldSessionEvents,
    readEventsCalls,
    tokenPressures,
    registerLiveSession,
    emitSessionEvent: (sid, ev) => {
      const sess = liveSessions.get(sid);
      assert(sess, `emitSessionEvent requires live session ${sid}`);
      const list = sessionEvents.get(sid) ?? [];
      list.push(ev);
      sessionEvents.set(sid, list);
      for (const listener of eventListeners.get('session/event') ?? []) {
        listener(sess, ev);
      }
    },
    setPmEvents: (next, sid = pmSessionId) => {
      sessionEvents.set(sid, next);
    },
    promptCalls,
    uploadCalls,
    archivedSessions,
    cleanup: () => {
      while (effectDisposers.length > 0) {
        const dispose = effectDisposers.pop();
        try {
          dispose?.();
        } catch {
          // ignore cleanup error
        }
      }
      if (prevDshHome === undefined) delete process.env['DSH_HOME'];
      else process.env['DSH_HOME'] = prevDshHome;
      fs.rmSync(outsideDir, { recursive: true, force: true });
      if (!keepDshHomeOnCleanup) {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }
  };
}

async function runTests() {
  // Test 1: Current-turn attachments replace prior turn without mixing; works across dispatch, followup, quick_qa, promote; opt-out works
  {
    const h = await createHarness();
    try {
      h.setPmEvents([
        {
          type: 'user/message',
          seq: 1,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'text', text: '旧轮次带图' },
              { type: 'image', attachment: { attachmentId: 'img-old', mediaType: 'image/jpeg', name: 'old.jpg' } },
              { type: 'file', attachment: { attachmentId: 'file-old', name: 'old.txt', bytes: 10 } }
            ]
          }
        },
        { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: '旧轮次回复' }] } } },
        { type: 'turn/end', seq: 3, data: {} },
        {
          type: 'user/message',
          seq: 4,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'text', text: '照着这张截图和需求文档实现' },
              { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', name: 'shot.png' } },
              { type: 'file', attachment: { attachmentId: 'file-1', name: 'spec.txt', bytes: 18 } }
            ]
          }
        },
        {
          type: 'user/message',
          seq: 5,
          data: { source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Current time: 19:00' }] }
        },
        { type: 'assistant/message', seq: 6, data: { message: { content: [{ type: 'text', text: 'calling tool' }] } } }
      ]);

      const dispatched = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: h.pmId,
        title: '按截图修复样式',
        text: '请根据截图与 spec.txt 调整布局'
      });
      assert(dispatched.ok === true, `dispatch_desk failed: ${JSON.stringify(dispatched)}`);
      assert(dispatched.forwardedAttachments?.images === 1, `expected 1 image, got ${JSON.stringify(dispatched.forwardedAttachments)}`);
      assert(dispatched.forwardedAttachments?.files === 1, `expected 1 file, got ${JSON.stringify(dispatched.forwardedAttachments)}`);
      assert(dispatched.forwardedAttachments?.skippedImages === 0, 'expected 0 skippedImages');
      assert(dispatched.forwardedAttachments?.source === 'current_turn', `expected current_turn, got ${JSON.stringify(dispatched.forwardedAttachments)}`);
      assert(dispatched.forwardedAttachments?.sourceTurn === 2, `expected sourceTurn=2, got ${dispatched.forwardedAttachments?.sourceTurn}`);
      assert(dispatched.forwardedAttachments?.turnsAgo === 0, `expected turnsAgo=0, got ${dispatched.forwardedAttachments?.turnsAgo}`);

      const firstPrompt = h.promptCalls[0];
      assert(firstPrompt.content.length === 3, `expected 3 parts (text+image+file), got ${firstPrompt.content.length}`);
      assert(firstPrompt.content[0].type === 'text', 'part 0 must be text');
      assert(firstPrompt.content[1].type === 'image' && firstPrompt.content[1].name === 'shot.png', 'part 1 must be current-turn shot.png (not old.jpg)');
      assert(firstPrompt.content[2].type === 'file', 'part 2 must be file');
      assert(h.uploadCalls[0].content === 'hello-spec-content', 'must upload current-turn spec.txt (not old.txt)');

      const followed = await h.tool.execute({
        action: 'followup_desk',
        pmId: h.pmId,
        sessionId: dispatched.sessionId,
        text: '补充这张图一起改'
      });
      assert(followed.ok === true && followed.forwardedAttachments?.images === 1 && followed.forwardedAttachments?.files === 1, 'followup must forward attachments');

      const qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId: h.pmId,
        title: '核对截图问题',
        text: '帮我查截图里这个字段来自哪里'
      });
      assert(qa.ok === true && qa.forwardedAttachments?.images === 1 && qa.forwardedAttachments?.files === 1, 'start_quick_qa must forward attachments');

      const promoted = await h.tool.execute({
        action: 'promote_quick_qa',
        pmId: h.pmId,
        sessionId: qa.sessionId,
        title: '转正修图问题',
        text: '直接按图修掉'
      });
      assert(
        promoted.ok === true && promoted.forwardedAttachments?.images === 1 && promoted.forwardedAttachments?.files === 1,
        `promote_quick_qa must forward attachments: ${JSON.stringify(promoted)}`
      );

      const optOut = await h.tool.execute({
        action: 'followup_desk',
        pmId: h.pmId,
        sessionId: dispatched.sessionId,
        text: '这次只发文字',
        forwardAttachments: false
      });
      assert(optOut.ok === true && optOut.forwardedAttachments === undefined, 'opt-out must not forward attachments');
      assert(h.promptCalls[4].content.length === 1 && h.promptCalls[4].content[0].type === 'text', 'opt-out prompt must be text-only');

      console.log('[PASS] Test 1: Current-turn forwarding across dispatch/followup/quick_qa/promote + no mixing + opt-out');
    } finally {
      h.cleanup();
    }
  }

  // Test 2: Multi-turn inheritance across turn/end (adjacent turn AND multi-turn gap, including image-before-text ordering)
  {
    const h = await createHarness();
    try {
      // Turn 1 has image + file (image placed BEFORE text), ends with turn/end.
      // Turn 2 is text-only dispatch command -> MUST inherit Turn 1 batch!
      h.setPmEvents([
        {
          type: 'user/message',
          seq: 1,
          time: Date.now() - 60_000,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', name: 'shot.png' } },
              { type: 'file', attachment: { attachmentId: 'file-1', name: 'spec.txt', bytes: 18 } },
              { type: 'text', text: '第一轮：帮我看看这张报错截图和需求文档' }
            ]
          }
        },
        { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: '我看到了问题原因，需要派工位改吗？' }] } } },
        { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
        {
          type: 'user/message',
          seq: 4,
          time: Date.now(),
          data: {
            source: { kind: 'user' },
            content: [{ type: 'text', text: '第二轮纯文本：行，派个马仔按刚才那张图修一下' }]
          }
        }
      ]);

      const turn2Dispatch = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: h.pmId,
        title: '跨轮按图修复',
        text: '请按用户上一轮截图和文档修复问题'
      });
      assert(turn2Dispatch.ok === true, `turn 2 dispatch failed: ${JSON.stringify(turn2Dispatch)}`);
      assert(turn2Dispatch.forwardedAttachments?.images === 1 && turn2Dispatch.forwardedAttachments?.files === 1, `expected Turn 1 attachments forwarded in Turn 2, got ${JSON.stringify(turn2Dispatch.forwardedAttachments)}`);
      assert(turn2Dispatch.forwardedAttachments?.source === 'prior_turn', `expected source=prior_turn, got ${JSON.stringify(turn2Dispatch.forwardedAttachments)}`);
      assert(turn2Dispatch.forwardedAttachments?.sourceSessionId === h.pmSessionId, 'sourceSessionId mismatch');
      assert(turn2Dispatch.forwardedAttachments?.sourceTurn === 1, `expected sourceTurn=1, got ${turn2Dispatch.forwardedAttachments?.sourceTurn}`);
      assert(turn2Dispatch.forwardedAttachments?.sourceSeq === 1, `expected sourceSeq=1, got ${turn2Dispatch.forwardedAttachments?.sourceSeq}`);
      assert(turn2Dispatch.forwardedAttachments?.turnsAgo === 1, `expected turnsAgo=1, got ${turn2Dispatch.forwardedAttachments?.turnsAgo}`);
      assert(h.promptCalls[0].content.length === 3, 'worker prompt must carry text + image + file');
      assert(h.promptCalls[0].content[1].name === 'shot.png', 'worker must receive Turn 1 shot.png');

      // Now advance 2 more text-only turns (Turn 2 ends, Turn 3 text-only ends, Turn 4 text-only) -> MUST still inherit Turn 1!
      h.setPmEvents([
        ...h.sessionEvents.get(h.pmSessionId),
        { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'text', text: '已派出' }] } } },
        { type: 'turn/end', seq: 6, data: { turn: 2, reason: { kind: 'completed' } } },
        {
          type: 'user/message',
          seq: 7,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第三轮纯文本讨论细节' }] }
        },
        { type: 'assistant/message', seq: 8, data: { message: { content: [{ type: 'text', text: '明白' }] } } },
        { type: 'turn/end', seq: 9, data: { turn: 3, reason: { kind: 'completed' } } },
        {
          type: 'user/message',
          seq: 10,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第四轮纯文本：再派个只读调研并转正' }] }
        }
      ]);

      const turn4Qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId: h.pmId,
        title: '跨多轮调研',
        text: '对照第一轮截图查配置'
      });
      assert(turn4Qa.ok === true && turn4Qa.forwardedAttachments?.images === 1 && turn4Qa.forwardedAttachments?.files === 1, 'Turn 4 start_quick_qa must inherit Turn 1 attachments');
      assert(turn4Qa.forwardedAttachments?.source === 'prior_turn' && turn4Qa.forwardedAttachments?.turnsAgo === 3, `expected turnsAgo=3, got ${JSON.stringify(turn4Qa.forwardedAttachments)}`);

      const turn4Promote = await h.tool.execute({
        action: 'promote_quick_qa',
        pmId: h.pmId,
        sessionId: turn4Qa.sessionId,
        title: '跨多轮转正',
        text: '转正继续按截图改'
      });
      assert(turn4Promote.ok === true && turn4Promote.forwardedAttachments?.images === 1 && turn4Promote.forwardedAttachments?.files === 1, 'Turn 4 promote_quick_qa must inherit Turn 1 attachments');
      assert(turn4Promote.forwardedAttachments?.source === 'prior_turn' && turn4Promote.forwardedAttachments?.turnsAgo === 3, 'promote provenance mismatch');

      const turn4Followup = await h.tool.execute({
        action: 'followup_desk',
        pmId: h.pmId,
        sessionId: turn2Dispatch.sessionId,
        text: '对照之前那张截图再补一个边界'
      });
      assert(turn4Followup.ok === true && turn4Followup.forwardedAttachments?.images === 1 && turn4Followup.forwardedAttachments?.files === 1, 'Turn 4 followup_desk must inherit Turn 1 attachments');

      console.log('[PASS] Test 2: Multi-turn inheritance works across adjacent and 3-turn gaps for dispatch/followup/quick_qa/promote');
    } finally {
      h.cleanup();
    }
  }

  // Test 3: New batch in Turn 3 replaces Turn 1 batch completely (no mixing); same-turn multi-message batch stays grouped
  {
    const h = await createHarness();
    try {
      h.setPmEvents([
        {
          type: 'user/message',
          seq: 1,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'text', text: '第一轮旧附件' },
              { type: 'image', attachment: { attachmentId: 'img-old', mediaType: 'image/jpeg', name: 'old.jpg' } },
              { type: 'file', attachment: { attachmentId: 'file-old', name: 'old.txt', bytes: 10 } }
            ]
          }
        },
        { type: 'turn/end', seq: 2, data: {} },
        {
          type: 'user/message',
          seq: 3,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮纯文本' }] }
        },
        { type: 'turn/end', seq: 4, data: {} },
        // Turn 3: two queued human messages in the SAME turn (image-only + file) -> form ONE replacement batch!
        {
          type: 'user/message',
          seq: 5,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'image', attachment: { attachmentId: 'img-new', mediaType: 'image/webp', name: 'new.webp' } }
            ]
          }
        },
        {
          type: 'user/message',
          seq: 6,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'file', attachment: { attachmentId: 'file-new', name: 'spec-v2.txt', bytes: 13 } }
            ]
          }
        },
        { type: 'turn/end', seq: 7, data: {} },
        {
          type: 'user/message',
          seq: 8,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第四轮纯文本：按最新附件派活' }] }
        }
      ]);

      const res = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: h.pmId,
        title: '按最新批次实现',
        text: '按第三轮新图和新文档实现'
      });
      assert(res.ok === true, 'Turn 4 dispatch failed');
      assert(res.forwardedAttachments?.images === 1 && res.forwardedAttachments?.files === 1, `expected ONLY Turn 3 batch (1 img + 1 file), got ${JSON.stringify(res.forwardedAttachments)}`);
      assert(res.forwardedAttachments?.source === 'prior_turn' && res.forwardedAttachments?.sourceTurn === 3 && res.forwardedAttachments?.sourceSeq === 6 && res.forwardedAttachments?.turnsAgo === 1, `unexpected provenance: ${JSON.stringify(res.forwardedAttachments)}`);
      const sent = h.promptCalls[0].content;
      assert(sent.length === 3, `expected 3 parts, got ${sent.length}`);
      assert(sent[1].name === 'new.webp', `expected new.webp, got ${sent[1].name}`);
      assert(h.uploadCalls[0].content === 'fresh-spec-v2', `expected fresh-spec-v2, got ${h.uploadCalls[0].content}`);

      console.log('[PASS] Test 3: Later attachment batch cleanly replaces old batch without mixing, preserving same-turn multi-message grouping');
    } finally {
      h.cleanup();
    }
  }

  // Test 4: Strict human vs non-human distinction (assistant/tool/time-context/auto-feedback/auto-continue) + zero-attachment behavior
  {
    const h = await createHarness();
    try {
      // 4a: No attachments anywhere -> text-only, no error, no fabrication
      h.setPmEvents([
        { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮纯文本' }] } },
        { type: 'turn/end', seq: 2, data: {} },
        { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮纯文本派活' }] } }
      ]);
      const noAtt = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: h.pmId,
        title: '无附件任务',
        text: '修改配置默认值'
      });
      assert(noAtt.ok === true && noAtt.forwardedAttachments === undefined, 'zero-attachment history must not fabricate forwardedAttachments');
      assert(h.promptCalls[0].content.length === 1, 'zero-attachment prompt must have 1 text part');

      // 4b: Historical non-human messages carrying fake attachments MUST be ignored while real Turn 1 image is forwarded
      h.setPmEvents([
        {
          type: 'user/message',
          seq: 1,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'text', text: '真实用户图' },
              { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', name: 'shot.png' } }
            ]
          }
        },
        {
          type: 'assistant/message',
          seq: 2,
          data: {
            message: {
              role: 'assistant',
              content: [{ type: 'image', attachment: { attachmentId: 'img-fake-auto', mediaType: 'image/png', name: 'fake.png' } }]
            }
          }
        },
        {
          type: 'tool/result',
          seq: 3,
          data: {
            message: {
              role: 'tool',
              content: [{ type: 'file', attachment: { attachmentId: 'file-fake-auto', name: 'fake.txt', bytes: 14 } }]
            }
          }
        },
        { type: 'turn/end', seq: 4, data: {} },
        {
          type: 'user/message',
          seq: 5,
          data: {
            source: { kind: 'pixel-pm-worker-settled' },
            content: [
              { type: 'text', text: '[系统自动回传·工位任务已完成]' },
              { type: 'image', attachment: { attachmentId: 'img-fake-auto', mediaType: 'image/png', name: 'fake.png' } }
            ]
          }
        },
        { type: 'turn/end', seq: 6, data: {} },
        {
          type: 'user/message',
          seq: 7,
          data: {
            source: { kind: 'pixel-pm-auto-continue' },
            content: [
              { type: 'text', text: '[系统自动续写] 请继续' },
              { type: 'file', attachment: { attachmentId: 'file-fake-auto', name: 'fake.txt', bytes: 14 } }
            ]
          }
        },
        { type: 'turn/end', seq: 8, data: {} },
        {
          type: 'user/message',
          seq: 9,
          data: {
            source: { kind: 'time-context' },
            content: [
              { type: 'image', attachment: { attachmentId: 'img-fake-auto', mediaType: 'image/png', name: 'fake.png' } }
            ]
          }
        },
        { type: 'turn/end', seq: 10, data: {} },
        {
          type: 'user/message',
          seq: 11,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '真实用户续发指令' }] }
        }
      ]);

      const humanFiltered = await h.tool.execute({
        action: 'followup_desk',
        pmId: h.pmId,
        sessionId: noAtt.sessionId,
        text: '仅按真实用户截图改'
      });
      assert(humanFiltered.ok === true, 'filtered followup failed');
      assert(humanFiltered.forwardedAttachments?.images === 1 && humanFiltered.forwardedAttachments?.files === 0, `fake non-human attachments must be ignored: ${JSON.stringify(humanFiltered.forwardedAttachments)}`);
      assert(h.promptCalls[1].content.length === 2 && h.promptCalls[1].content[1].name === 'shot.png', 'only real shot.png may be sent');

      // 4c: Active open turn woken up purely by worker-settled auto-feedback (no human message in current turn) -> MUST NOT forward prior user attachments
      h.setPmEvents([
        {
          type: 'user/message',
          seq: 1,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', name: 'shot.png' } }
            ]
          }
        },
        { type: 'turn/end', seq: 2, data: {} },
        {
          type: 'user/message',
          seq: 3,
          data: {
            source: { kind: 'pixel-pm-worker-settled' },
            content: [{ type: 'text', text: '[系统自动回传·工位任务已完成]' }]
          }
        }
      ]);

      const autoTurn = await h.tool.execute({
        action: 'followup_desk',
        pmId: h.pmId,
        sessionId: noAtt.sessionId,
        text: '自动回传后的追问'
      });
      assert(autoTurn.ok === true && autoTurn.forwardedAttachments === undefined, `auto-feedback turn must NOT forward prior user attachments: ${JSON.stringify(autoTurn.forwardedAttachments)}`);
      assert(h.promptCalls[2].content.length === 1, 'auto-feedback turn must send text-only');

      console.log('[PASS] Test 4: Strict human vs non-human filtering, auto-feedback suppression & zero-attachment safety');
    } finally {
      h.cleanup();
    }
  }

  // Test 5: followup_desk auto worker handoff forwards inherited PM attachments to the new continuation desk
  {
    const h = await createHarness();
    try {
      h.setPmEvents([
        {
          type: 'user/message',
          seq: 1,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'text', text: '第一轮带图和文档' },
              { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', name: 'shot.png' } },
              { type: 'file', attachment: { attachmentId: 'file-1', name: 'spec.txt', bytes: 18 } }
            ]
          }
        },
        { type: 'turn/end', seq: 2, data: {} },
        {
          type: 'user/message',
          seq: 3,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮纯文本：让老工位继续改' }] }
        }
      ]);

      const desk = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: h.pmId,
        title: '高水位老工位',
        text: '先做第一版',
        forwardAttachments: false
      });
      assert(desk.ok === true, 'initial desk failed');

      // Saturate worker session: compacted >= 1 && pressure >= 80%
      h.sessionEvents.set(desk.sessionId, [
        { type: 'compaction/end', seq: 1, data: { ok: true } },
        { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: '已完成第一阶段' }] } } }
      ]);
      h.tokenPressures.set(desk.sessionId, { pressureTokens: 85_000, contextWindow: 100_000 });

      const handedOff = await h.tool.execute({
        action: 'followup_desk',
        pmId: h.pmId,
        sessionId: desk.sessionId,
        text: '按第一轮图和文档继续完善'
      });
      assert(handedOff.ok === true && handedOff.handedOffToContinuation === true, `expected worker handoff, got ${JSON.stringify(handedOff)}`);
      assert(handedOff.sessionId !== desk.sessionId, 'handoff must create new continuation session');
      assert(handedOff.forwardedAttachments?.images === 1 && handedOff.forwardedAttachments?.files === 1, `worker handoff must forward PM attachments: ${JSON.stringify(handedOff.forwardedAttachments)}`);
      assert(handedOff.forwardedAttachments?.source === 'prior_turn', `expected prior_turn on handoff, got ${JSON.stringify(handedOff.forwardedAttachments)}`);
      const handoffPrompt = h.promptCalls[h.promptCalls.length - 1];
      assert(handoffPrompt.sessionId === handedOff.sessionId && handoffPrompt.content.length === 3, 'continuation session must receive handoff text + image + file');

      console.log('[PASS] Test 5: followup_desk auto worker handoff forwards inherited PM attachments');
    } finally {
      h.cleanup();
    }
  }

  // Test 6: Host path existence, readability, DSH-root ownership & attachmentId validation with accurate skip counts
  {
    const h = await createHarness({ withHostPaths: true });
    try {
      h.setPmEvents([
        {
          type: 'user/message',
          seq: 1,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'image', attachment: { attachmentId: 'img-valid', mediaType: 'image/png', name: 'valid.png' } },
              { type: 'image', attachment: { attachmentId: 'img-missing', mediaType: 'image/png', name: 'missing.png' } },
              { type: 'image', attachment: { attachmentId: 'img-escape', mediaType: 'image/png', name: 'escape.png' } },
              { type: 'file', attachment: { attachmentId: 'file-valid', name: 'spec.txt', bytes: 18 } },
              { type: 'file', attachment: { attachmentId: '../evil.txt', name: 'evil.txt', bytes: 5 } }
            ]
          }
        },
        { type: 'turn/end', seq: 2, data: {} },
        {
          type: 'user/message',
          seq: 3,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '派工位处理有效附件' }] }
        }
      ]);

      const res = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: h.pmId,
        title: '路径校验测试',
        text: '仅处理校验通过的附件'
      });
      assert(res.ok === true, `path validation dispatch failed: ${JSON.stringify(res)}`);
      assert(res.forwardedAttachments?.images === 1, `expected 1 valid image, got ${JSON.stringify(res.forwardedAttachments)}`);
      assert(res.forwardedAttachments?.files === 1, `expected 1 valid file, got ${JSON.stringify(res.forwardedAttachments)}`);
      assert(res.forwardedAttachments?.skippedImages === 2, `expected 2 skippedImages (missing + escape), got ${JSON.stringify(res.forwardedAttachments)}`);
      assert(res.forwardedAttachments?.skippedFiles === 1, `expected 1 skippedFiles (bad id), got ${JSON.stringify(res.forwardedAttachments)}`);
      assert(
        res.forwardedAttachments?.warning?.includes('不存在') &&
          res.forwardedAttachments?.warning?.includes('受信任') &&
          res.forwardedAttachments?.warning?.includes('标识非法'),
        `expected clear skip warnings, got ${res.forwardedAttachments?.warning}`
      );
      assert(h.promptCalls[0].content.length === 3, 'prompt must contain only text + 1 valid image + 1 valid file');

      console.log('[PASS] Test 6: Host path existence, DSH-root security ownership & safe attachmentId skip accounting');
    } finally {
      h.cleanup();
    }
  }

  // Test 7: Non-multimodal target model degrades cleanly with prior-turn image + file
  {
    const h = await createHarness({ rejectImages: true });
    try {
      h.setPmEvents([
        {
          type: 'user/message',
          seq: 1,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'text', text: '附带截图和文档' },
              { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', name: 'shot.png' } },
              { type: 'file', attachment: { attachmentId: 'file-1', name: 'spec.txt', bytes: 18 } }
            ]
          }
        },
        { type: 'turn/end', seq: 2, data: {} },
        {
          type: 'user/message',
          seq: 3,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮纯文本派非多模态工位' }] }
        }
      ]);

      const degraded = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: h.pmId,
        title: '非多模态工位测试',
        text: '请根据文档实现功能'
      });
      assert(degraded.ok === true, `degraded dispatch must succeed: ${JSON.stringify(degraded)}`);
      assert(h.archivedSessions.length === 0, 'session must NOT be archived on image fallback');
      assert(h.promptCalls.length === 2, `expected initial prompt + degraded retry, got ${h.promptCalls.length}`);
      assert(h.promptCalls[1].content.every((p) => p.type !== 'image'), 'degraded retry must strip image parts');
      assert(h.promptCalls[1].content.some((p) => p.type === 'file'), 'degraded retry must preserve file receipt');
      assert(degraded.forwardedAttachments?.images === 0 && degraded.forwardedAttachments?.files === 1 && degraded.forwardedAttachments?.skippedImages === 1, `unexpected degraded counts: ${JSON.stringify(degraded.forwardedAttachments)}`);
      assert(degraded.forwardedAttachments?.source === 'prior_turn', 'degraded provenance must retain prior_turn');
      assert(String(degraded.nextStep).includes('不支持图片输入'), 'nextStep must surface attachment fallback warning');

      console.log('[PASS] Test 7: Non-multimodal target model safely degrades prior-turn image to text + file');
    } finally {
      h.cleanup();
    }
  }

  // Test 8: Restart / hot-reload / cold sessionQuery / PM rotation / archive rebind / bounded tail scan & replay idempotency
  {
    const sharedDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-persist-'));
    try {
      // 8a. First host lifecycle: real-time session/event captures attachments idempotently
      const h1 = await createHarness({ dshHome: sharedDshHome, keepDshHomeOnCleanup: true });
      const archiveId = h1.archiveId;
      const pmSid1 = h1.pmSessionId;
      try {
        const attEvent = {
          type: 'user/message',
          seq: 1,
          time: Date.now() - 10_000,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'text', text: '重启前上传的截图和文档' },
              { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', name: 'shot.png' } },
              { type: 'file', attachment: { attachmentId: 'file-1', name: 'spec.txt', bytes: 18 } }
            ]
          }
        };
        h1.emitSessionEvent(pmSid1, attEvent);
        const batchAfterFirst = h1.store.getMetaByArchiveId(archiveId)?.pmAttachmentBatches?.[pmSid1];
        assert(batchAfterFirst?.images?.[0]?.attachmentId === 'img-1', 'real-time session/event must persist attachment batch into PmMeta');
        // Direct replay of identical or stale lower-seq batch into PmStore MUST be a strict zero-write no-op
        const updatedBeforeReplay = h1.store.getMetaByArchiveId(archiveId)?.updatedAt;
        h1.store.recordPmAttachmentBatch(archiveId, pmSid1, batchAfterFirst);
        assert(h1.store.getMetaByArchiveId(archiveId)?.updatedAt === updatedBeforeReplay, 'identical batch replay must be a zero-write no-op');
        h1.store.recordPmAttachmentBatch(archiveId, pmSid1, {
          ...batchAfterFirst,
          sourceSeq: 0,
          images: [{ attachmentId: 'img-old', mediaType: 'image/jpeg', name: 'old.jpg' }]
        });
        assert(
          h1.store.getMetaByArchiveId(archiveId)?.updatedAt === updatedBeforeReplay &&
            h1.store.getMetaByArchiveId(archiveId)?.pmAttachmentBatches?.[pmSid1]?.images?.[0]?.attachmentId === 'img-1',
          'stale lower-seq batch replay must be ignored'
        );
        // Duplicate live session/event replay must keep the persisted batch unchanged without duplicating items
        h1.emitSessionEvent(pmSid1, attEvent);
        const batchAfterDupEvent = h1.store.getMetaByArchiveId(archiveId)?.pmAttachmentBatches?.[pmSid1];
        assert(
          JSON.stringify(batchAfterDupEvent) === JSON.stringify(batchAfterFirst),
          `duplicate session/event must keep persisted batch identical: ${JSON.stringify(batchAfterDupEvent)}`
        );
      } finally {
        h1.cleanup();
      }

      // 8b. Simulated Host restart / hot-reload (fresh harness, cold pmSessionId NOT in liveSessions, NO sessionQuery)
      const h2 = await createHarness({ dshHome: sharedDshHome, keepDshHomeOnCleanup: true });
      try {
        h2.liveSessions.delete(pmSid1); // simulate cold session before resume
        const afterRestart = await h2.tool.execute({
          action: 'dispatch_desk',
          pmId: h2.pmId,
          title: '重启后派活',
          text: '按重启前的截图修'
        });
        assert(afterRestart.ok === true && afterRestart.forwardedAttachments?.images === 1 && afterRestart.forwardedAttachments?.files === 1, `restart recovery from PmMeta failed: ${JSON.stringify(afterRestart.forwardedAttachments)}`);
        assert(afterRestart.forwardedAttachments?.source === 'prior_turn', 'restart persisted batch must report prior_turn');
      } finally {
        h2.cleanup();
      }

      // 8c. Simulated PM rotation (commitPmRotation: pm-session-att-1 -> pm-session-rot-2) + new batch replacement in rotated segment + cold sessionQuery recovery
      const h3 = await createHarness({ dshHome: sharedDshHome, keepDshHomeOnCleanup: true, withSessionQuery: true });
      try {
        const pmSid2 = 'pm-session-rot-2';
        h3.store.commitPmRotation(archiveId, {
          workspaceName: 'AttachmentRepo',
          oldSessionId: pmSid1,
          newSessionId: pmSid2,
          reason: 'compacted_high',
          handoffBrief: '交接简报',
          segmentSummary: '上段摘要',
          rolloverReasonText: '压过仍高空闲自动换段'
        });
        h3.liveSessions.delete(pmSid1);
        h3.registerLiveSession(pmSid2, h3.wsDir, 'side');
        h3.setPmEvents(
          [{ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '切段后第一轮纯文本派活' }] } }],
          pmSid2
        );

        const afterRotation = await h3.tool.execute({
          action: 'dispatch_desk',
          pmId: h3.pmId,
          title: '切段后继承附件',
          text: '按切段前那张图改'
        });
        assert(afterRotation.ok === true && afterRotation.forwardedAttachments?.images === 1 && afterRotation.forwardedAttachments?.files === 1, `rotation segment inheritance failed: ${JSON.stringify(afterRotation.forwardedAttachments)}`);
        assert(afterRotation.forwardedAttachments?.source === 'prior_segment' && afterRotation.forwardedAttachments?.sourceSessionId === pmSid1, `expected prior_segment from ${pmSid1}, got ${JSON.stringify(afterRotation.forwardedAttachments)}`);

        // Upload NEW attachment in rotated segment pmSid2 -> replaces old segment batch!
        h3.setPmEvents(
          [
            { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '切段后第一轮' }] } },
            { type: 'turn/end', seq: 2, data: {} },
            {
              type: 'user/message',
              seq: 3,
              data: {
                source: { kind: 'user' },
                content: [{ type: 'image', attachment: { attachmentId: 'img-new', mediaType: 'image/webp', name: 'new.webp' } }]
              }
            },
            { type: 'turn/end', seq: 4, data: {} },
            { type: 'user/message', seq: 5, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '按切段后新图派活' }] } }
          ],
          pmSid2
        );
        const afterNewInRotated = await h3.tool.execute({
          action: 'dispatch_desk',
          pmId: h3.pmId,
          title: '切段后新图替换',
          text: '按新图改'
        });
        assert(afterNewInRotated.ok === true && afterNewInRotated.forwardedAttachments?.images === 1 && afterNewInRotated.forwardedAttachments?.files === 0, `new batch in rotated segment must replace old batch: ${JSON.stringify(afterNewInRotated.forwardedAttachments)}`);
        assert(afterNewInRotated.forwardedAttachments?.source === 'prior_turn' && afterNewInRotated.forwardedAttachments?.sourceSessionId === pmSid2, 'provenance must switch to pmSid2');
        assert(h3.promptCalls[1].content[1].name === 'new.webp', 'must send new.webp');

        // 8d. Cold sessionQuery fallback on a rotated segment pmSid3 when pmAttachmentBatches had no cache entry
        const pmSid3 = 'pm-session-rot-3';
        const pmSidColdParent = 'pm-session-cold-parent';
        h3.store.commitPmRotation(archiveId, {
          workspaceName: 'AttachmentRepo',
          oldSessionId: pmSidColdParent,
          newSessionId: pmSid3,
          reason: 'offwork',
          handoffBrief: '交接简报',
          segmentSummary: '冷父段',
          rolloverReasonText: '收工换段'
        });
        h3.coldSessionEvents.set(pmSidColdParent, [
          {
            type: 'user/message',
            seq: 1,
            data: {
              source: { kind: 'user' },
              content: [{ type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', name: 'shot.png' } }]
            }
          },
          { type: 'turn/end', seq: 2, data: {} }
        ]);
        h3.registerLiveSession(pmSid3, h3.wsDir, 'side');
        h3.setPmEvents(
          [{ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '冷父段恢复测试' }] } }],
          pmSid3
        );
        const fromColdParent = await h3.tool.execute({
          action: 'dispatch_desk',
          pmId: h3.pmId,
          title: '冷父段恢复',
          text: '用冷父段截图'
        });
        assert(fromColdParent.ok === true && fromColdParent.forwardedAttachments?.images === 1, `cold sessionQuery predecessor fallback failed: ${JSON.stringify(fromColdParent.forwardedAttachments)}`);
        assert(fromColdParent.forwardedAttachments?.source === 'prior_segment' && fromColdParent.forwardedAttachments?.sourceSessionId === pmSidColdParent, 'must cite cold predecessor session');

        // 8e. Bounded tail scan on large 2500-event session + archive soft-unbind/rebind preservation
        const hugeEvents = [];
        for (let i = 0; i < 2500; i += 1) {
          hugeEvents.push({
            type: i % 2 === 0 ? 'assistant/message' : 'turn/end',
            seq: i,
            data: {}
          });
        }
        hugeEvents[2499] = {
          type: 'user/message',
          seq: 2499,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '2500 事件后的纯文本派活' }] }
        };
        h3.setPmEvents(hugeEvents, pmSid3);
        h3.readEventsCalls.length = 0;
        const hugeRes = await h3.tool.execute({
          action: 'dispatch_desk',
          pmId: h3.pmId,
          title: '大日志有界扫描',
          text: '大日志测试'
        });
        assert(hugeRes.ok === true && hugeRes.forwardedAttachments?.images === 1, 'persisted batch must survive beyond 1600-event tail window');
        const pm3Calls = h3.readEventsCalls.filter((c) => c.sessionId === pmSid3);
        assert(
          pm3Calls.some((c) => c.fromSeq === 2340) && pm3Calls.some((c) => c.fromSeq === 900),
          `expected 160-event fast tail (2340) + 1600-event bounded fallback (900), got ${JSON.stringify(pm3Calls)}`
        );

        // Archive soft-unbind + rebind preserves pmAttachmentBatches
        h3.store.syncSoftUnbinds(new Set());
        const rebound = h3.store.rebindArchive({ workspaceId: h3.wsId, name: 'AttachmentRepo', path: h3.wsDir }, archiveId);
        assert(rebound.meta.pmAttachmentBatches?.[pmSid3]?.images?.[0]?.attachmentId === 'img-1', 'archive rebind must preserve pmAttachmentBatches');
      } finally {
        h3.cleanup();
      }

      console.log('[PASS] Test 8: Restart, hot-reload, PM rotation, cold sessionQuery, archive rebind, bounded scan & replay idempotency');
    } finally {
      fs.rmSync(sharedDshHome, { recursive: true, force: true });
    }
  }

  // Test 9: Zero cross-workspace leakage AND zero leakage on manual switchPmSession to unrelated historical PM session
  {
    const h = await createHarness({ extraWorkspace: true });
    try {
      // Workspace 1 uploads img-1
      h.setPmEvents(
        [
          {
            type: 'user/message',
            seq: 1,
            data: {
              source: { kind: 'user' },
              content: [{ type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', name: 'shot.png' } }]
            }
          },
          { type: 'turn/end', seq: 2, data: {} },
          { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'ws1 派活' }] } }
        ],
        h.pmSessionId
      );
      // Workspace 2 is text-only
      h.setPmEvents(
        [{ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'ws2 纯文本派活' }] } }],
        h.pmSessionId2
      );

      const ws1Res = await h.tool.execute({ action: 'dispatch_desk', pmId: h.pmId, title: 'WS1任务', text: '按图改' });
      assert(ws1Res.ok === true && ws1Res.forwardedAttachments?.images === 1, 'ws1 must forward its own image');

      const ws2Res = await h.tool.execute({ action: 'dispatch_desk', pmId: h.pmId2, title: 'WS2任务', text: '纯文本任务' });
      assert(ws2Res.ok === true && ws2Res.forwardedAttachments === undefined, `ws2 MUST NOT receive ws1 attachments: ${JSON.stringify(ws2Res.forwardedAttachments)}`);

      // Within Workspace 1, seed an unrelated historical PM session in previousPmSessionIds and switch to it
      const unrelatedSid = 'pm-session-unrelated-hist';
      const meta1 = h.store.getMetaByArchiveId(h.archiveId);
      h.store.saveMeta({
        ...meta1,
        previousPmSessionIds: [unrelatedSid]
      });
      h.registerLiveSession(unrelatedSid, h.wsDir, 'side');
      h.setPmEvents(
        [{ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '切换到的无关历史 PM 纯文本派活' }] } }],
        unrelatedSid
      );
      h.store.switchPmSession(h.archiveId, unrelatedSid);

      const unrelatedRes = await h.tool.execute({ action: 'dispatch_desk', pmId: h.pmId, title: '无关历史PM任务', text: '纯文本' });
      assert(unrelatedRes.ok === true && unrelatedRes.forwardedAttachments === undefined, `manual switchPmSession to unrelated PM MUST NOT leak attachments: ${JSON.stringify(unrelatedRes.forwardedAttachments)}`);

      // Switching back to original PM session still retains its own attachment batch
      h.store.switchPmSession(h.archiveId, h.pmSessionId);
      const backRes = await h.tool.execute({ action: 'dispatch_desk', pmId: h.pmId, title: '切回原PM任务', text: '继续按原图改' });
      assert(backRes.ok === true && backRes.forwardedAttachments?.images === 1, 'switching back to original PM session must retain its batch');

      console.log('[PASS] Test 9: Zero cross-workspace leakage and zero leakage on manual switchPmSession');
    } finally {
      h.cleanup();
    }
  }

  console.log('\n[PASS] All PM multi-turn attachment forwarding tests passed (9/9).');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
