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

async function createHarness({ rejectImages = false } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-att-test-'));
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = tmpRoot;

  const wsId = 'ws-att-1';
  const envId = 'env-att-1';
  const wsDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(wsDir, { recursive: true });

  const pmSessionId = 'pm-session-att-1';
  let pmEvents = [];
  const liveSessions = new Map();
  const promptCalls = [];
  const uploadCalls = [];
  const archivedSessions = [];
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

  liveSessions.set(pmSessionId, {
    id: pmSessionId,
    header: { id: pmSessionId, cwd: wsDir, origin: 'side' },
    readEvents: async () => pmEvents,
    snapshotEvents: () => pmEvents
  });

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
    ]
  ]);

  const storedFiles = new Map([
    ['file-1', new Uint8Array(Buffer.from('hello-spec-content', 'utf8'))],
    ['file-old', new Uint8Array(Buffer.from('stale-file', 'utf8'))]
  ]);

  const services = new Map();
  services.set('workspaceRegistry', {
    environments: { mainDirectory: () => wsDir },
    list: () => [wsEntity],
    get: (id) => (id === wsId ? wsEntity : undefined),
    resolveBySession: (sid) => (wsEntity.sessionIds.includes(sid) ? wsEntity : undefined),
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
    }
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
    create: async () => {
      const sid = `worker-session-${nextSessionIdx++}`;
      wsEntity.sessionIds.push(sid);
      liveSessions.set(sid, {
        id: sid,
        header: { id: sid, cwd: wsDir },
        readEvents: async () => [],
        snapshotEvents: () => []
      });
      return { sessionId: sid };
    },
    rename: async () => ({ ok: true }),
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
    on: () => () => undefined,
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

  // Seed pmSessionId into the workspace PM archive meta via PmStore
  const storeMod = await import(pathToFileURL(path.join(ROOT, 'dist', 'storage', 'pm-store.js')).href);
  const helperStore = new storeMod.PmStore();
  const snap = await registeredTool.execute({ action: 'snapshot', scope: 'all' });
  const leader = snap.leaders.find((l) => l.workspaceId === wsId);
  assert(leader && leader.archiveId, 'leader archiveId must exist');
  helperStore.setPmSessionId(leader.archiveId, pmSessionId);

  return {
    pmId: leader.id,
    tool: registeredTool,
    setPmEvents: (next) => {
      pmEvents = next;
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
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  };
}

async function runTests() {
  // Test 1: dispatch_desk, followup_desk, start_quick_qa forward current-turn image + file (ignoring trailing time-context & tool calls)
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

      // 1a. dispatch_desk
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

      const firstPrompt = h.promptCalls[0];
      assert(firstPrompt.content.length === 3, `expected 3 parts (text+image+file), got ${firstPrompt.content.length}`);
      assert(firstPrompt.content[0].type === 'text', 'part 0 must be text');
      assert(firstPrompt.content[1].type === 'image', 'part 1 must be image');
      assert(firstPrompt.content[1].mediaType === 'image/png', `unexpected mediaType ${firstPrompt.content[1].mediaType}`);
      assert(
        firstPrompt.content[1].data === Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
        'image base64 mismatch'
      );
      assert(firstPrompt.content[1].name === 'shot.png', 'image name mismatch');
      assert(firstPrompt.content[2].type === 'file', 'part 2 must be file');
      assert(h.uploadCalls.length === 1, 'expected 1 file upload');
      assert(h.uploadCalls[0].sessionId === dispatched.sessionId, 'file must be staged on target worker session');
      assert(h.uploadCalls[0].content === 'hello-spec-content', 'streamed file bytes mismatch');
      assert(firstPrompt.content[2].receiptId === h.uploadCalls[0].receiptId, 'receiptId mismatch');

      // 1b. followup_desk
      const followed = await h.tool.execute({
        action: 'followup_desk',
        pmId: h.pmId,
        sessionId: dispatched.sessionId,
        text: '补充这张图一起改'
      });
      assert(followed.ok === true, `followup_desk failed: ${JSON.stringify(followed)}`);
      assert(followed.forwardedAttachments?.images === 1 && followed.forwardedAttachments?.files === 1, 'followup must forward attachments');
      assert(h.promptCalls[1].content.length === 3, 'followup prompt must contain text + image + file');

      // 1c. start_quick_qa
      const qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId: h.pmId,
        title: '核对截图问题',
        text: '帮我查截图里这个字段来自哪里'
      });
      assert(qa.ok === true, `start_quick_qa failed: ${JSON.stringify(qa)}`);
      assert(qa.forwardedAttachments?.images === 1 && qa.forwardedAttachments?.files === 1, 'start_quick_qa must forward attachments');
      assert(h.promptCalls[2].content.length === 3, 'quick_qa prompt must contain text + image + file');

      // 1d. explicit forwardAttachments: false opts out
      const optOut = await h.tool.execute({
        action: 'followup_desk',
        pmId: h.pmId,
        sessionId: dispatched.sessionId,
        text: '这次只发文字',
        forwardAttachments: false
      });
      assert(optOut.ok === true, 'opt-out followup failed');
      assert(optOut.forwardedAttachments === undefined, 'opt-out must not forward attachments');
      assert(h.promptCalls[3].content.length === 1 && h.promptCalls[3].content[0].type === 'text', 'opt-out prompt must be text-only');

      console.log('[PASS] Test 1: dispatch_desk / followup_desk / start_quick_qa forward current-turn image + file (and opt-out works)');
    } finally {
      h.cleanup();
    }
  }

  // Test 2: No leak from previous completed turn when current turn is text-only OR worker-settled auto-feedback
  {
    const h = await createHarness();
    try {
      // 2a: current turn is text-only after previous turn had attachments
      h.setPmEvents([
        {
          type: 'user/message',
          seq: 1,
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'text', text: '第一轮带图' },
              { type: 'image', attachment: { attachmentId: 'img-old', mediaType: 'image/jpeg', name: 'old.jpg' } }
            ]
          }
        },
        { type: 'turn/end', seq: 2, data: {} },
        {
          type: 'user/message',
          seq: 3,
          data: {
            source: { kind: 'user' },
            content: [{ type: 'text', text: '第二轮纯文本需求' }]
          }
        }
      ]);

      const textOnly = await h.tool.execute({
        action: 'dispatch_desk',
        pmId: h.pmId,
        title: '纯文本任务',
        text: '修改配置默认值'
      });
      assert(textOnly.ok === true, 'text-only dispatch failed');
      assert(textOnly.forwardedAttachments === undefined, `must NOT leak prior turn attachments: ${JSON.stringify(textOnly.forwardedAttachments)}`);
      assert(h.promptCalls[0].content.length === 1, 'text-only turn must send 1 text part');

      // 2b: PM woken up by worker-settled auto-feedback (no human message in current turn)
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
            content: [{ type: 'text', text: '工位已完成' }]
          }
        }
      ]);

      const autoTurn = await h.tool.execute({
        action: 'followup_desk',
        pmId: h.pmId,
        sessionId: textOnly.sessionId,
        text: '自动回传后的追问'
      });
      assert(autoTurn.ok === true, 'auto-turn followup failed');
      assert(autoTurn.forwardedAttachments === undefined, 'auto-feedback turn must NOT leak prior user attachments');
      assert(h.promptCalls[1].content.length === 1, 'auto-feedback turn must send text-only');

      console.log('[PASS] Test 2: Zero attachment leak across turn/end and auto-feedback turns');
    } finally {
      h.cleanup();
    }
  }

  // Test 3: Target model rejects image input -> gracefully strips image, keeps text + file, succeeds without archiving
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
      assert(degraded.forwardedAttachments?.images === 0, 'images count must be 0 after fallback');
      assert(degraded.forwardedAttachments?.files === 1, 'files count must remain 1 after fallback');
      assert(degraded.forwardedAttachments?.skippedImages === 1, 'skippedImages must be 1');
      assert(
        typeof degraded.forwardedAttachments?.warning === 'string' &&
          degraded.forwardedAttachments.warning.includes('不支持图片输入'),
        `expected clear warning, got ${degraded.forwardedAttachments?.warning}`
      );
      assert(String(degraded.nextStep).includes('不支持图片输入'), 'nextStep must surface attachment fallback warning');

      console.log('[PASS] Test 3: Non-multimodal target model safely degrades to text + file with clear warning');
    } finally {
      h.cleanup();
    }
  }

  console.log('\n[PASS] All PM attachment forwarding tests passed (3/3).');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
