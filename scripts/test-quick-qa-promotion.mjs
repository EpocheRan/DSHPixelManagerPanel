import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Quick QA Promotion Test Failed: ${msg}`);
  }
}

function fmt(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

async function waitFor(check, { timeout = 4000, interval = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(interval);
  }
  throw new Error(
    `Quick QA Promotion Test Failed: timed out waiting for ${label} after ${timeout}ms${
      lastError ? ` (last error: ${lastError.message})` : ''
    }`
  );
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function initCommittedGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Temp Repo\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'chore: initial commit']);
}

function initUnbornGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
}

function sortedCopy(list) {
  return [...(list ?? [])].sort();
}

function leaderOf(snapshot, pmId) {
  const leader = snapshot.leaders.find((l) => l.id === pmId);
  assert(leader, `leader ${pmId} missing from snapshot; leaders=${fmt((snapshot.leaders ?? []).map((l) => l.id))}`);
  return leader;
}

function tasksOf(snapshot, pmId) {
  return (snapshot.tasks ?? []).filter((t) => t.pmId === pmId);
}

function taskFor(snapshot, sessionId) {
  return (snapshot.tasks ?? []).find((t) => (t.sessionId ?? t.id) === sessionId);
}

function textOfEvent(event) {
  try {
    return JSON.stringify(event?.data ?? {});
  } catch {
    return '';
  }
}

function assertQaRole(meta, sessionId, label, expectedTitle) {
  assert(
    meta.quickQa !== null && typeof meta.quickQa === 'object',
    `${label}: meta.quickQa must be an active QA object, got ${fmt(meta.quickQa)}`
  );
  assert(
    meta.quickQaSessionId === sessionId,
    `${label}: meta.quickQaSessionId expected ${sessionId}, got ${fmt(meta.quickQaSessionId)}`
  );
  if (expectedTitle !== undefined) {
    assert(
      meta.quickQa.title === expectedTitle,
      `${label}: meta.quickQa.title expected ${JSON.stringify(expectedTitle)}, got ${JSON.stringify(meta.quickQa.title)}`
    );
  }
  const rec = meta.dispatchedSessions?.[sessionId];
  assert(rec, `${label}: dispatchedSessions[${sessionId}] missing; dispatchedSessions=${fmt(meta.dispatchedSessions)}`);
  assert(
    rec.kind === 'qa',
    `${label}: dispatchedSessions[${sessionId}].kind expected "qa", got ${JSON.stringify(rec.kind)}`
  );
  assert(
    rec.awaitingReport === true,
    `${label}: dispatchedSessions[${sessionId}].awaitingReport expected true, got ${fmt(rec.awaitingReport)}`
  );
  assert(
    !meta.readCompletedSessionIds.includes(sessionId),
    `${label}: readCompletedSessionIds must not contain ${sessionId}, got ${fmt(meta.readCompletedSessionIds)}`
  );
}

function assertDeskRole(meta, sessionId, label, expectedTitle, expectAwaiting = true, expectRead = false) {
  assert(meta.quickQa === null, `${label}: meta.quickQa must be null, got ${fmt(meta.quickQa)}`);
  assert(
    meta.quickQaSessionId === null,
    `${label}: meta.quickQaSessionId must be null, got ${fmt(meta.quickQaSessionId)}`
  );
  const rec = meta.dispatchedSessions?.[sessionId];
  assert(rec, `${label}: dispatchedSessions[${sessionId}] missing; dispatchedSessions=${fmt(meta.dispatchedSessions)}`);
  assert(
    rec.kind === 'desk',
    `${label}: dispatchedSessions[${sessionId}].kind expected "desk", got ${JSON.stringify(rec.kind)}`
  );
  assert(
    rec.awaitingReport === expectAwaiting,
    `${label}: dispatchedSessions[${sessionId}].awaitingReport expected ${expectAwaiting}, got ${fmt(rec.awaitingReport)}`
  );
  assert(
    meta.readCompletedSessionIds.includes(sessionId) === expectRead,
    `${label}: readCompletedSessionIds.includes(${sessionId}) expected ${expectRead}, got ${fmt(meta.readCompletedSessionIds)}`
  );
  if (expectedTitle !== undefined) {
    assert(
      rec.title === expectedTitle,
      `${label}: dispatched title expected ${JSON.stringify(expectedTitle)}, got ${JSON.stringify(rec.title)}`
    );
  }
}

function assertQaGuardAttached(h, sessionId, label) {
  const g = h.getGuardState(sessionId);
  assert(g.exists, `${label}: live agent for ${sessionId} missing; cannot inspect QA guard`);
  assert(
    g.qaGuardActive === true,
    `${label}: QA guard must be active (deny write / section pixel-pm-quick-qa), got ${fmt(g)}`
  );
  assert(g.denyWrite === true, `${label}: QA guard must deny write, got ${fmt(g)}`);
  assert(g.qaSection === true, `${label}: pixel-pm-quick-qa system-prompt section must exist, got ${fmt(g)}`);
  assert(g.writeAllowed === false, `${label}: writes must be blocked while QA guard is active, got ${fmt(g)}`);
}

function assertQaGuardLifted(h, sessionId, label) {
  const g = h.getGuardState(sessionId);
  assert(g.exists, `${label}: live agent for ${sessionId} missing; cannot inspect guard`);
  assert(g.qaGuardActive === false, `${label}: QA guard must be lifted, got ${fmt(g)}`);
  assert(g.denyWrite === false, `${label}: write deny must be removed, got ${fmt(g)}`);
  assert(g.qaSection === false, `${label}: pixel-pm-quick-qa prompt section must be removed, got ${fmt(g)}`);
  assert(g.writeAllowed === true, `${label}: write permission must be restored, got ${fmt(g)}`);
}

function assertPromptCall(h, index, expected, label) {
  const call = h.promptCalls[index];
  assert(
    call,
    `${label}: prompt call #${index} missing; promptCalls=${fmt(
      h.promptCalls.map((c) => ({
        sessionId: c.sessionId,
        failed: c.failed,
        qaGuardActive: c.guard.qaGuardActive,
        text: c.text.slice(0, 80)
      }))
    )}`
  );
  assert(
    call.sessionId === expected.sessionId,
    `${label}: prompt #${index} sessionId expected ${expected.sessionId}, got ${call.sessionId}`
  );
  assert(
    call.failed === Boolean(expected.failed),
    `${label}: prompt #${index} failed expected ${Boolean(expected.failed)}, got ${call.failed}`
  );
  assert(
    call.guard.qaGuardActive === expected.qaGuardActive,
    `${label}: prompt #${index} qaGuardActive expected ${expected.qaGuardActive}, got guard=${fmt(call.guard)}`
  );
  if (expected.qaGuardActive) {
    assert(
      call.guard.denyWrite === true && call.guard.qaSection === true && call.guard.writeAllowed === false,
      `${label}: prompt #${index} must run under the read-only QA guard, got ${fmt(call.guard)}`
    );
  } else {
    assert(
      call.guard.denyWrite === false && call.guard.qaSection === false && call.guard.writeAllowed === true,
      `${label}: prompt #${index} must run with write permission restored and QA guard lifted, got ${fmt(call.guard)}`
    );
  }
  for (const text of expected.includes ?? []) {
    assert(
      call.text.includes(text),
      `${label}: prompt #${index} must include ${JSON.stringify(text)}, got: ${JSON.stringify(call.text)}`
    );
  }
  for (const text of expected.excludes ?? []) {
    assert(
      !call.text.includes(text),
      `${label}: prompt #${index} must NOT include ${JSON.stringify(text)}, got: ${JSON.stringify(call.text)}`
    );
  }
  return call;
}

async function createHarness({ workspacesSpec = [], forceWorktreeCreateError = null } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pm-qa-promote-'));
  const prevDshHome = process.env['DSH_HOME'];
  process.env['DSH_HOME'] = tmpRoot;

  const envPaths = {};
  const workspaces = [];
  const sessions = new Map();
  const liveAgents = new Map();
  const workingDirs = new Map();
  const worktreeProjections = new Map();
  const sessionWorktreeStates = new Map();
  const archivedSessions = [];
  const promptCalls = [];
  const createSessionCalls = [];
  const agentCreateCalls = [];
  const resumeCalls = [];
  const worktreeCreateCalls = [];
  const worktreeEnterCalls = [];
  const eventTimeline = [];
  const pmFollowups = [];
  const listeners = new Map();
  const promptFailures = new Map();
  const deferredPromptUserEvents = new Set();
  const hostEffects = new Set();
  let nextSeq = 1;
  let registeredTool = null;
  let prefixHandler = null;
  let hostModule = null;
  let services = null;

  function makeSessionView(s) {
    return {
      id: s.id,
      header: { id: s.id, cwd: s.cwd, origin: s.origin },
      readEvents: async () => s.events.slice(),
      snapshotEvents: () => s.events.slice()
    };
  }

  function appendUserMessage(sessionId, text) {
    const s = sessions.get(sessionId);
    assert(s, `appendUserMessage: unknown session ${sessionId}`);
    const seq = ++s.seq;
    s.events.push({
      type: 'user/message',
      seq,
      time: Date.now(),
      data: { source: { kind: 'user' }, content: [{ type: 'text', text }] }
    });
    s.updatedAt = Date.now();
    return seq;
  }

  function appendAssistantMessage(sessionId, text) {
    const s = sessions.get(sessionId);
    assert(s, `appendAssistantMessage: unknown session ${sessionId}`);
    const seq = ++s.seq;
    s.events.push({
      type: 'assistant/message',
      seq,
      time: Date.now(),
      data: { message: { content: [{ type: 'text', text }] } }
    });
    s.updatedAt = Date.now();
    return seq;
  }

  function guardStateFor(sessionId) {
    const rec = liveAgents.get(sessionId);
    if (!rec) {
      return {
        exists: false,
        qaGuardActive: false,
        writeAllowed: false,
        denyWrite: false,
        qaSection: false,
        pmSection: false,
        allowedOnlyPm: false,
        restrictFilters: [],
        sectionNames: [],
        guardCount: 0
      };
    }
    const { guards } = rec;
    const restrictFilters = guards.restricts.map((r) => ({
      ...(Array.isArray(r.filter.allow) ? { allow: [...r.filter.allow] } : {}),
      ...(Array.isArray(r.filter.deny) ? { deny: [...r.filter.deny] } : {})
    }));
    const denyWrite = restrictFilters.some((f) => Array.isArray(f.deny) && f.deny.includes('write'));
    const allowOnlyPm = restrictFilters.some((f) => Array.isArray(f.allow) && !f.allow.includes('write'));
    const sectionNames = guards.sections.map((s) => s.name);
    const qaSection = sectionNames.includes('pixel-pm-quick-qa');
    const pmSection = sectionNames.includes('pixel-pm-leader');
    return {
      exists: true,
      qaGuardActive: denyWrite || qaSection,
      writeAllowed: !denyWrite && !allowOnlyPm,
      denyWrite,
      qaSection,
      pmSection,
      allowedOnlyPm: allowOnlyPm,
      restrictFilters,
      sectionNames,
      guardCount: guards.guards.length
    };
  }

  function createAgentRecord(sessionId) {
    const guards = { restricts: [], guards: [], sections: [], effects: new Set() };
    const agentCtx = {
      get(name) {
        if (name === 'tools') {
          return {
            restrict(filter = {}) {
              const entry = {
                filter: {
                  ...(Array.isArray(filter.allow) ? { allow: [...filter.allow] } : {}),
                  ...(Array.isArray(filter.deny) ? { deny: [...filter.deny] } : {})
                }
              };
              guards.restricts.push(entry);
              return () => {
                const at = guards.restricts.indexOf(entry);
                if (at >= 0) guards.restricts.splice(at, 1);
              };
            },
            guard(fn) {
              const entry = { fn };
              guards.guards.push(entry);
              return () => {
                const at = guards.guards.indexOf(entry);
                if (at >= 0) guards.guards.splice(at, 1);
              };
            }
          };
        }
        if (name === 'systemPrompt') {
          return {
            section(section) {
              const entry = { ...section };
              guards.sections.push(entry);
              return () => {
                const at = guards.sections.indexOf(entry);
                if (at >= 0) guards.sections.splice(at, 1);
              };
            }
          };
        }
        return services[name];
      },
      on() {
        return () => undefined;
      },
      effect(fn) {
        const cleanup = fn();
        let disposed = false;
        const dispose = () => {
          if (disposed) return;
          disposed = true;
          guards.effects.delete(dispose);
          if (typeof cleanup === 'function') cleanup();
        };
        guards.effects.add(dispose);
        return dispose;
      }
    };

    const agent = {
      id: sessionId,
      ctx: agentCtx,
      get status() {
        return sessions.get(sessionId)?.running ? 'running' : 'idle';
      },
      get session() {
        const s = sessions.get(sessionId);
        return s ? makeSessionView(s) : undefined;
      },
      model: {
        current: () => undefined,
        select: () => undefined
      },
      followup: (message) => {
        const sessionState = sessions.get(sessionId);
        const text = Array.isArray(message?.content)
          ? message.content
              .map((part) => (part.type === 'text' ? part.text : ''))
              .filter(Boolean)
              .join('\n')
          : '';
        pmFollowups.push({
          sessionId,
          text,
          summary: message?.source?.summary,
          sourceKind: message?.source?.kind,
          id: message?.id
        });
        if (sessionState) {
          const seq = ++sessionState.seq;
          sessionState.events.push({
            type: 'user/message',
            seq,
            time: Date.now(),
            data: { source: message?.source, message: { content: message?.content } }
          });
          sessionState.updatedAt = Date.now();
        }
      }
    };

    const record = { agent, guards, ctx: agentCtx };
    liveAgents.set(sessionId, record);
    return record;
  }

  function emitEvent(event, ...args) {
    if (event === 'api-session/status' && typeof args[0] === 'string') {
      const s = sessions.get(args[0]);
      if (s) {
        s.running = Boolean(args[1]);
        s.updatedAt = Date.now();
      }
    }
    for (const fn of [...(listeners.get(event) ?? [])]) {
      fn(...args);
    }
  }

  function sessionStateOf(session) {
    const cur = sessionWorktreeStates.get(session.id);
    if (cur) return cur;
    const s = sessions.get(session.id);
    return { editable: !s?.stepped, created: null, request: null };
  }

  async function createWorktreeForAgent(agent, options = {}) {
    const sid = agent.id;
    worktreeCreateCalls.push({ sessionId: sid, name: options.name ?? null });
    eventTimeline.push(`worktree.create:${sid}`);
    if (forceWorktreeCreateError) throw forceWorktreeCreateError;

    const cwd = workingDirs.get(sid) ?? sessions.get(sid)?.cwd;
    assert(cwd, `worktrees.create: missing working dir for session ${sid}`);

    // Execute REAL git worktree add so unborn repos / non-git repos fail exactly like real DSH.
    const repoRoot = git(cwd, ['rev-parse', '--show-toplevel']);
    const baseCommit = git(repoRoot, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']);
    const branch = options.name || `pm/auto-${sid}`;
    const wtPath = path.join(repoRoot, '.agents', 'worktrees', ...branch.split('/'));
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    git(repoRoot, ['worktree', 'add', '-b', branch, wtPath, baseCommit]);

    const created = { path: wtPath, branch, baseCommit, repositoryRoot: repoRoot };
    workingDirs.set(sid, wtPath);
    const s = sessions.get(sid);
    if (s) {
      s.cwd = wtPath;
      s.updatedAt = Date.now();
    }

    // Mirror real DSH behavior: sessionState.created only exists for pre-step sessions;
    // the worktree projection records every creation (including stepped followup sessions).
    if (!s?.stepped) {
      sessionWorktreeStates.set(sid, { editable: false, created, request: null });
    }
    const prev = worktreeProjections.get(sid) ?? [];
    worktreeProjections.set(sid, [...prev, { worktree: created, owned: true }]);
    emitEvent('worktree/session-changed', { sessionId: sid });
    return created;
  }

  async function enterWorktreeForAgent(agent, options = {}) {
    const sid = agent.id;
    const cwd = workingDirs.get(sid);
    assert(cwd, `worktrees.enter: missing working dir for session ${sid}`);
    const repoRoot = git(cwd, ['rev-parse', '--show-toplevel']);
    const targetPath = path.resolve(repoRoot, '.agents', 'worktrees', ...options.name.split('/'));
    assert(fs.existsSync(targetPath), `worktrees.enter target missing: ${targetPath}`);
    const wtList = git(repoRoot, ['worktree', 'list', '--porcelain']);
    assert(wtList.includes(options.name), `worktrees.enter branch not registered: ${options.name}`);
    worktreeEnterCalls.push({ sessionId: sid, name: options.name, path: targetPath });
    eventTimeline.push(`worktree.enter:${sid}`);
    workingDirs.set(sid, targetPath);
    const s = sessions.get(sid);
    if (s) s.cwd = targetPath;
    emitEvent('worktree/session-changed', { sessionId: sid });
    return { path: targetPath, branch: options.name };
  }

  async function exitWorktreeForAgent(agent) {
    const sid = agent.id;
    const ws = workspaces.find((w) => w.sessionIds.includes(sid));
    const mainDir = ws ? envPaths[ws.defaultEnvironmentId] : undefined;
    if (mainDir) {
      workingDirs.set(sid, mainDir);
      const s = sessions.get(sid);
      if (s) s.cwd = mainDir;
      emitEvent('worktree/session-changed', { sessionId: sid });
    }
    return { repositoryRoot: mainDir };
  }

  services = {
    profile: { root: tmpRoot, runtimeVersion: '0.4.0-rc.1' },
    webServer: {
      register: (route) => {
        prefixHandler = route.handler;
        return () => {
          if (prefixHandler === route.handler) prefixHandler = null;
        };
      }
    },
    workspaceRegistry: {
      environments: { mainDirectory: (id) => envPaths[id] },
      list: () => workspaces,
      get: (id) => workspaces.find((w) => w.id === id),
      resolveBySession: (sid) => workspaces.find((w) => w.sessionIds.includes(sid)),
      archiveSession: async (sid) => {
        archivedSessions.push(sid);
        for (const ws of workspaces) {
          ws.sessionIds = ws.sessionIds.filter((id) => id !== sid);
        }
      },
      unarchiveSession: async () => undefined
    },
    sessions: {
      get: (id) => {
        const s = sessions.get(id);
        return s ? makeSessionView(s) : undefined;
      },
      list: () => [...sessions.values()].map(makeSessionView),
      flush: async () => true
    },
    sessionController: {
      list: async () => ({
        items: [...sessions.values()].map((s) => ({
          sessionId: s.id,
          id: s.id,
          title: s.title,
          running: s.running,
          blank: s.blank,
          cwd: s.cwd,
          updatedAt: s.updatedAt,
          archived: s.archived,
          origin: s.origin
        }))
      }),
      create: async ({ workspaceId, cwd } = {}) => {
        const ws = workspaces.find((w) => w.id === workspaceId) ?? workspaces[0];
        const id = `session-created-${nextSeq++}`;
        const dir = cwd ?? (ws ? envPaths[ws.defaultEnvironmentId] : tmpRoot);
        if (ws) ws.sessionIds.push(id);
        const s = {
          id,
          title: '新会话',
          running: false,
          blank: true,
          stepped: false,
          cwd: dir,
          origin: undefined,
          archived: false,
          events: [],
          seq: 0,
          updatedAt: Date.now()
        };
        sessions.set(id, s);
        workingDirs.set(id, dir);
        createSessionCalls.push({ sessionId: id, workspaceId, cwd: dir });
        // DSH creates the session and its live agent synchronously so the host can mount the QA guard
        // before the very first research prompt is sent.
        createAgentRecord(id);
        eventTimeline.push(`create:${id}`);
        return { sessionId: id };
      },
      prompt: async (req) => {
        const sid = req.sessionId;
        const text = req.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('\n');
        const remainingFailures = promptFailures.get(sid) ?? 0;
        const failed = remainingFailures > 0;
        const deferred = deferredPromptUserEvents.has(sid);
        const entry = {
          sessionId: sid,
          text,
          content: req.content,
          mode: req.mode,
          failed,
          userEventDeferred: deferred && !failed,
          guard: guardStateFor(sid),
          at: Date.now()
        };
        promptCalls.push(entry);
        eventTimeline.push(`prompt:${sid}`);
        if (failed) {
          promptFailures.set(sid, remainingFailures - 1);
          throw new Error(`simulated prompt delivery failure for ${sid} (quick-qa-promotion-test)`);
        }
        if (deferred) {
          deferredPromptUserEvents.delete(sid);
        } else {
          appendUserMessage(sid, text);
        }
        const s = sessions.get(sid);
        if (s) {
          s.blank = false;
          s.stepped = true;
          s.running = true;
          s.updatedAt = Date.now();
        }
        return { accepted: true };
      },
      rename: async ({ sessionId, title }) => {
        const s = sessions.get(sessionId);
        if (s) {
          s.title = title;
          s.updatedAt = Date.now();
        }
        return { ok: true };
      },
      resolveAgent: async (sessionId) => {
        const rec = liveAgents.get(sessionId);
        if (!rec) return { error: { message: `Unknown session ${sessionId}`, code: 'NOT_LIVE' } };
        return { agent: rec.agent };
      }
    },
    sessionQuery: {
      readTitleSnapshots: async () => []
    },
    agents: {
      list: () => [...liveAgents.values()].map((rec) => rec.agent),
      get: (id) => liveAgents.get(id)?.agent,
      create: async (options = {}) => {
        const id = options.sessionId ?? `pm-hidden-${nextSeq++}`;
        const dir =
          options.meta?.cwd ?? (workspaces[0] ? envPaths[workspaces[0].defaultEnvironmentId] : tmpRoot);
        if (!sessions.has(id)) {
          sessions.set(id, {
            id,
            title: '',
            running: false,
            blank: true,
            stepped: false,
            cwd: dir,
            origin: options.meta?.origin ?? 'side',
            archived: false,
            events: [],
            seq: 0,
            updatedAt: Date.now()
          });
          workingDirs.set(id, dir);
        }
        const rec = createAgentRecord(id);
        agentCreateCalls.push({
          agentId: id,
          hasSetup: typeof options.setup === 'function',
          origin: options.meta?.origin ?? null
        });
        options.setup?.(rec.ctx, rec.agent);
        emitEvent('agent/created', { agent: rec.agent });
        return {
          agent: rec.agent,
          dispose: async () => {
            const live = liveAgents.get(id);
            if (!live) return;
            emitEvent('agent/disposed', { agent: live.agent });
            for (const dispose of [...live.guards.effects]) {
              try {
                dispose();
              } catch {
                // ignore
              }
            }
            if (liveAgents.get(id) === live) liveAgents.delete(id);
          }
        };
      },
      resume: async (options = {}) => {
        const sid = options.resumeSessionId;
        assert(sessions.has(sid), `agents.resume: cannot resume unknown session ${sid}`);
        resumeCalls.push({ resumeSessionId: sid, hasSetup: typeof options.setup === 'function' });
        const rec = createAgentRecord(sid);
        options.setup?.(rec.ctx, rec.agent);
        emitEvent('agent/created', { agent: rec.agent });
        return {
          agent: rec.agent,
          dispose: async () => {
            const live = liveAgents.get(sid);
            if (!live) return;
            emitEvent('agent/disposed', { agent: live.agent });
            for (const dispose of [...live.guards.effects]) {
              try {
                dispose();
              } catch {
                // ignore
              }
            }
            if (liveAgents.get(sid) === live) liveAgents.delete(sid);
          }
        };
      }
    },
    workingDirectory: {
      get: (session) => workingDirs.get(session.id) ?? session.header?.cwd,
      set: async (agent, nextPath) => {
        const canonical = path.resolve(nextPath);
        workingDirs.set(agent.id, canonical);
        const s = sessions.get(agent.id);
        if (s) {
          s.cwd = canonical;
          s.updatedAt = Date.now();
        }
        return canonical;
      }
    },
    sessionProjections: {
      getProjections: (session, keys) => {
        const values = {};
        if (keys.includes('worktree')) {
          values['worktree'] = worktreeProjections.get(session.id) ?? [];
        }
        return { values };
      }
    },
    worktrees: {
      sessionState: sessionStateOf,
      create: createWorktreeForAgent,
      enter: enterWorktreeForAgent,
      exit: exitWorktreeForAgent
    },
    tools: {
      register: (def) => {
        registeredTool = def;
        return () => {
          if (registeredTool === def) registeredTool = null;
        };
      }
    }
  };

  for (const spec of workspacesSpec) {
    const wsDir = path.join(tmpRoot, 'repos', spec.id);
    if (spec.git === 'committed') initCommittedGitRepo(wsDir);
    else if (spec.git === 'unborn') initUnbornGitRepo(wsDir);
    else fs.mkdirSync(wsDir, { recursive: true });

    const envId = `env-${spec.id}`;
    envPaths[envId] = wsDir;
    const ws = {
      id: spec.id,
      defaultEnvironmentId: envId,
      title: spec.title || spec.id,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sessionIds: []
    };
    workspaces.push(ws);

    for (const init of spec.initialSessions ?? []) {
      sessions.set(init.id, {
        id: init.id,
        title: init.title || `会话 ${init.id}`,
        running: Boolean(init.running),
        blank: Boolean(init.blank ?? false),
        stepped: Boolean(init.stepped ?? true),
        cwd: wsDir,
        origin: init.origin,
        archived: false,
        events: [],
        seq: 0,
        updatedAt: Date.now()
      });
      ws.sessionIds.push(init.id);
      workingDirs.set(init.id, wsDir);
      createAgentRecord(init.id);
    }
  }

  const hostCtx = {
    get: (name) => services[name],
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => {
        listeners.get(event)?.delete(fn);
      };
    },
    effect: (fn) => {
      const cleanup = fn();
      let disposed = false;
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        hostEffects.delete(dispose);
        if (typeof cleanup === 'function') cleanup();
      };
      hostEffects.add(dispose);
      return dispose;
    }
  };

  const storeModule = await import(pathToFileURL(path.join(ROOT, 'dist', 'storage', 'pm-store.js')).href);
  const helperStore = new storeModule.PmStore(tmpRoot);

  function readMeta(archiveId) {
    const metaPath = path.join(tmpRoot, 'plugins', 'pixel-pm', 'projects', archiveId, 'meta.json');
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const validated = helperStore.getMetaByArchiveId(archiveId);
    assert(validated, `meta.json for ${archiveId} must validate against the PmMeta contract`);
    return raw;
  }

  async function callApi(method, subPath, bodyObj) {
    assert(prefixHandler, 'HTTP prefix handler not registered');
    let statusCode = 200;
    let payload = '';
    const chunks = bodyObj ? [Buffer.from(JSON.stringify(bodyObj), 'utf8')] : [];
    const req = {
      method,
      url: `/api/pixel-office-pm${subPath}`,
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk;
      },
      on: () => undefined
    };
    const res = {
      writeHead: (code) => {
        statusCode = code;
      },
      end: (text) => {
        payload = String(text ?? '');
      },
      write: () => undefined,
      on: () => undefined
    };
    await prefixHandler(req, res);
    return { statusCode, json: payload ? JSON.parse(payload) : null };
  }

  function detachLiveAgent(sessionId) {
    const rec = liveAgents.get(sessionId);
    if (!rec) return false;
    // Simulate DSH agent disposal: the host dismantles the prompt binding on agent/disposed.
    emitEvent('agent/disposed', { agent: rec.agent });
    for (const dispose of [...rec.guards.effects]) {
      try {
        dispose();
      } catch {
        // ignore
      }
    }
    liveAgents.delete(sessionId);
    const s = sessions.get(sessionId);
    if (s) {
      s.running = false;
      s.updatedAt = Date.now();
    }
    return true;
  }

  async function reloadHost({ clearAgents = true, idleAllSessions = true } = {}) {
    for (const dispose of [...hostEffects]) {
      try {
        dispose();
      } catch {
        // ignore
      }
    }
    hostEffects.clear();
    if (clearAgents) {
      for (const rec of [...liveAgents.values()]) {
        for (const dispose of [...rec.guards.effects]) {
          try {
            dispose();
          } catch {
            // ignore
          }
        }
      }
      liveAgents.clear();
    }
    if (idleAllSessions) {
      for (const s of sessions.values()) {
        s.running = false;
        s.updatedAt = Date.now();
      }
    }
    hostModule.apply(hostCtx);
    await sleep(180);
  }

  function cleanup() {
    for (const dispose of [...hostEffects]) {
      try {
        dispose();
      } catch {
        // ignore
      }
    }
    hostEffects.clear();
    for (const rec of [...liveAgents.values()]) {
      for (const dispose of [...rec.guards.effects]) {
        try {
          dispose();
        } catch {
          // ignore
        }
      }
    }
    liveAgents.clear();
    if (prevDshHome === undefined) delete process.env['DSH_HOME'];
    else process.env['DSH_HOME'] = prevDshHome;
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore Windows git file lock leftovers
    }
  }

  hostModule = await import(pathToFileURL(path.join(ROOT, 'dist', 'host', 'index.js')).href);
  hostModule.apply(hostCtx);
  // Allow initial hydrateLiveSessions() microtasks to settle.
  await sleep(140);

  return {
    tmpRoot,
    envPaths,
    workspaces,
    promptCalls,
    createSessionCalls,
    agentCreateCalls,
    resumeCalls,
    worktreeCreateCalls,
    worktreeEnterCalls,
    eventTimeline,
    pmFollowups,
    archivedSessions,
    emitEvent,
    callApi,
    readMeta,
    appendUserMessage,
    appendAssistantMessage,
    getGuardState: guardStateFor,
    failNextPrompt: (sessionId, times = 1) => {
      promptFailures.set(sessionId, (promptFailures.get(sessionId) ?? 0) + times);
    },
    deferNextPromptUserEvent: (sessionId) => {
      deferredPromptUserEvents.add(sessionId);
    },
    detachLiveAgent,
    reloadHost,
    isAgentLive: (sessionId) => liveAgents.has(sessionId),
    getSession: (sessionId) => {
      const s = sessions.get(sessionId);
      if (!s) return undefined;
      return {
        id: s.id,
        title: s.title,
        running: s.running,
        blank: s.blank,
        stepped: s.stepped,
        cwd: s.cwd,
        events: s.events.slice(),
        seq: s.seq
      };
    },
    getSessionIds: () => [...sessions.keys()],
    getWorkspaceSessionIds: (workspaceId) => [
      ...(workspaces.find((w) => w.id === workspaceId)?.sessionIds ?? [])
    ],
    get tool() {
      return registeredTool;
    },
    cleanup
  };
}

async function run() {
  // =========================================================================
  // 1. Tool promote_quick_qa (with text): same session, guard switch, role/count, disk meta
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [{ id: 'ws-tool', title: 'ToolPromoteRepo', git: 'committed' }]
    });
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const archiveId = snap0.leaders[0].archiveId;

      const qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId,
        title: '只读调研·转正',
        text: '查一下设置页字段来自哪个模块'
      });
      assert(
        qa.ok === true && qa.action === 'start_quick_qa' && typeof qa.sessionId === 'string',
        `Scenario 1: start_quick_qa failed: ${fmt(qa)}`
      );
      const sid = qa.sessionId;

      assert(h.promptCalls.length === 1, `Scenario 1: expected exactly 1 prompt after start_quick_qa, got ${h.promptCalls.length}`);
      assertPromptCall(
        h,
        0,
        {
          sessionId: sid,
          qaGuardActive: true,
          includes: ['【只读调研任务】', '查一下设置页字段来自哪个模块'],
          excludes: ['【转入正式工位】']
        },
        'Scenario 1 QA start'
      );

      let meta = h.readMeta(archiveId);
      assertQaRole(meta, sid, 'Scenario 1 after start_quick_qa', '只读调研·转正');
      assertQaGuardAttached(h, sid, 'Scenario 1 after start_quick_qa');
      assert(
        h.createSessionCalls.length === 1 && h.createSessionCalls[0].sessionId === sid,
        `Scenario 1: expected exactly one created session ${sid}, got ${fmt(h.createSessionCalls)}`
      );
      assert(
        sortedCopy(h.getWorkspaceSessionIds('ws-tool')).join(',') === sid,
        `Scenario 1: workspace sessions expected [${sid}], got ${fmt(h.getWorkspaceSessionIds('ws-tool'))}`
      );

      // Keep a real historical QA event in the session log to prove it survives promotion.
      const qaAnswerSeq = h.appendAssistantMessage(sid, '调研结论：字段来自 settings 模块的 layout 配置。');
      assert(qaAnswerSeq === 2, `Scenario 1: expected QA answer event seq 2, got ${qaAnswerSeq}`);

      const snapBefore = (await h.callApi('GET', '/snapshot')).json;
      let leader = leaderOf(snapBefore, pmId);
      assert(
        leader.quickQa && leader.quickQa.title === '只读调研·转正',
        `Scenario 1: before promotion leader.quickQa must show the QA title, got ${fmt(leader.quickQa)}`
      );
      assert(leader.quickQaSessionId === sid, `Scenario 1: before promotion quickQaSessionId expected ${sid}, got ${fmt(leader.quickQaSessionId)}`);
      assert(
        sortedCopy(leader.quickQaSessionIds).join(',') === sid,
        `Scenario 1: before promotion quickQaSessionIds expected [${sid}], got ${fmt(leader.quickQaSessionIds)}`
      );
      assert(tasksOf(snapBefore, pmId).length === 0, `Scenario 1: QA must not appear in tasks before promotion, got ${fmt(tasksOf(snapBefore, pmId))}`);

      const promoted = await h.tool.execute({
        action: 'promote_quick_qa',
        pmId,
        text: '请实现字段校验并补充单元测试'
      });
      assert(
        promoted.ok === true && promoted.action === 'promote_quick_qa' && promoted.promotedFromQa === true,
        `Scenario 1: promote_quick_qa failed: ${fmt(promoted)}`
      );
      assert(promoted.sessionId === sid, `Scenario 1: promote must reuse sessionId ${sid}, got ${fmt(promoted.sessionId)}`);
      assert(promoted.title === '只读调研·转正', `Scenario 1: promoted title expected QA title, got ${fmt(promoted.title)}`);
      assert(promoted.usedWorktree === true, `Scenario 1: Clean Main isolates repo_mutation promotion in git repo, got usedWorktree=${fmt(promoted.usedWorktree)}`);

      assert(h.promptCalls.length === 2, `Scenario 1: expected 2 prompts (QA + promotion), got ${h.promptCalls.length}`);
      assertPromptCall(
        h,
        1,
        {
          sessionId: sid,
          qaGuardActive: false,
          includes: ['【转入正式工位】', '先前的只读限制已解除', '请实现字段校验并补充单元测试'],
          excludes: ['【只读调研任务】']
        },
        'Scenario 1 promote'
      );

      assert(
        h.createSessionCalls.length === 1 && h.createSessionCalls[0].sessionId === sid,
        `Scenario 1: promotion must not create a new session, got ${fmt(h.createSessionCalls)}`
      );
      assert(h.agentCreateCalls.length === 0, `Scenario 1: promotion must not create a new agent, got ${fmt(h.agentCreateCalls)}`);
      assert(
        sortedCopy(h.getWorkspaceSessionIds('ws-tool')).join(',') === sid,
        `Scenario 1: promotion must keep exactly the same workspace session, got ${fmt(h.getWorkspaceSessionIds('ws-tool'))}`
      );
      assertQaGuardLifted(h, sid, 'Scenario 1 after promotion');

      const events = h.getSession(sid).events;
      const researchEvent = events.find(
        (e) => e.type === 'user/message' && textOfEvent(e).includes('查一下设置页字段来自哪个模块')
      );
      const answerEvent = events.find(
        (e) =>
          e.type === 'assistant/message' &&
          textOfEvent(e).includes('调研结论：字段来自 settings 模块的 layout 配置。')
      );
      const codingEvent = events.find(
        (e) => e.type === 'user/message' && textOfEvent(e).includes('请实现字段校验并补充单元测试')
      );
      assert(researchEvent && researchEvent.seq === 1, `Scenario 1: original QA prompt event must be preserved with seq 1, got events=${fmt(events)}`);
      assert(answerEvent && answerEvent.seq === 2, `Scenario 1: historical QA answer event must be preserved with seq 2, got events=${fmt(events)}`);
      assert(codingEvent && codingEvent.seq === 3, `Scenario 1: promotion prompt event expected seq 3, got events=${fmt(events)}`);
      assert(events.length === 3, `Scenario 1: expected 3 history events after promotion, got ${events.length}: ${fmt(events)}`);

      const snapAfter = (await h.callApi('GET', '/snapshot')).json;
      leader = leaderOf(snapAfter, pmId);
      assert(leader.quickQa === null, `Scenario 1: leader.quickQa must be null after promotion, got ${fmt(leader.quickQa)}`);
      assert(leader.quickQaSessionId === null, `Scenario 1: leader.quickQaSessionId must be null after promotion, got ${fmt(leader.quickQaSessionId)}`);
      assert(
        (leader.quickQaSessionIds ?? []).length === 0,
        `Scenario 1: leader.quickQaSessionIds must be empty after promotion, got ${fmt(leader.quickQaSessionIds)}`
      );
      const tasks = tasksOf(snapAfter, pmId);
      assert(tasks.length === 1, `Scenario 1: expected exactly 1 task after promotion, got ${fmt(tasks.map((t) => ({ id: t.id, sessionId: t.sessionId, status: t.status })))}`);
      assert(tasks[0].sessionId === sid && tasks[0].id === sid, `Scenario 1: promoted task must be the exact same session ${sid}, got ${fmt(tasks[0])}`);
      assert(tasks[0].status === 'running', `Scenario 1: promoted task should be running, got ${fmt({ status: tasks[0].status, progress: tasks[0].progress })}`);
      assert(
        tasks.filter((t) => (t.sessionId ?? t.id) === sid).length === 1,
        `Scenario 1: session ${sid} must not be duplicated in tasks, got ${fmt(tasks)}`
      );

      meta = h.readMeta(archiveId);
      assertDeskRole(meta, sid, 'Scenario 1 after promotion', '只读调研·转正');
      assert(
        Object.keys(meta.dispatchedSessions ?? {}).length === 1 && meta.dispatchedSessions[sid],
        `Scenario 1: expected exactly one dispatched desk record, got ${fmt(meta.dispatchedSessions)}`
      );
      assert(
        meta.dispatchedSessions[sid].reportAfterUserSeq === 1,
        `Scenario 1: reportAfterUserSeq must capture QA baseline seq 1, got ${fmt(meta.dispatchedSessions[sid].reportAfterUserSeq)}`
      );

      console.log('[PASS] Scenario 1: tool promote_quick_qa reuses session, swaps guard, keeps history and updates roles/counts');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 2. HTTP POST /quick-qa/promote (UI button): pure conversion, ZERO prompt,
  //    preserved title, quiet standby desk, idempotent repeat, reload & manual follow-up
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [{ id: 'ws-http', title: 'HttpPromoteRepo', git: 'committed' }]
    });
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const archiveId = snap0.leaders[0].archiveId;

      const qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId,
        title: 'HTTP转正调研',
        text: '核对 HTTP 转正链路'
      });
      assert(qa.ok === true && qa.sessionId, `Scenario 2: start_quick_qa failed: ${fmt(qa)}`);
      const sid = qa.sessionId;
      assertPromptCall(
        h,
        0,
        { sessionId: sid, qaGuardActive: true, includes: ['【只读调研任务】', '核对 HTTP 转正链路'] },
        'Scenario 2 QA start'
      );
      h.appendAssistantMessage(sid, '调研结论：HTTP 转正链路复用同一会话。');
      h.emitEvent('api-session/status', sid, false);
      await sleep(60);

      const titleBeforePromote = h.getSession(sid).title;
      assert(
        titleBeforePromote === '[调研] HTTP转正调研',
        `Scenario 2: expected QA session title before promote, got ${fmt(titleBeforePromote)}`
      );
      const agentCreateCountBeforePromote = h.agentCreateCalls.length;

      const res = await h.callApi('POST', '/quick-qa/promote', { pmId, sessionId: sid });
      assert(res.statusCode === 200, `Scenario 2: HTTP promote expected 200, got ${res.statusCode}: ${fmt(res.json)}`);
      assert(res.json?.ok === true, `Scenario 2: HTTP promote must return ok:true, got ${fmt(res.json)}`);
      assert(
        res.json.promoted?.sessionId === sid,
        `Scenario 2: HTTP promoted.sessionId expected ${sid}, got ${fmt(res.json.promoted)}`
      );
      assert(
        res.json.promoted?.promptSent === false,
        `Scenario 2: pure UI promote must report promptSent=false, got ${fmt(res.json.promoted)}`
      );
      assert(res.json.promoted?.usedWorktree === true, `Scenario 2: Clean Main HTTP promote should isolate in git repo, got ${fmt(res.json.promoted)}`);
      const worktreeBranch = res.json.promoted?.worktreeBranch;
      assert(typeof worktreeBranch === 'string' && worktreeBranch.startsWith('pm/'), `Scenario 2: HTTP promote worktreeBranch expected pm/*, got ${fmt(res.json.promoted)}`);

      // ZERO auto-prompt: only the original start_quick_qa prompt exists!
      assert(h.promptCalls.length === 1, `Scenario 2: pure promote MUST NOT send any prompt, got ${h.promptCalls.length}: ${fmt(h.promptCalls)}`);
      assert(
        h.getSession(sid).events.length === 2,
        `Scenario 2: pure promote MUST add zero events (keep only original QA prompt + answer), got ${fmt(h.getSession(sid).events)}`
      );
      assert(
        h.getSession(sid).title === titleBeforePromote,
        `Scenario 2: pure promote MUST NOT rewrite session title; expected ${fmt(titleBeforePromote)}, got ${fmt(h.getSession(sid).title)}`
      );
      assert(
        h.getSession(sid).running === false,
        `Scenario 2: pure promote MUST NOT start a new turn / set running=true`
      );

      assert(
        h.createSessionCalls.length === 1 && h.createSessionCalls[0].sessionId === sid,
        `Scenario 2: HTTP promote must not create a new session, got ${fmt(h.createSessionCalls)}`
      );
      assert(
        h.agentCreateCalls.length === agentCreateCountBeforePromote,
        `Scenario 2: HTTP promote must not create a new agent, got ${fmt(h.agentCreateCalls.slice(agentCreateCountBeforePromote))}`
      );
      assertQaGuardLifted(h, sid, 'Scenario 2 after HTTP promote');

      const responseLeader = leaderOf(res.json.snapshot, pmId);
      assert(responseLeader.quickQa === null, `Scenario 2: HTTP response snapshot leader.quickQa must be null, got ${fmt(responseLeader.quickQa)}`);
      assert(responseLeader.quickQaSessionId === null, `Scenario 2: HTTP response snapshot quickQaSessionId must be null, got ${fmt(responseLeader.quickQaSessionId)}`);
      const responseTasks = tasksOf(res.json.snapshot, pmId);
      assert(responseTasks.length === 1 && responseTasks[0].sessionId === sid, `Scenario 2: HTTP response snapshot must show exactly one desk for ${sid}, got ${fmt(responseTasks)}`);
      assert(
        responseTasks[0].status === 'done' && responseTasks[0].read === true && Boolean(responseTasks[0].acknowledgedAt),
        `Scenario 2: pure promoted desk must be quietly seated standby (done+read+acknowledgedAt), got ${fmt(responseTasks[0])}`
      );

      const snap = (await h.callApi('GET', '/snapshot')).json;
      const leader = leaderOf(snap, pmId);
      assert(leader.quickQa === null && leader.quickQaSessionId === null, `Scenario 2: snapshot must clear QA pointers, got quickQa=${fmt(leader.quickQa)} quickQaSessionId=${fmt(leader.quickQaSessionId)}`);
      const tasks = tasksOf(snap, pmId);
      assert(tasks.length === 1 && tasks[0].sessionId === sid && tasks[0].id === sid, `Scenario 2: snapshot must contain exactly the same session as a single desk, got ${fmt(tasks.map((t) => ({ id: t.id, sessionId: t.sessionId, status: t.status })))}`);
      assert(tasks[0].status === 'done' && tasks[0].read === true, `Scenario 2: promoted desk should be standby (done+read), not running, got ${fmt(tasks[0])}`);

      const meta = h.readMeta(archiveId);
      assertDeskRole(meta, sid, 'Scenario 2 after HTTP promote', 'HTTP转正调研', false, true);
      assert(Boolean(meta.sessionLifecycles?.[sid]?.acknowledgedAt), `Scenario 2: silent standby lifecycle must record acknowledgedAt, got ${fmt(meta.sessionLifecycles?.[sid])}`);
      assert(Object.keys(meta.dispatchedSessions ?? {}).length === 1, `Scenario 2: expected one dispatched desk record, got ${fmt(meta.dispatchedSessions)}`);

      // Idempotent duplicate click on already-promoted sessionId: no duplicate desk/worktree/session/prompt!
      const dupRes = await h.callApi('POST', '/quick-qa/promote', { pmId, sessionId: sid });
      assert(dupRes.statusCode === 200 && dupRes.json?.ok === true, `Scenario 2: duplicate pure promote must be idempotent 200, got ${dupRes.statusCode}: ${fmt(dupRes.json)}`);
      assert(
        dupRes.json.promoted?.sessionId === sid &&
          dupRes.json.promoted?.alreadyDesk === true &&
          dupRes.json.promoted?.promptSent === false &&
          dupRes.json.promoted?.worktreeBranch === worktreeBranch,
        `Scenario 2: duplicate pure promote must reuse existing desk & worktree without sending prompt, got ${fmt(dupRes.json.promoted)}`
      );
      assert(h.promptCalls.length === 1, `Scenario 2: duplicate pure promote must not send prompt, got ${h.promptCalls.length}`);
      assert(h.createSessionCalls.length === 1, `Scenario 2: duplicate pure promote must not create session, got ${h.createSessionCalls.length}`);
      assert(h.getSession(sid).events.length === 2, `Scenario 2: duplicate pure promote must not append events, got ${h.getSession(sid).events.length}`);

      // Reload / Host restart preserves pure-promoted desk with zero forged prompt records.
      await h.reloadHost();
      const snapReloaded = (await h.callApi('GET', '/snapshot')).json;
      const leaderReloaded = leaderOf(snapReloaded, pmId);
      assert(leaderReloaded.quickQa === null && leaderReloaded.quickQaSessionId === null, `Scenario 2 reload: QA pointers must stay cleared`);
      const tasksReloaded = tasksOf(snapReloaded, pmId);
      assert(
        tasksReloaded.length === 1 && tasksReloaded[0].sessionId === sid && tasksReloaded[0].status === 'done' && tasksReloaded[0].read === true,
        `Scenario 2 reload: pure promoted desk must remain quietly seated after reload, got ${fmt(tasksReloaded)}`
      );
      assert(h.getSession(sid).events.length === 2, `Scenario 2 reload: no forged prompt events after reload, got ${fmt(h.getSession(sid).events)}`);

      // Manual user follow-up after pure promotion runs normally in the desk with read-only lifted!
      h.appendUserMessage(sid, '请按刚才的调研直接修复这个问题');
      h.emitEvent('session/event', { session: h.getSession(sid), event: { type: 'turn/start', seq: 3, time: Date.now() } });
      h.emitEvent('api-session/status', sid, true);
      await sleep(60);
      const snapManualRun = (await h.callApi('GET', '/snapshot')).json;
      const runningTask = taskFor(snapManualRun, sid);
      assert(runningTask && runningTask.status === 'running' && runningTask.read !== true, `Scenario 2 manual follow-up: desk must become running, got ${fmt(runningTask)}`);
      h.appendAssistantMessage(sid, '已按你的手动指令完成修复。');
      h.emitEvent('session/event', { session: h.getSession(sid), event: { type: 'turn/end', seq: 4, time: Date.now(), data: { turn: 2, reason: { kind: 'completed' } } } });
      h.emitEvent('api-session/status', sid, false);
      await sleep(80);
      const snapManualDone = (await h.callApi('GET', '/snapshot')).json;
      const doneTask = taskFor(snapManualDone, sid);
      assert(doneTask && doneTask.status === 'done' && doneTask.read !== true, `Scenario 2 manual follow-up: desk must settle as unread done after manual turn, got ${fmt(doneTask)}`);

      console.log('[PASS] Scenario 2: HTTP /quick-qa/promote converts purely (0 prompts, 0 title rewrite, standby desk, idempotent, reload-safe, manual follow-up works)');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 2b. Tool promote_quick_qa with omitted or whitespace-only text: pure conversion,
  //     ZERO prompt, ZERO title overwrite, PM waitGuard NOT sealed/deadlocked
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [{ id: 'ws-blank-tool', title: 'BlankToolPromoteRepo', git: 'committed' }]
    });
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const archiveId = snap0.leaders[0].archiveId;

      const qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId,
        title: '空白文本转正调研',
        text: '查一下空白文本转正'
      });
      assert(qa.ok === true && qa.sessionId, `Scenario 2b: start_quick_qa failed: ${fmt(qa)}`);
      const sid = qa.sessionId;
      h.appendAssistantMessage(sid, '调研结论：待确认。');
      h.emitEvent('api-session/status', sid, false);
      await sleep(60);

      const originalTitle = h.getSession(sid).title;
      const promoted = await h.tool.execute({
        action: 'promote_quick_qa',
        pmId,
        sessionId: sid,
        text: '   \n\t  '
      });
      assert(
        promoted.ok === true &&
          promoted.promotedFromQa === true &&
          promoted.promptSent === false &&
          promoted.async === false &&
          promoted.turnSealed === false &&
          promoted.awaitingReturn === false &&
          promoted.sessionId === sid,
        `Scenario 2b: whitespace text promote_quick_qa must run pure standby promotion, got ${fmt(promoted)}`
      );
      assert(h.promptCalls.length === 1, `Scenario 2b: whitespace text promote_quick_qa MUST NOT send prompt, got ${h.promptCalls.length}`);
      assert(h.getSession(sid).events.length === 2, `Scenario 2b: zero events added on whitespace pure promotion`);
      assert(h.getSession(sid).title === originalTitle, `Scenario 2b: title must not be overwritten, got ${fmt(h.getSession(sid).title)}`);
      assertQaGuardLifted(h, sid, 'Scenario 2b after pure tool promote');
      const meta = h.readMeta(archiveId);
      assertDeskRole(meta, sid, 'Scenario 2b after pure tool promote', '空白文本转正调研', false, true);

      // PM waitGuard must NOT be locked — calling snapshot immediately succeeds!
      const snapTool = await h.tool.execute({ action: 'snapshot', pmId });
      assert(
        snapTool.ok !== false &&
          Array.isArray(snapTool.tasks) &&
          snapTool.tasks.length === 1 &&
          snapTool.tasks[0].sessionId === sid &&
          snapTool.quickQa === null,
        `Scenario 2b: PM snapshot must not be blocked after pure promote, got ${fmt(snapTool)}`
      );

      console.log('[PASS] Scenario 2b: tool promote_quick_qa with blank/omitted text converts purely without prompt or PM waitGuard deadlock');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 2c. Pure promotion failure (unborn Git repo) keeps original QA standing, read-only & context intact
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [{ id: 'ws-pure-fail', title: 'PureFailRepo', git: 'unborn' }]
    });
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const archiveId = snap0.leaders[0].archiveId;

      const qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId,
        title: '失败保留调研',
        text: '查一下失败回退'
      });
      assert(qa.ok === true && qa.sessionId, `Scenario 2c: start_quick_qa failed: ${fmt(qa)}`);
      const sid = qa.sessionId;
      h.appendAssistantMessage(sid, '调研结论：失败时必须保留上下文。');

      const res = await h.callApi('POST', '/quick-qa/promote', { pmId, sessionId: sid });
      assert(res.statusCode === 422 && res.json?.ok === false, `Scenario 2c: expected 422 failure, got ${res.statusCode}: ${fmt(res.json)}`);
      assert(typeof res.json?.error === 'string' && res.json.error.length > 0, `Scenario 2c: error must explain failure, got ${fmt(res.json)}`);
      assert(h.promptCalls.length === 1, `Scenario 2c: failed promote must not send prompt, got ${h.promptCalls.length}`);
      assert(h.getSession(sid).events.length === 2, `Scenario 2c: QA history must remain intact after failure`);
      assertQaGuardAttached(h, sid, 'Scenario 2c after failed pure promote');
      const meta = h.readMeta(archiveId);
      assertQaRole(meta, sid, 'Scenario 2c after failed pure promote', '失败保留调研');
      const snap = (await h.callApi('GET', '/snapshot')).json;
      assert(leaderOf(snap, pmId).quickQaSessionId === sid && tasksOf(snap, pmId).length === 0, `Scenario 2c: standing QA must remain and no desk created`);

      console.log('[PASS] Scenario 2c: failed pure promotion reports clear error and preserves standing QA, guard and context');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 3. followup_desk targeting an active QA session auto-promotes in place
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [{ id: 'ws-followup', title: 'FollowupPromoteRepo', git: 'committed' }]
    });
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const archiveId = snap0.leaders[0].archiveId;

      const qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId,
        title: '鉴权调研',
        text: '调研鉴权重试链路'
      });
      assert(qa.ok === true && qa.sessionId, `Scenario 3: start_quick_qa failed: ${fmt(qa)}`);
      const sid = qa.sessionId;
      h.appendAssistantMessage(sid, '调研结论：鉴权失败来自过期 token。');

      const followed = await h.tool.execute({
        action: 'followup_desk',
        pmId,
        sessionId: sid,
        text: '按调研结论实现鉴权重试'
      });
      assert(
        followed.ok === true && followed.action === 'followup_desk' && followed.promotedFromQa === true,
        `Scenario 3: followup_desk on active QA must auto-promote, got ${fmt(followed)}`
      );
      assert(followed.sessionId === sid, `Scenario 3: followup must reuse the QA session ${sid}, got ${fmt(followed.sessionId)}`);
      assert(followed.usedWorktree === true, `Scenario 3: Clean Main isolates repo_mutation followup promotion in git repo, got usedWorktree=${fmt(followed.usedWorktree)}`);
      assert(
        typeof followed.nextStep === 'string' && followed.nextStep.includes('原位转正'),
        `Scenario 3: nextStep should explain in-place promotion, got ${fmt(followed.nextStep)}`
      );

      assert(h.promptCalls.length === 2, `Scenario 3: expected 2 prompts, got ${h.promptCalls.length}`);
      assertPromptCall(
        h,
        1,
        {
          sessionId: sid,
          qaGuardActive: false,
          includes: ['【转入正式工位】', '按调研结论实现鉴权重试'],
          excludes: ['【只读调研任务】']
        },
        'Scenario 3 followup auto-promote'
      );

      assert(
        h.createSessionCalls.length === 1 && h.createSessionCalls[0].sessionId === sid,
        `Scenario 3: auto-promotion must not create a new session, got ${fmt(h.createSessionCalls)}`
      );
      assert(h.agentCreateCalls.length === 0, `Scenario 3: auto-promotion must not create a new agent, got ${fmt(h.agentCreateCalls)}`);
      assertQaGuardLifted(h, sid, 'Scenario 3 after auto-promotion');

      const snap = (await h.callApi('GET', '/snapshot')).json;
      const leader = leaderOf(snap, pmId);
      assert(leader.quickQa === null && leader.quickQaSessionId === null, `Scenario 3: snapshot must clear QA role after auto-promotion, got quickQa=${fmt(leader.quickQa)} quickQaSessionId=${fmt(leader.quickQaSessionId)}`);
      const tasks = tasksOf(snap, pmId);
      assert(tasks.length === 1 && tasks[0].sessionId === sid, `Scenario 3: expected exactly one desk for ${sid}, got ${fmt(tasks)}`);
      assert(tasks[0].status === 'running', `Scenario 3: promoted desk should be running, got ${tasks[0].status}`);

      const meta = h.readMeta(archiveId);
      assertDeskRole(meta, sid, 'Scenario 3 after auto-promotion', '鉴权调研');
      assert(Object.keys(meta.dispatchedSessions ?? {}).length === 1, `Scenario 3: expected one dispatched desk record, got ${fmt(meta.dispatchedSessions)}`);

      console.log('[PASS] Scenario 3: followup_desk auto-promotes active QA session and executes the given instruction');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 4. worktree policy + another running desk: bind real Git worktree BEFORE prompt,
  //    then idle -> pending acceptance card, waitingMerge, completion report with branch.
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [
        {
          id: 'ws-wt',
          title: 'WorktreePromoteRepo',
          git: 'committed',
          initialSessions: [
            { id: 'desk-other-running', title: '在岗工位', running: true, stepped: true }
          ]
        }
      ]
    });
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const archiveId = snap0.leaders[0].archiveId;
      const repoDir = h.envPaths['env-ws-wt'];
      assert(
        tasksOf(snap0, pmId).some((t) => (t.sessionId ?? t.id) === 'desk-other-running' && t.status === 'running'),
        `Scenario 4: other running desk must be visible before promotion, got ${fmt(tasksOf(snap0, pmId))}`
      );

      const qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId,
        title: '工作树隔离调研',
        text: '调研工作树隔离方案'
      });
      assert(qa.ok === true && qa.sessionId, `Scenario 4: start_quick_qa failed: ${fmt(qa)}`);
      const sid = qa.sessionId;
      h.appendAssistantMessage(sid, '调研结论：需要先绑定独立 worktree 再编码。');

      const promoted = await h.tool.execute({
        action: 'promote_quick_qa',
        pmId,
        text: '在独立工作树实现隔离功能'
      });
      assert(
        promoted.ok === true && promoted.promotedFromQa === true && promoted.sessionId === sid,
        `Scenario 4: worktree promotion failed: ${fmt(promoted)}`
      );
      assert(promoted.usedWorktree === true, `Scenario 4: expected usedWorktree:true, got ${fmt(promoted.usedWorktree)}`);
      assert(
        typeof promoted.worktreeBranch === 'string' && promoted.worktreeBranch.startsWith('pm/'),
        `Scenario 4: expected pm/* worktree branch, got ${fmt(promoted.worktreeBranch)}`
      );
      assert(promoted.worktreeReused === false, `Scenario 4: first promotion must create a fresh worktree, got worktreeReused=${fmt(promoted.worktreeReused)}`);

      assert(h.worktreeCreateCalls.length === 1 && h.worktreeCreateCalls[0].sessionId === sid, `Scenario 4: expected exactly one worktree.create for ${sid}, got ${fmt(h.worktreeCreateCalls)}`);
      const createIndex = h.eventTimeline.indexOf(`worktree.create:${sid}`);
      const promptIndex = h.eventTimeline.lastIndexOf(`prompt:${sid}`);
      assert(
        createIndex >= 0 && promptIndex > createIndex,
        `Scenario 4: worktree must be created and bound BEFORE the coding prompt; timeline=${fmt(h.eventTimeline)}`
      );
      assertPromptCall(
        h,
        1,
        {
          sessionId: sid,
          qaGuardActive: false,
          includes: ['【转入正式工位】', '在独立工作树实现隔离功能']
        },
        'Scenario 4 worktree promotion'
      );

      const wtDir = h.getSession(sid).cwd;
      const wtRoot = path.resolve(repoDir, '.agents', 'worktrees', 'pm');
      assert(
        wtDir && path.resolve(wtDir).startsWith(`${wtRoot}${path.sep}`),
        `Scenario 4: working directory must live under .agents/worktrees/pm/, got ${fmt(wtDir)}`
      );
      assert(fs.existsSync(wtDir), `Scenario 4: worktree directory must exist: ${wtDir}`);
      assert(wtDir !== repoDir, `Scenario 4: working directory must leave the main repo: ${wtDir}`);
      assert(
        git(wtDir, ['rev-parse', '--abbrev-ref', 'HEAD']) === promoted.worktreeBranch,
        `Scenario 4: checked out branch must match ${promoted.worktreeBranch}`
      );
      assert(
        git(repoDir, ['worktree', 'list', '--porcelain']).includes(promoted.worktreeBranch),
        `Scenario 4: real git worktree list must contain ${promoted.worktreeBranch}`
      );

      let meta = h.readMeta(archiveId);
      assertDeskRole(meta, sid, 'Scenario 4 after worktree promotion', '工作树隔离调研');

      const snapRunning = (await h.callApi('GET', '/snapshot')).json;
      const runningTask = taskFor(snapRunning, sid);
      assert(
        runningTask && runningTask.worktree?.branch === promoted.worktreeBranch,
        `Scenario 4: promoted task must surface its bound worktree, got ${fmt(runningTask?.worktree)}`
      );

      // Commit a real change inside the worktree and finish the promoted coding round.
      fs.writeFileSync(path.join(wtDir, 'quick-qa-promotion-feature.txt'), 'implemented from promoted QA\n', 'utf8');
      git(wtDir, ['add', 'quick-qa-promotion-feature.txt']);
      git(wtDir, ['commit', '-m', 'feat: implement quick qa promotion feature']);
      assert(git(wtDir, ['status', '--porcelain']) === '', 'Scenario 4: worktree must be clean after commit');

      h.appendAssistantMessage(sid, '已在独立工作树完成实现并提交 commit。');
      h.emitEvent('api-session/status', sid, true);
      await sleep(80);
      h.emitEvent('api-session/status', sid, false);

      const followup = await waitFor(
        () => h.pmFollowups.find((f) => f.text.includes('工位任务已完成')),
        { label: 'PM desk completion followup', timeout: 5000 }
      );
      const settledMeta = await waitFor(
        () => {
          const m = h.readMeta(archiveId);
          const card = (m.readyWorktrees ?? []).find((w) => w.branch === promoted.worktreeBranch);
          return card && card.status === 'pending' ? m : null;
        },
        { label: 'pending readyWorktrees acceptance card', timeout: 5000 }
      );

      const settledSnap = (await h.callApi('GET', '/snapshot')).json;
      const settledLeader = leaderOf(settledSnap, pmId);
      const card = (settledLeader.readyWorktrees ?? []).find((w) => w.branch === promoted.worktreeBranch);
      assert(card && card.status === 'pending', `Scenario 4: readyWorktrees must contain a pending card for ${promoted.worktreeBranch}, got ${fmt(settledLeader.readyWorktrees)}`);
      assert(card.changedFiles === 1, `Scenario 4: pending card expected changedFiles 1, got ${fmt(card.changedFiles)}`);
      assert(card.conflicts === 0, `Scenario 4: pending card expected conflicts 0, got ${fmt(card.conflicts)}`);
      assert(card.baseBranch === 'main', `Scenario 4: pending card baseBranch expected main, got ${fmt(card.baseBranch)}`);
      assert(
        path.resolve(card.worktreePath) === path.resolve(wtDir),
        `Scenario 4: pending card worktreePath expected ${wtDir}, got ${fmt(card.worktreePath)}`
      );
      assert(
        settledMeta.readyWorktrees.some((w) => w.branch === promoted.worktreeBranch && w.status === 'pending'),
        `Scenario 4: disk meta must persist the pending acceptance card, got ${fmt(settledMeta.readyWorktrees)}`
      );

      const promotedTask = taskFor(settledSnap, sid);
      assert(promotedTask, `Scenario 4: promoted task must remain visible after idle, got tasks=${fmt(tasksOf(settledSnap, pmId))}`);
      assert(promotedTask.status === 'done', `Scenario 4: promoted task expected done after idle, got ${fmt({ status: promotedTask.status, progress: promotedTask.progress })}`);
      assert(
        promotedTask.worktree?.waitingMerge === true,
        `Scenario 4: task.worktree.waitingMerge must be true while card is pending, got ${fmt(promotedTask.worktree)}`
      );
      assert(
        promotedTask.worktree?.branch === promoted.worktreeBranch,
        `Scenario 4: task.worktree.branch expected ${promoted.worktreeBranch}, got ${fmt(promotedTask.worktree)}`
      );

      assert(followup.sourceKind === 'pixel-pm-worker-settled', `Scenario 4: PM followup must be the worker-settled notice, got ${fmt(followup)}`);
      assert(followup.text.includes('[系统自动回传·工位任务已完成]'), `Scenario 4: PM followup must be a desk completion notice, got: ${JSON.stringify(followup.text)}`);
      assert(followup.text.includes(promoted.worktreeBranch), `Scenario 4: PM followup must include worktree branch ${promoted.worktreeBranch}, got: ${JSON.stringify(followup.text)}`);
      assert(followup.text.includes('1 个文件变更待验收'), `Scenario 4: PM followup must mention 1 changed file awaiting acceptance, got: ${JSON.stringify(followup.text)}`);
      assert(!followup.text.includes('只读调研已完成'), `Scenario 4: PM followup must not be a read-only research notice, got: ${JSON.stringify(followup.text)}`);
      assert(followup.sessionId !== sid, `Scenario 4: followup must be delivered to the PM session, not desk ${sid}`);
      assert(settledMeta.dispatchedSessions[sid].awaitingReport === false, `Scenario 4: awaitingReport should be consumed after completion report, got ${fmt(settledMeta.dispatchedSessions[sid])}`);

      console.log('[PASS] Scenario 4: worktree binds before prompt, pending acceptance card + waitingMerge + branch-aware completion report');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // =========================================================================
  // 5. legacy isolation=ask migrates transparently to V2 policy (worktree) & explicit shared override
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [
        {
          id: 'ws-ask',
          title: 'AskPolicyRepo',
          git: 'committed',
          initialSessions: [
            { id: 'desk-ask-running', title: '在岗工位', running: true, stepped: true }
          ]
        }
      ]
    });
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const archiveId = snap0.leaders[0].archiveId;
      const repoDir = h.envPaths['env-ws-ask'];

      // Legacy isolation=ask is transparently migrated to V2 policy ('worktree')
      const setAsk = await h.callApi('POST', '/prefs/set', { pmId, overrides: { isolation: 'ask' } });
      assert(setAsk.statusCode === 200 && setAsk.json.ok === true, `Scenario 5: failed to migrate legacy isolation=ask: ${fmt(setAsk.json)}`);
      assert(
        leaderOf(setAsk.json.snapshot, pmId).prefOverrides.isolation === 'worktree',
        `Scenario 5: legacy ask override must migrate to worktree, got ${fmt(leaderOf(setAsk.json.snapshot, pmId).prefOverrides)}`
      );

      const qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId,
        title: '确认策略调研',
        text: '调研隔离策略'
      });
      assert(qa.ok === true && qa.sessionId, `Scenario 5: start_quick_qa failed: ${fmt(qa)}`);
      const sid = qa.sessionId;
      h.appendAssistantMessage(sid, '调研结论：改代码自动按 V2 策略开独立工作树。');

      // Promoting under V2 policy automatically creates an isolated worktree without blocking
      const confirmed = await h.tool.execute({
        action: 'promote_quick_qa',
        pmId,
        text: '确认使用独立工作树实现'
      });
      assert(
        confirmed.ok === true && confirmed.promotedFromQa === true && confirmed.sessionId === sid,
        `Scenario 5: V2 policy promotion must succeed directly with worktree, got ${fmt(confirmed)}`
      );
      assert(confirmed.usedWorktree === true && confirmed.worktreeBranch?.startsWith('pm/'), `Scenario 5: V2 policy promotion must create worktree, got ${fmt(confirmed)}`);
      assert(h.worktreeCreateCalls.length === 1 && h.worktreeCreateCalls[0].sessionId === sid, `Scenario 5: expected one worktree.create for ${sid}, got ${fmt(h.worktreeCreateCalls)}`);
      assert(h.promptCalls.length === 2, `Scenario 5: confirmed promotion must send exactly one coding prompt, got ${h.promptCalls.length}`);
      assertPromptCall(
        h,
        1,
        {
          sessionId: sid,
          qaGuardActive: false,
          includes: ['【转入正式工位】', '确认使用独立工作树实现']
        },
        'Scenario 5 confirmed worktree promotion'
      );
      assert(
        h.eventTimeline.lastIndexOf(`prompt:${sid}`) > h.eventTimeline.indexOf(`worktree.create:${sid}`),
        `Scenario 5: worktree must be created before prompt, timeline=${fmt(h.eventTimeline)}`
      );

      const wtDir = h.getSession(sid).cwd;
      assert(
        wtDir && path.resolve(wtDir).startsWith(`${path.resolve(repoDir, '.agents', 'worktrees', 'pm')}${path.sep}`),
        `Scenario 5: confirmed promotion must enter .agents/worktrees/pm/, got ${fmt(wtDir)}`
      );
      assertQaGuardLifted(h, sid, 'Scenario 5 after confirmed promotion');

      const meta = h.readMeta(archiveId);
      assertDeskRole(meta, sid, 'Scenario 5 after confirmed promotion', '确认策略调研');
      assert(Object.keys(meta.dispatchedSessions ?? {}).length === 1, `Scenario 5: expected one dispatched desk record, got ${fmt(meta.dispatchedSessions)}`);

      const snapConfirmed = (await h.callApi('GET', '/snapshot')).json;
      const confirmedTasks = tasksOf(snapConfirmed, pmId);
      assert(confirmedTasks.length === 2, `Scenario 5: expected 2 tasks (other desk + promoted QA), got ${fmt(confirmedTasks.map((t) => ({ id: t.id, status: t.status, branch: t.worktree?.branch })))}`);
      assert(
        confirmedTasks.filter((t) => (t.sessionId ?? t.id) === sid).length === 1 && taskFor(snapConfirmed, sid)?.worktree?.branch === confirmed.worktreeBranch,
        `Scenario 5: promoted QA must appear exactly once with its worktree branch, got ${fmt(confirmedTasks)}`
      );
      assert(
        taskFor(snapConfirmed, 'desk-ask-running')?.status === 'running',
        `Scenario 5: pre-existing running desk must remain untouched, got ${fmt(taskFor(snapConfirmed, 'desk-ask-running'))}`
      );

      console.log('[PASS] Scenario 5: ask policy blocks without side effects, explicit isolationMode=worktree succeeds');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 6. Worktree creation failure (unborn Git repo + another running desk): fail closed
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [
        {
          id: 'ws-unborn',
          title: 'UnbornPromoteRepo',
          git: 'unborn',
          initialSessions: [
            { id: 'desk-unborn-running', title: '在岗工位', running: true, stepped: true }
          ]
        }
      ]
    });
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const archiveId = snap0.leaders[0].archiveId;

      const qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId,
        title: '无初始提交调研',
        text: '调研无初始提交仓库'
      });
      assert(qa.ok === true && qa.sessionId, `Scenario 6: start_quick_qa failed: ${fmt(qa)}`);
      const sid = qa.sessionId;
      h.appendAssistantMessage(sid, '调研结论：仓库没有初始提交，无法创建 worktree。');

      const failed = await h.tool.execute({
        action: 'promote_quick_qa',
        pmId,
        text: '尝试在无初始提交仓库实现'
      });
      assert(failed.ok === false && failed.async === false, `Scenario 6: unborn repo promotion must fail closed, got ${fmt(failed)}`);
      assert(failed.code === 'WORKTREE_NO_INITIAL_COMMIT', `Scenario 6: expected WORKTREE_NO_INITIAL_COMMIT, got ${fmt(failed)}`);
      assert(typeof failed.error === 'string' && failed.error.includes('初始提交'), `Scenario 6: error should explain missing initial commit, got ${fmt(failed.error)}`);
      assert(typeof failed.hint === 'string' && failed.hint.includes('保持只读'), `Scenario 6: hint must state QA stays read-only, got ${fmt(failed.hint)}`);
      assert(failed.sessionId === null, `Scenario 6: failed promote should not report a target session, got ${fmt(failed.sessionId)}`);

      assert(h.promptCalls.length === 1, `Scenario 6: failed worktree creation must not send any coding prompt, got ${fmt(h.promptCalls.map((c) => ({ sid: c.sessionId, guard: c.guard.qaGuardActive, text: c.text.slice(0, 40) })))}`);
      assert(h.worktreeCreateCalls.length === 1 && h.worktreeCreateCalls[0].sessionId === sid, `Scenario 6: expected one failed worktree.create attempt, got ${fmt(h.worktreeCreateCalls)}`);
      assert(h.createSessionCalls.length === 1 && h.createSessionCalls[0].sessionId === sid, `Scenario 6: failure must not create another session, got ${fmt(h.createSessionCalls)}`);
      assert(h.agentCreateCalls.length === 0, `Scenario 6: failure must not create another agent, got ${fmt(h.agentCreateCalls)}`);
      assert(
        sortedCopy(h.getWorkspaceSessionIds('ws-unborn')).join(',') ===
          sortedCopy(['desk-unborn-running', sid]).join(','),
        `Scenario 6: workspace sessions must remain [desk-unborn-running, ${sid}], got ${fmt(h.getWorkspaceSessionIds('ws-unborn'))}`
      );

      const meta = h.readMeta(archiveId);
      assertQaRole(meta, sid, 'Scenario 6 after failed promotion', '无初始提交调研');
      assert(meta.dispatchedSessions[sid].reportAfterUserSeq === undefined, `Scenario 6: failed promotion must not persist a baseline, got ${fmt(meta.dispatchedSessions[sid])}`);
      assertQaGuardAttached(h, sid, 'Scenario 6 after failed promotion');

      const snap = (await h.callApi('GET', '/snapshot')).json;
      const leader = leaderOf(snap, pmId);
      assert(leader.quickQa && leader.quickQa.title === '无初始提交调研', `Scenario 6: QA title must be unchanged, got ${fmt(leader.quickQa)}`);
      assert(leader.quickQaSessionId === sid, `Scenario 6: quickQaSessionId must remain ${sid}, got ${fmt(leader.quickQaSessionId)}`);
      const tasks = tasksOf(snap, pmId);
      assert(
        tasks.length === 1 && tasks[0].sessionId === 'desk-unborn-running',
        `Scenario 6: QA must not appear as a desk, only pre-existing running desk may be visible, got ${fmt(tasks.map((t) => ({ id: t.id, status: t.status })))}`
      );

      console.log('[PASS] Scenario 6: unborn repo worktree failure keeps QA role/guard, sends no prompt and creates no extra session');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 7a. Prompt delivery failure rolls back metadata and remounts QA guard; retry succeeds
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [{ id: 'ws-rollback', title: 'RollbackPromoteRepo', git: 'committed' }]
    });
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const archiveId = snap0.leaders[0].archiveId;

      const qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId,
        title: '支付回调调研',
        text: '调研支付回调验签'
      });
      assert(qa.ok === true && qa.sessionId, `Scenario 7a: start_quick_qa failed: ${fmt(qa)}`);
      const sid = qa.sessionId;
      h.appendAssistantMessage(sid, '调研结论：支付回调必须验签。');

      const eventsBefore = h.getSession(sid).events.map((e) => ({ type: e.type, seq: e.seq, text: textOfEvent(e) }));
      assert(eventsBefore.length === 2, `Scenario 7a: expected 2 QA history events, got ${fmt(eventsBefore)}`);
      assert(h.getSession(sid).title === '[调研] 支付回调调研', `Scenario 7a: QA title expected [调研] 支付回调调研, got ${fmt(h.getSession(sid).title)}`);

      h.failNextPrompt(sid, 1);
      const failed = await h.tool.execute({
        action: 'promote_quick_qa',
        pmId,
        text: '请修复支付回调验签'
      });
      assert(failed.ok === false && failed.async === false, `Scenario 7a: failed prompt must fail promotion, got ${fmt(failed)}`);
      assert(failed.code === 'SESSION_PROMPT_FAILED', `Scenario 7a: expected SESSION_PROMPT_FAILED, got ${fmt(failed)}`);
      assert(
        typeof failed.error === 'string' && failed.error.includes('转正后发送改造指令失败'),
        `Scenario 7a: error must explain post-promotion prompt failure, got ${fmt(failed.error)}`
      );
      assert(
        typeof failed.hint === 'string' && failed.hint.includes('已回滚'),
        `Scenario 7a: hint must state rollback to read-only research, got ${fmt(failed.hint)}`
      );

      assert(h.promptCalls.length === 2, `Scenario 7a: expected QA prompt + failed coding prompt, got ${h.promptCalls.length}`);
      assertPromptCall(
        h,
        1,
        {
          sessionId: sid,
          qaGuardActive: false,
          failed: true,
          includes: ['【转入正式工位】', '请修复支付回调验签']
        },
        'Scenario 7a failed promote attempt'
      );
      assert(
        h.promptCalls[1].guard.writeAllowed === true,
        `Scenario 7a: the failing prompt must have been attempted after the guard was lifted, got ${fmt(h.promptCalls[1].guard)}`
      );

      // Metadata rolled back atomically; no desk, no duplicate session, no lost context.
      const metaAfterFailure = h.readMeta(archiveId);
      assertQaRole(metaAfterFailure, sid, 'Scenario 7a after failed prompt', '支付回调调研');
      assert(
        metaAfterFailure.dispatchedSessions[sid].reportAfterUserSeq === undefined,
        `Scenario 7a: rollback must clear reportAfterUserSeq, got ${fmt(metaAfterFailure.dispatchedSessions[sid])}`
      );
      assert(h.createSessionCalls.length === 1 && h.createSessionCalls[0].sessionId === sid, `Scenario 7a: failure must not create a new session, got ${fmt(h.createSessionCalls)}`);
      assert(h.agentCreateCalls.length === 0, `Scenario 7a: failure must not create a new agent, got ${fmt(h.agentCreateCalls)}`);
      assert(
        sortedCopy(h.getWorkspaceSessionIds('ws-rollback')).join(',') === sid,
        `Scenario 7a: workspace sessions must stay [${sid}], got ${fmt(h.getWorkspaceSessionIds('ws-rollback'))}`
      );

      const eventsAfterFailure = h.getSession(sid).events.map((e) => ({ type: e.type, seq: e.seq, text: textOfEvent(e) }));
      assert(fmt(eventsAfterFailure) === fmt(eventsBefore), `Scenario 7a: failed promotion must not alter existing session events; before=${fmt(eventsBefore)} after=${fmt(eventsAfterFailure)}`);
      assert(
        h.getSession(sid).title === '[调研] 支付回调调研',
        `Scenario 7a: rollback must restore the research title, got ${fmt(h.getSession(sid).title)}`
      );
      assertQaGuardAttached(h, sid, 'Scenario 7a after failed prompt');

      const snapAfterFailure = (await h.callApi('GET', '/snapshot')).json;
      const leaderAfterFailure = leaderOf(snapAfterFailure, pmId);
      assert(leaderAfterFailure.quickQa && leaderAfterFailure.quickQa.title === '支付回调调研', `Scenario 7a: snapshot must still show active QA, got ${fmt(leaderAfterFailure.quickQa)}`);
      assert(leaderAfterFailure.quickQaSessionId === sid, `Scenario 7a: snapshot quickQaSessionId must remain ${sid}, got ${fmt(leaderAfterFailure.quickQaSessionId)}`);
      const tasksAfterFailure = tasksOf(snapAfterFailure, pmId);
      assert(tasksAfterFailure.length === 0, `Scenario 7a: no desk may appear after rollback, got ${fmt(tasksAfterFailure)}`);
      assert(!taskFor(snapAfterFailure, sid), `Scenario 7a: session ${sid} must not appear as a task after rollback`);

      // Retry succeeds and preserves the original context.
      const retried = await h.tool.execute({
        action: 'promote_quick_qa',
        pmId,
        text: '请修复支付回调验签'
      });
      assert(retried.ok === true && retried.promotedFromQa === true && retried.sessionId === sid, `Scenario 7a: retry must succeed on the same session, got ${fmt(retried)}`);
      assert(retried.usedWorktree === true, `Scenario 7a: Clean Main retry should reuse/use isolated worktree in git repo, got ${fmt(retried.usedWorktree)}`);
      assert(h.promptCalls.length === 3, `Scenario 7a: expected QA + failed + successful prompts, got ${h.promptCalls.length}`);
      assertPromptCall(
        h,
        2,
        {
          sessionId: sid,
          qaGuardActive: false,
          includes: ['【转入正式工位】', '请修复支付回调验签']
        },
        'Scenario 7a retry promotion'
      );
      assert(h.createSessionCalls.length === 1 && h.createSessionCalls[0].sessionId === sid, `Scenario 7a: retry must not create another session, got ${fmt(h.createSessionCalls)}`);
      assertQaGuardLifted(h, sid, 'Scenario 7a after retry');

      const retryEvents = h.getSession(sid).events;
      assert(
        retryEvents.some((e) => e.type === 'user/message' && textOfEvent(e).includes('调研支付回调验签')) &&
          retryEvents.some((e) => e.type === 'assistant/message' && textOfEvent(e).includes('调研结论：支付回调必须验签。')) &&
          retryEvents.some((e) => e.type === 'user/message' && textOfEvent(e).includes('请修复支付回调验签')),
        `Scenario 7a: original research context and retry instruction must coexist, got ${fmt(retryEvents)}`
      );

      const metaAfterRetry = h.readMeta(archiveId);
      assertDeskRole(metaAfterRetry, sid, 'Scenario 7a after retry', '支付回调调研');
      assert(metaAfterRetry.dispatchedSessions[sid].reportAfterUserSeq === 1, `Scenario 7a: retry baseline should be the original QA user seq 1, got ${fmt(metaAfterRetry.dispatchedSessions[sid].reportAfterUserSeq)}`);

      const snapAfterRetry = (await h.callApi('GET', '/snapshot')).json;
      const retryLeader = leaderOf(snapAfterRetry, pmId);
      assert(retryLeader.quickQa === null && retryLeader.quickQaSessionId === null, `Scenario 7a: retry must clear QA pointers, got quickQa=${fmt(retryLeader.quickQa)} quickQaSessionId=${fmt(retryLeader.quickQaSessionId)}`);
      const retryTasks = tasksOf(snapAfterRetry, pmId);
      assert(retryTasks.length === 1 && retryTasks[0].sessionId === sid, `Scenario 7a: retry must leave exactly one desk for ${sid}, got ${fmt(retryTasks)}`);
      assert(h.getSession(sid).title === '支付回调调研', `Scenario 7a: retry must restore the desk title, got ${fmt(h.getSession(sid).title)}`);

      console.log('[PASS] Scenario 7a: prompt failure rolls back metadata, remounts QA guard, preserves context; retry succeeds');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 7b. Concurrent double promote: workspace lock makes exactly one succeed
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [{ id: 'ws-race', title: 'RacePromoteRepo', git: 'committed' }]
    });
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const archiveId = snap0.leaders[0].archiveId;

      const qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId,
        title: '并发转正调研',
        text: '调研并发转正'
      });
      assert(qa.ok === true && qa.sessionId, `Scenario 7b: start_quick_qa failed: ${fmt(qa)}`);
      const sid = qa.sessionId;
      h.appendAssistantMessage(sid, '调研结论：并发转正只能成功一次。');

      const results = await Promise.all([
        h.tool.execute({ action: 'promote_quick_qa', pmId, sessionId: sid, text: '并发转正一' }),
        h.tool.execute({ action: 'promote_quick_qa', pmId, sessionId: sid, text: '并发转正二' })
      ]);
      const winners = results.filter((r) => r.ok === true);
      const losers = results.filter((r) => r.ok === false);
      assert(
        winners.length === 1 && losers.length === 1,
        `Scenario 7b: exactly one of two concurrent promotions must succeed, got ${fmt(results.map((r) => ({ ok: r.ok, code: r.code, sessionId: r.sessionId })))}`
      );
      assert(winners[0].sessionId === sid && winners[0].promotedFromQa === true, `Scenario 7b: winner must promote session ${sid}, got ${fmt(winners[0])}`);
      assert(losers[0].code === 'TARGET_ALREADY_DESK', `Scenario 7b: loser must see TARGET_ALREADY_DESK, got ${fmt(losers[0])}`);
      assert(
        typeof losers[0].error === 'string' && losers[0].error.includes('已经是正式工位'),
        `Scenario 7b: loser error must explain the session is already a desk, got ${fmt(losers[0].error)}`
      );
      assert(h.promptCalls.length === 2, `Scenario 7b: only one coding prompt may be sent, got ${fmt(h.promptCalls.map((c) => c.text.slice(0, 50)))}`);
      assert(h.promptCalls[1].guard.qaGuardActive === false, `Scenario 7b: winning prompt must run after guard lift, got ${fmt(h.promptCalls[1].guard)}`);
      assert(h.createSessionCalls.length === 1 && h.createSessionCalls[0].sessionId === sid, `Scenario 7b: concurrent promotion must not create sessions, got ${fmt(h.createSessionCalls)}`);
      assert(h.agentCreateCalls.length === 0, `Scenario 7b: concurrent promotion must not create agents, got ${fmt(h.agentCreateCalls)}`);

      const meta = h.readMeta(archiveId);
      assertDeskRole(meta, sid, 'Scenario 7b after concurrent promote', '并发转正调研');
      assert(Object.keys(meta.dispatchedSessions ?? {}).length === 1, `Scenario 7b: expected one dispatched record, got ${fmt(meta.dispatchedSessions)}`);
      assertQaGuardLifted(h, sid, 'Scenario 7b after concurrent promote');

      const snap = (await h.callApi('GET', '/snapshot')).json;
      const leader = leaderOf(snap, pmId);
      assert(leader.quickQa === null && leader.quickQaSessionId === null, `Scenario 7b: QA pointers must be cleared after concurrent promote, got ${fmt({ quickQa: leader.quickQa, quickQaSessionId: leader.quickQaSessionId })}`);
      const tasks = tasksOf(snap, pmId);
      assert(tasks.length === 1 && tasks[0].sessionId === sid, `Scenario 7b: expected exactly one desk for ${sid}, got ${fmt(tasks)}`);

      console.log('[PASS] Scenario 7b: concurrent double promote succeeds exactly once (one prompt, one desk, no duplicates)');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 8. Stale QA turn idle must not report; the new coding turn reports as desk
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [{ id: 'ws-stale', title: 'StaleTurnRepo', git: 'committed' }]
    });
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const archiveId = snap0.leaders[0].archiveId;

      const qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId,
        title: '旧轮次调研',
        text: '调研旧轮次收尾'
      });
      assert(qa.ok === true && qa.sessionId, `Scenario 8: start_quick_qa failed: ${fmt(qa)}`);
      const sid = qa.sessionId;
      h.emitEvent('api-session/status', sid, true);
      await sleep(80);

      const runningSnap = (await h.callApi('GET', '/snapshot')).json;
      const runningLeader = leaderOf(runningSnap, pmId);
      assert(runningLeader.quickQa?.status === 'running', `Scenario 8: QA should be running before promotion, got ${fmt(runningLeader.quickQa)}`);

      // Queue the coding prompt while the QA research turn is still running, but do not record its
      // user/message event yet (mirrors a queued prompt whose old turn finishes first).
      h.deferNextPromptUserEvent(sid);
      const promoted = await h.tool.execute({
        action: 'promote_quick_qa',
        pmId,
        text: '新指令：完成旧轮次调研所在的工位改造'
      });
      assert(promoted.ok === true && promoted.promotedFromQa === true && promoted.sessionId === sid, `Scenario 8: promotion while QA running failed: ${fmt(promoted)}`);
      assert(h.promptCalls.length === 2 && h.promptCalls[1].guard.qaGuardActive === false, `Scenario 8: coding prompt must be queued after guard lift, got ${fmt(h.promptCalls.map((c) => ({ guard: c.guard.qaGuardActive, deferred: c.userEventDeferred })))}`);
      assert(h.promptCalls[1].userEventDeferred === true, 'Scenario 8: harness should have deferred the coding prompt user event');
      assert(h.getSession(sid).events.length === 1, `Scenario 8: only the original research event should exist before the old turn completes, got ${fmt(h.getSession(sid).events)}`);

      const metaAfterPromote = h.readMeta(archiveId);
      assertDeskRole(metaAfterPromote, sid, 'Scenario 8 after promotion', '旧轮次调研');
      assert(
        metaAfterPromote.dispatchedSessions[sid].reportAfterUserSeq === 1,
        `Scenario 8: promotion must persist the QA baseline seq 1, got ${fmt(metaAfterPromote.dispatchedSessions[sid].reportAfterUserSeq)}`
      );

      // Old research turn finishes after promotion: its output must NOT be reported as desk completion.
      h.appendAssistantMessage(sid, '旧只读调研轮次的结论输出');
      h.emitEvent('api-session/status', sid, false);
      await sleep(320);

      assert(h.pmFollowups.length === 0, `Scenario 8: stale QA turn idle must not trigger any PM followup, got ${fmt(h.pmFollowups)}`);
      const metaAfterStaleIdle = h.readMeta(archiveId);
      assert(metaAfterStaleIdle.quickQa === null && metaAfterStaleIdle.quickQaSessionId === null, `Scenario 8: QA pointers must stay cleared, got ${fmt({ quickQa: metaAfterStaleIdle.quickQa, quickQaSessionId: metaAfterStaleIdle.quickQaSessionId })}`);
      assert(metaAfterStaleIdle.dispatchedSessions[sid].kind === 'desk', `Scenario 8: record must remain kind=desk after stale idle, got ${fmt(metaAfterStaleIdle.dispatchedSessions[sid])}`);
      assert(metaAfterStaleIdle.dispatchedSessions[sid].awaitingReport === true, `Scenario 8: stale idle must leave awaitingReport true, got ${fmt(metaAfterStaleIdle.dispatchedSessions[sid])}`);
      assert(metaAfterStaleIdle.dispatchedSessions[sid].lastReportedSeq === undefined, `Scenario 8: stale idle must not advance lastReportedSeq, got ${fmt(metaAfterStaleIdle.dispatchedSessions[sid])}`);

      // Now deliver the coding prompt and finish the new desk turn.
      h.appendUserMessage(sid, h.promptCalls[1].text);
      h.appendAssistantMessage(sid, '已按新指令完成工位改造并验证。');
      h.emitEvent('api-session/status', sid, true);
      await sleep(80);
      h.emitEvent('api-session/status', sid, false);

      const followup = await waitFor(
        () => h.pmFollowups.find((f) => f.text.includes('工位任务已完成')),
        { label: 'new desk turn completion followup', timeout: 5000 }
      );
      const metaAfterReport = await waitFor(
        () => {
          const m = h.readMeta(archiveId);
          return m.dispatchedSessions[sid]?.awaitingReport === false ? m : null;
        },
        { label: 'awaitingReport=false after new desk turn', timeout: 5000 }
      );

      assert(followup.sourceKind === 'pixel-pm-worker-settled', `Scenario 8: new turn must produce worker-settled notice, got ${fmt(followup)}`);
      assert(followup.text.includes('[系统自动回传·工位任务已完成]'), `Scenario 8: new turn must be reported as desk completion, got: ${JSON.stringify(followup.text)}`);
      assert(!followup.text.includes('[系统自动回传·只读调研已完成]'), `Scenario 8: new turn must not be reported as read-only research, got: ${JSON.stringify(followup.text)}`);
      assert(!followup.text.includes('旧只读调研轮次的结论输出'), `Scenario 8: followup must not leak the stale QA output, got: ${JSON.stringify(followup.text)}`);
      assert(followup.text.includes('已按新指令完成工位改造并验证。'), `Scenario 8: followup must include the new desk turn output, got: ${JSON.stringify(followup.text)}`);
      assert(
        typeof followup.summary === 'string' && followup.summary.includes('工位') && !followup.summary.includes('只读调研'),
        `Scenario 8: followup summary must describe a desk, got ${fmt(followup.summary)}`
      );
      assert(followup.sessionId !== sid, `Scenario 8: followup must go to the PM session, not ${sid}`);
      assert(metaAfterReport.dispatchedSessions[sid].kind === 'desk', `Scenario 8: record must stay desk after new turn, got ${fmt(metaAfterReport.dispatchedSessions[sid])}`);
      assert(metaAfterReport.dispatchedSessions[sid].awaitingReport === false, `Scenario 8: awaitingReport must be consumed after the new desk turn, got ${fmt(metaAfterReport.dispatchedSessions[sid])}`);
      assert(metaAfterReport.dispatchedSessions[sid].lastReportedSeq === 4, `Scenario 8: lastReportedSeq should point at the new assistant event seq 4, got ${fmt(metaAfterReport.dispatchedSessions[sid].lastReportedSeq)}`);

      const finalSnap = (await h.callApi('GET', '/snapshot')).json;
      const finalTask = taskFor(finalSnap, sid);
      assert(finalTask && finalTask.status === 'done', `Scenario 8: new desk turn should leave a done-unread task, got ${fmt(finalTask)}`);

      console.log('[PASS] Scenario 8: stale QA idle is ignored via baseline; new desk turn reports as 工位任务已完成');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 9a. Non-live QA promotion resumes same session, then plugin restart restores
  //      the promoted desk as the single unread done task.
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [{ id: 'ws-reload', title: 'ReloadPromoteRepo', git: 'committed' }]
    });
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const archiveId = snap0.leaders[0].archiveId;

      const qa = await h.tool.execute({
        action: 'start_quick_qa',
        pmId,
        title: '重启恢复调研',
        text: '调研重启恢复链路'
      });
      assert(qa.ok === true && qa.sessionId, `Scenario 9a: start_quick_qa failed: ${fmt(qa)}`);
      const sid = qa.sessionId;
      h.appendAssistantMessage(sid, '调研结论：重启后应按 desk 恢复未读工位。');
      assertPromptCall(
        h,
        0,
        { sessionId: sid, qaGuardActive: true, includes: ['【只读调研任务】', '调研重启恢复链路'] },
        'Scenario 9a QA start'
      );

      // Remove the live agent but keep the persisted session + history, like a DSH reload before promotion.
      assert(h.detachLiveAgent(sid) === true, `Scenario 9a: failed to detach live agent ${sid}`);
      assert(h.isAgentLive(sid) === false, `Scenario 9a: agent ${sid} should be non-live after detach`);
      assert(h.getSessionIds().includes(sid), `Scenario 9a: session ${sid} must remain persisted after agent detach, got ${fmt(h.getSessionIds())}`);
      assert(h.getWorkspaceSessionIds('ws-reload').includes(sid), `Scenario 9a: workspace session list must keep ${sid}, got ${fmt(h.getWorkspaceSessionIds('ws-reload'))}`);

      const promoted = await h.tool.execute({
        action: 'promote_quick_qa',
        pmId,
        text: '请在原会话实现重启恢复'
      });
      assert(promoted.ok === true && promoted.promotedFromQa === true && promoted.sessionId === sid, `Scenario 9a: non-live promotion failed: ${fmt(promoted)}`);
      assert(promoted.usedWorktree === true, `Scenario 9a: Clean Main isolates repo_mutation promotion in git repo, got ${fmt(promoted.usedWorktree)}`);

      assert(h.resumeCalls.length === 1 && h.resumeCalls[0].resumeSessionId === sid, `Scenario 9a: promotion must agents.resume the same session once, got ${fmt(h.resumeCalls)}`);
      assert(h.agentCreateCalls.length === 0, `Scenario 9a: promotion must not agents.create a replacement, got ${fmt(h.agentCreateCalls)}`);
      assert(h.createSessionCalls.length === 1 && h.createSessionCalls[0].sessionId === sid, `Scenario 9a: promotion must not sessionController.create a replacement, got ${fmt(h.createSessionCalls)}`);
      assert(h.isAgentLive(sid) === true, `Scenario 9a: resumed agent must be live after promotion`);
      assert(h.promptCalls.length === 2, `Scenario 9a: expected QA prompt + resumed-session promotion prompt, got ${h.promptCalls.length}`);
      assertPromptCall(
        h,
        1,
        {
          sessionId: sid,
          qaGuardActive: false,
          includes: ['【转入正式工位】', '请在原会话实现重启恢复']
        },
        'Scenario 9a resumed promotion'
      );
      assertQaGuardLifted(h, sid, 'Scenario 9a after resumed promotion');

      const eventsAfterResume = h.getSession(sid).events;
      assert(
        eventsAfterResume.some((e) => e.type === 'user/message' && textOfEvent(e).includes('调研重启恢复链路')) &&
          eventsAfterResume.some((e) => e.type === 'assistant/message' && textOfEvent(e).includes('调研结论：重启后应按 desk 恢复未读工位。')) &&
          eventsAfterResume.some((e) => e.type === 'user/message' && textOfEvent(e).includes('请在原会话实现重启恢复')),
        `Scenario 9a: resumed session must preserve the research history and append the promotion prompt, got ${fmt(eventsAfterResume)}`
      );
      assert(eventsAfterResume.length === 3, `Scenario 9a: expected 3 events (QA prompt/answer + promotion prompt), got ${eventsAfterResume.length}`);

      let meta = h.readMeta(archiveId);
      assertDeskRole(meta, sid, 'Scenario 9a after resumed promotion', '重启恢复调研');
      assert(h.getSession(sid).running === true, `Scenario 9a: promoted desk should be running before restart`);

      // Simulate a full plugin reload / DSH restart while the promoted desk turn is still running:
      // dispose old host effects, drop all live agents, force session list running=false, re-apply.
      await h.reloadHost({ clearAgents: true, idleAllSessions: true });
      assert(h.isAgentLive(sid) === false, `Scenario 9a: live agents must be cleared on reload`);
      assert(h.getSession(sid).running === false, `Scenario 9a: session list should be running=false after reload, got ${fmt(h.getSession(sid))}`);
      assert(h.tool && h.tool.name === 'pixel_pm_studio', `Scenario 9a: fresh host must re-register pixel_pm_studio tool`);

      const snapReloaded = (await h.callApi('GET', '/snapshot')).json;
      const reloadedLeader = leaderOf(snapReloaded, pmId);
      assert(reloadedLeader.quickQa === null, `Scenario 9a: reloaded leader.quickQa must be null, got ${fmt(reloadedLeader.quickQa)}`);
      assert(reloadedLeader.quickQaSessionId === null, `Scenario 9a: reloaded leader.quickQaSessionId must be null, got ${fmt(reloadedLeader.quickQaSessionId)}`);
      assert(
        (reloadedLeader.quickQaSessionIds ?? []).length === 0,
        `Scenario 9a: reloaded quickQaSessionIds must be empty, got ${fmt(reloadedLeader.quickQaSessionIds)}`
      );
      const reloadedTasks = tasksOf(snapReloaded, pmId);
      assert(
        reloadedTasks.length === 1,
        `Scenario 9a: reload must restore exactly one unread desk task, got ${fmt(reloadedTasks.map((t) => ({ id: t.id, status: t.status, progress: t.progress })))}`
      );
      assert(
        reloadedTasks[0].sessionId === sid && reloadedTasks[0].id === sid,
        `Scenario 9a: restored task must be the same promoted session ${sid}, got ${fmt(reloadedTasks[0])}`
      );
      assert(reloadedTasks[0].status === 'done', `Scenario 9a: restored promoted desk expected status done, got ${fmt({ status: reloadedTasks[0].status, progress: reloadedTasks[0].progress })}`);
      assert(
        reloadedTasks[0].progress.includes('待你查阅'),
        `Scenario 9a: restored task should be unread (待你查阅), got ${fmt(reloadedTasks[0].progress)}`
      );
      assert(
        reloadedTasks.filter((t) => (t.sessionId ?? t.id) === sid).length === 1,
        `Scenario 9a: restored session must not be duplicated, got ${fmt(reloadedTasks)}`
      );

      meta = h.readMeta(archiveId);
      // PmDispatchWaitGuard.reconcileFromStore unlocks non-running awaiting dispatches on restart
      // to prevent permanent wait-locks while preserving desk role and unread status.
      assertDeskRole(meta, sid, 'Scenario 9a after reload', '重启恢复调研', false);
      assert(h.resumeCalls.length === 1 && h.createSessionCalls.length === 1, `Scenario 9a: reload must not create/resume extra sessions; resumeCalls=${fmt(h.resumeCalls)} createSessionCalls=${fmt(h.createSessionCalls)}`);

      console.log('[PASS] Scenario 9a: non-live promotion agents.resume same session; reload restores it as sole unread done desk');
    } finally {
      h.cleanup();
    }
  }

  // =========================================================================
  // 9b. Historical multi-QA: old QA hidden before promotion, only old QA becomes a desk,
  //      current active QA remains and no duplicate counts.
  // =========================================================================
  {
    const h = await createHarness({
      workspacesSpec: [{ id: 'ws-history', title: 'HistoryQaRepo', git: 'committed' }]
    });
    try {
      const snap0 = (await h.callApi('GET', '/snapshot')).json;
      const pmId = snap0.leaders[0].id;
      const archiveId = snap0.leaders[0].archiveId;

      const qa1 = await h.tool.execute({
        action: 'start_quick_qa',
        pmId,
        title: '历史调研一',
        text: '查历史模块 A'
      });
      assert(qa1.ok === true && qa1.sessionId, `Scenario 9b: start_quick_qa #1 failed: ${fmt(qa1)}`);
      const oldSid = qa1.sessionId;

      const qa2 = await h.tool.execute({
        action: 'start_quick_qa',
        pmId,
        title: '当前调研二',
        text: '查当前模块 B'
      });
      assert(qa2.ok === true && qa2.sessionId, `Scenario 9b: start_quick_qa #2 failed: ${fmt(qa2)}`);
      const activeSid = qa2.sessionId;
      assert(oldSid !== activeSid, `Scenario 9b: each start_quick_qa must create a distinct session, got ${fmt({ oldSid, activeSid })}`);
      assert(h.createSessionCalls.length === 2, `Scenario 9b: expected 2 created sessions, got ${fmt(h.createSessionCalls)}`);
      assert(
        sortedCopy(h.getWorkspaceSessionIds('ws-history')).join(',') === sortedCopy([oldSid, activeSid]).join(','),
        `Scenario 9b: workspace sessions must contain both QA sessions, got ${fmt(h.getWorkspaceSessionIds('ws-history'))}`
      );
      assertPromptCall(
        h,
        0,
        { sessionId: oldSid, qaGuardActive: true, includes: ['【只读调研任务】', '查历史模块 A'] },
        'Scenario 9b old QA start'
      );
      assertPromptCall(
        h,
        1,
        { sessionId: activeSid, qaGuardActive: true, includes: ['【只读调研任务】', '查当前模块 B'] },
        'Scenario 9b active QA start'
      );

      // Both QAs are running; neither may leak into tasks before promotion (old QA must be hidden too).
      h.emitEvent('api-session/status', oldSid, true);
      h.emitEvent('api-session/status', activeSid, true);
      await sleep(120);

      const snapBefore = (await h.callApi('GET', '/snapshot')).json;
      const leaderBefore = leaderOf(snapBefore, pmId);
      assert(
        leaderBefore.quickQa && leaderBefore.quickQa.title === '当前调研二',
        `Scenario 9b: active QA must be the latest research, got ${fmt(leaderBefore.quickQa)}`
      );
      assert(leaderBefore.quickQaSessionId === activeSid, `Scenario 9b: quickQaSessionId expected ${activeSid}, got ${fmt(leaderBefore.quickQaSessionId)}`);
      assert(
        sortedCopy(leaderBefore.quickQaSessionIds).join(',') === sortedCopy([oldSid, activeSid]).join(','),
        `Scenario 9b: quickQaSessionIds must hide both current and historical QA sessions, got ${fmt(leaderBefore.quickQaSessionIds)}`
      );
      const tasksBefore = tasksOf(snapBefore, pmId);
      assert(
        tasksBefore.length === 0,
        `Scenario 9b: neither old nor active QA may appear in tasks before promotion, got ${fmt(tasksBefore.map((t) => ({ id: t.id, status: t.status })))}`
      );
      assert(!taskFor(snapBefore, oldSid) && !taskFor(snapBefore, activeSid), `Scenario 9b: old QA ${oldSid} and active QA ${activeSid} must stay hidden before promotion`);

      const metaBefore = h.readMeta(archiveId);
      assertQaRole(metaBefore, activeSid, 'Scenario 9b before promotion', '当前调研二');
      const oldRecordBefore = metaBefore.dispatchedSessions[oldSid];
      assert(
        oldRecordBefore?.kind === 'qa' && oldRecordBefore.awaitingReport === true,
        `Scenario 9b: historical QA must be tracked as kind=qa awaitingReport=true, got ${fmt(oldRecordBefore)}`
      );
      assert(
        Object.keys(metaBefore.dispatchedSessions ?? {}).length === 2,
        `Scenario 9b: expected 2 dispatched QA records before promotion, got ${fmt(metaBefore.dispatchedSessions)}`
      );

      // Promote the OLD QA by explicit sessionId while the newer QA stays active.
      const promoted = await h.tool.execute({
        action: 'promote_quick_qa',
        pmId,
        sessionId: oldSid,
        text: '把历史调研一转为工位继续实现'
      });
      assert(
        promoted.ok === true && promoted.promotedFromQa === true && promoted.sessionId === oldSid,
        `Scenario 9b: promoting historical QA failed: ${fmt(promoted)}`
      );
      assert(promoted.title === '历史调研一', `Scenario 9b: historical QA should keep its own title, got ${fmt(promoted.title)}`);
      assert(promoted.usedWorktree === true, `Scenario 9b: Clean Main isolates historical QA promotion in git repo, got ${fmt(promoted.usedWorktree)}`);

      assert(h.promptCalls.length === 3, `Scenario 9b: expected 3 prompts (two QA + one coding), got ${h.promptCalls.length}`);
      assertPromptCall(
        h,
        2,
        {
          sessionId: oldSid,
          qaGuardActive: false,
          includes: ['【转入正式工位】', '把历史调研一转为工位继续实现']
        },
        'Scenario 9b historical QA promote'
      );

      assert(
        h.createSessionCalls.length === 2,
        `Scenario 9b: promoting historical QA must not create a new session, got ${fmt(h.createSessionCalls)}`
      );
      assert(h.agentCreateCalls.length === 0, `Scenario 9b: promoting historical QA must not create a new agent, got ${fmt(h.agentCreateCalls)}`);
      assertQaGuardLifted(h, oldSid, 'Scenario 9b after historical promotion');
      assertQaGuardAttached(h, activeSid, 'Scenario 9b active QA after historical promotion');

      const metaAfter = h.readMeta(archiveId);
      assertQaRole(metaAfter, activeSid, 'Scenario 9b after historical promotion', '当前调研二');
      assert(
        metaAfter.quickQa.logs.some((log) => log.role === 'user' && log.text.includes('查当前模块 B')),
        `Scenario 9b: active QA logs must remain intact, got ${fmt(metaAfter.quickQa.logs)}`
      );
      assert(
        !metaAfter.quickQa.logs.some((log) => log.role === 'user' && log.text.includes('查历史模块 A')),
        `Scenario 9b: historical QA must not be mixed into the active QA card, got ${fmt(metaAfter.quickQa.logs)}`
      );
      assert(
        metaAfter.dispatchedSessions[oldSid]?.kind === 'desk' && metaAfter.dispatchedSessions[oldSid].awaitingReport === true,
        `Scenario 9b: old QA must now be a desk awaiting report, got ${fmt(metaAfter.dispatchedSessions[oldSid])}`
      );
      assert(
        metaAfter.dispatchedSessions[activeSid]?.kind === 'qa' && metaAfter.dispatchedSessions[activeSid].awaitingReport === true,
        `Scenario 9b: active QA must stay kind=qa awaitingReport=true, got ${fmt(metaAfter.dispatchedSessions[activeSid])}`
      );
      assert(
        Object.keys(metaAfter.dispatchedSessions ?? {}).length === 2,
        `Scenario 9b: dispatched record count must stay 2 (no duplicated/extra desk), got ${fmt(metaAfter.dispatchedSessions)}`
      );
      assert(
        !metaAfter.readCompletedSessionIds.includes(oldSid) && !metaAfter.readCompletedSessionIds.includes(activeSid),
        `Scenario 9b: promotion must not mark either QA as read, got ${fmt(metaAfter.readCompletedSessionIds)}`
      );

      const snapAfter = (await h.callApi('GET', '/snapshot')).json;
      const leaderAfter = leaderOf(snapAfter, pmId);
      assert(
        leaderAfter.quickQa && leaderAfter.quickQa.title === '当前调研二',
        `Scenario 9b: current QA must remain active after promoting the old one, got ${fmt(leaderAfter.quickQa)}`
      );
      assert(leaderAfter.quickQaSessionId === activeSid, `Scenario 9b: quickQaSessionId must stay ${activeSid}, got ${fmt(leaderAfter.quickQaSessionId)}`);
      assert(
        sortedCopy(leaderAfter.quickQaSessionIds).join(',') === activeSid,
        `Scenario 9b: only the active QA may remain in quickQaSessionIds after promoting the old QA, got ${fmt(leaderAfter.quickQaSessionIds)}`
      );
      const tasksAfter = tasksOf(snapAfter, pmId);
      assert(
        tasksAfter.length === 1 && tasksAfter[0].sessionId === oldSid && tasksAfter[0].id === oldSid,
        `Scenario 9b: only the promoted old QA may become a desk, got ${fmt(tasksAfter.map((t) => ({ id: t.id, sessionId: t.sessionId, status: t.status })))}`
      );
      assert(tasksAfter[0].status === 'running', `Scenario 9b: promoted old QA desk should be running, got ${tasksAfter[0].status}`);
      assert(!taskFor(snapAfter, activeSid), `Scenario 9b: active QA ${activeSid} must not appear as a desk`);
      assert(
        tasksAfter.filter((t) => (t.sessionId ?? t.id) === oldSid).length === 1,
        `Scenario 9b: promoted old QA must not be duplicated in tasks, got ${fmt(tasksAfter)}`
      );
      const wsIds = h.getWorkspaceSessionIds('ws-history');
      assert(wsIds.length === 2 && new Set(wsIds).size === 2, `Scenario 9b: workspace session list must stay unique with 2 sessions, got ${fmt(wsIds)}`);
      assert(h.getSessionIds().filter((id) => id === oldSid || id === activeSid).length === 2, `Scenario 9b: no duplicate session should be created; sessions=${fmt(h.getSessionIds())}`);

      console.log('[PASS] Scenario 9b: historical multi-QA hidden pre-promotion; old QA becomes the only desk while active QA stays');
    } finally {
      h.cleanup();
    }
  }

  console.log('[OK] All quick-QA in-place promotion test suites passed!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
