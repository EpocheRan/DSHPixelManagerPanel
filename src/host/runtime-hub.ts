import { randomUUID } from 'node:crypto';
import {
  StudioSnapshotSchema,
  type AvailableModelOption,
  type OfficeTask,
  type PmLeader,
  type PmMeta,
  type PmSessionHistoryOption,
  type StudioSnapshot,
  type TaskStatus
} from '../contracts/office-panel.schema.js';
import { assertValidContract } from '../contracts/validator.js';
import { loadManagedPrompt } from '../prompts/loader.js';
import type { PmStore, WorkspaceDescriptor } from '../storage/pm-store.js';
import type { ContextGovernor } from './context-governor.js';
import { listAvailableModels, readLivePmModelSelection } from './model-catalog.js';
import type {
  HostAgentDefaultModelService,
  HostAgentsService,
  HostAuxiliaryModelService,
  HostAuxiliaryRoute,
  HostAuxiliarySlot,
  HostContext,
  HostLlmService,
  HostProfileContextService,
  HostSession,
  HostSessionControllerService,
  HostSessionEvent,
  HostSessionQueryService,
  HostSessionSummary,
  HostSessionsService,
  HostWorktreesService,
  WorkspaceRegistryService
} from './dsh-types.js';
import type { WorktreeOrchestrator } from './worktree-orchestrator.js';

export interface WorkerSettledPayload {
  readonly archiveId: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly sessionId: string;
  readonly kind: 'qa' | 'desk';
  readonly title: string;
  readonly outputText: string;
  readonly errorMsg?: string;
  readonly worktreeBranch?: string;
  readonly worktreeChangedFiles?: number;
}

function extractTextFromAssistantEvent(ev: HostSessionEvent): string {
  const data = ev.data;
  if (!data || typeof data !== 'object') return '';
  const msg = data['message'] as { readonly content?: unknown } | undefined;
  const content = msg?.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as { readonly type?: unknown; readonly text?: unknown };
    if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
      parts.push(rec.text.trim());
    }
  }
  return parts.join('\n').trim();
}

function extractTextFromUserEvent(ev: HostSessionEvent): string {
  const data = ev.data;
  if (!data || typeof data !== 'object') return '';
  const source = data['source'] as { readonly kind?: unknown } | undefined;
  if (source?.kind !== undefined && source.kind !== 'user') return '';
  const msg = data['message'] as { readonly content?: unknown } | undefined;
  const content = msg?.content ?? data['content'];
  let raw = '';
  if (typeof content === 'string') {
    raw = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const rec = part as { readonly type?: unknown; readonly text?: unknown };
      if (rec.type === 'text' && typeof rec.text === 'string') {
        parts.push(rec.text);
      }
    }
    raw = parts.join('\n');
  }
  const stripped = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/\[image attached:[\s\S]*?\]/gi, '')
    .trim();
  if (!stripped || stripped.startsWith('[系统自动回传')) return '';
  return stripped;
}

function extractRecentHumanPrompts(events: readonly HostSessionEvent[]): {
  readonly latestText: string;
  readonly previousText?: string;
  readonly userSeq: number;
} | null {
  const found: { text: string; seq: number }[] = [];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || ev.type !== 'user/message') continue;
    const text = extractTextFromUserEvent(ev);
    if (!text) continue;
    found.push({ text, seq: typeof ev.seq === 'number' ? ev.seq : i });
    if (found.length >= 2) break;
  }
  const latest = found[0];
  if (!latest) return null;
  return {
    latestText: latest.text,
    previousText: found[1]?.text,
    userSeq: latest.seq
  };
}

function sanitizeTaskTitle(raw: string): string {
  const firstLine = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? '';
  const cleaned = firstLine
    .replace(/^[-*•\d.)、\s]+/u, '')
    .replace(/^(?:当前任务名称|任务名称|标题|Task Title|Title)\s*[:：]\s*/iu, '')
    .replace(/^[*_`"“”'‘’《》【】\[\]]+|[*_`"“”'‘’《》【】\[\]]+$/gu, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .trim();
  if (!cleaned) return '';
  return cleaned.length <= 24 ? cleaned : `${cleaned.slice(0, 23)}…`;
}

function extractLatestAssistantTurnOutput(events: readonly HostSessionEvent[]): {
  readonly text: string;
  readonly seq?: number;
} {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev) continue;
    if (ev.type === 'user/message') {
      break;
    }
    if (ev.type === 'assistant/message') {
      const text = extractTextFromAssistantEvent(ev);
      if (text) {
        return { text, seq: typeof ev.seq === 'number' ? ev.seq : undefined };
      }
    }
  }
  return { text: '' };
}

const LEADER_PALETTES: readonly { accent: string; shirt: string; hair: string; skin: string }[] = [
  { accent: '#5b8def', shirt: '#3a66c4', hair: '#2a2232', skin: '#f3c6a5' },
  { accent: '#a78bfa', shirt: '#7c5ce6', hair: '#1f2335', skin: '#f0bfa0' },
  { accent: '#34d399', shirt: '#218c66', hair: '#3b271c', skin: '#e6b18a' },
  { accent: '#f59e0b', shirt: '#b87014', hair: '#241c1a', skin: '#f4caa8' },
  { accent: '#f472b6', shirt: '#b5437c', hair: '#2b1e2e', skin: '#f2c4a6' },
  { accent: '#38bdf8', shirt: '#2178a8', hair: '#1d2636', skin: '#ecc09f' }
];

const DEFAULT_QUICK_QA_IDLE_DISMISS_MS = 10 * 60 * 1000;

function resolveQuickQaIdleDismissMs(): number {
  const raw = process.env['PIXEL_PM_QA_IDLE_MS'];
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_QUICK_QA_IDLE_DISMISS_MS;
}

function shortenName(name: string): string {
  const clean = name.trim();
  return clean.length <= 14 ? clean : `${clean.slice(0, 13)}~`;
}

function hashIndex(seed: string, mod: number): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return h % mod;
}

export type SnapshotListener = (snapshot: StudioSnapshot) => void;

interface WorkspaceProjection {
  readonly available: boolean;
  readonly complete: boolean;
  readonly registry: WorkspaceRegistryService | null;
  readonly workspaces: WorkspaceDescriptor[];
}

export class RuntimeHub {
  private readonly hostInstanceId = randomUUID();
  private revision = 0;
  private readonly listeners = new Set<SnapshotListener>();
  private readonly runningSessions = new Set<string>();
  private readonly pausedSessions = new Set<string>();
  private readonly errorSessions = new Map<string, string>();
  private readonly completedSessions = new Set<string>();
  private readonly subagentCounts = new Map<string, number>();
  private readonly sessionTitles = new Map<string, string>();
  private readonly currentTaskTitles = new Map<string, { readonly title: string; readonly userSeq: number }>();
  private readonly taskTitleAttemptedSeq = new Map<string, number>();
  private readonly taskTitleInflight = new Map<string, number>();
  private readonly sessionUpdatedAt = new Map<string, number>();
  private readonly sessionCreatedAt = new Map<string, number>();
  private readonly reportingSessions = new Set<string>();
  private auxTaskTitleSlot: HostAuxiliarySlot | null = null;
  private availableModels: AvailableModelOption[] = [];
  private refreshModelsInflight: Promise<AvailableModelOption[]> | null = null;
  private workerSettledHandler: ((payload: WorkerSettledPayload) => Promise<void> | void) | null = null;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private activityEmitTimer: ReturnType<typeof setTimeout> | null = null;
  private lastBroadcastAt = 0;
  private lastSnapshot: StudioSnapshot | null = null;
  private disposed = false;

  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore,
    private readonly worktreeOrchestrator: WorktreeOrchestrator,
    private readonly contextGovernor: ContextGovernor
  ) {}

  public setWorkerSettledHandler(handler: (payload: WorkerSettledPayload) => Promise<void> | void): void {
    this.workerSettledHandler = handler;
  }

  public attachHostEvents(): () => void {
    this.disposed = false;
    const disposers: (() => void)[] = [];

    try {
      const auxSvc = this.ctx.get<HostAuxiliaryModelService>('auxiliaryModel');
      const bindSlot = auxSvc?.constructor?.bindSlot;
      if (typeof bindSlot === 'function') {
        this.auxTaskTitleSlot = bindSlot(
          this.ctx,
          {
            id: 'pixel-pm-task-title',
            defaultModel: 'auxiliary',
            defaultEffort: 'lowest',
            label: { en: 'Studio current task title', zh: '工作室当前任务名' }
          },
          'builtin'
        );
      }
    } catch {
      this.auxTaskTitleSlot = null;
    }

    const on = (event: string, fn: (...args: unknown[]) => void): void => {
      try {
        disposers.push(this.ctx.on(event, fn));
      } catch {
        // Optional event not registered in this profile
      }
    };

    on('session/event', (rawSession, rawEvent) => {
      const sess = rawSession as HostSession | undefined;
      const ev = rawEvent as HostSessionEvent | undefined;
      if (!sess?.id || !ev) return;
      if (sess.header?.origin === 'side' || sess.header?.origin === 'subagent') return;
      if (ev.type === 'session/title') {
        const nextTitle = typeof ev.data?.['title'] === 'string' ? ev.data['title'].trim() : '';
        if (nextTitle) {
          this.sessionTitles.set(sess.id, nextTitle);
          this.scheduleBroadcast();
        }
        return;
      }
      if (ev.type !== 'user/message') return;
      if (extractTextFromUserEvent(ev)) {
        void this.refreshCurrentTaskTitle(sess.id);
      }
    });

    on('api-session/added', (raw) => {
      const summary = raw as HostSessionSummary | undefined;
      const sid = summary?.sessionId ?? summary?.id;
      if (!sid) return;
      if (summary?.title) this.sessionTitles.set(sid, summary.title);
      if (summary?.running) this.runningSessions.add(sid);
      if (summary?.updatedAt) this.sessionUpdatedAt.set(sid, summary.updatedAt);
      if (summary?.createdAt) this.sessionCreatedAt.set(sid, summary.createdAt);
      this.scheduleBroadcast();
    });

    on('api-session/removed', (sid) => {
      if (typeof sid !== 'string') return;
      this.runningSessions.delete(sid);
      this.pausedSessions.delete(sid);
      this.errorSessions.delete(sid);
      this.completedSessions.delete(sid);
      this.subagentCounts.delete(sid);
      this.currentTaskTitles.delete(sid);
      this.taskTitleAttemptedSeq.delete(sid);
      this.taskTitleInflight.delete(sid);
      this.sessionCreatedAt.delete(sid);
      this.worktreeOrchestrator.invalidateSessionWorktreeCache(sid);
      this.scheduleBroadcast();
    });

    on('api-session/status', (sid, running) => {
      if (typeof sid !== 'string') return;
      const wasRunning = this.runningSessions.has(sid);
      if (running) {
        this.runningSessions.add(sid);
        this.errorSessions.delete(sid);
        this.completedSessions.delete(sid);
        this.clearReadFlagForSession(sid);
        void this.refreshCurrentTaskTitle(sid);
      } else {
        this.runningSessions.delete(sid);
        if (wasRunning && !this.errorSessions.has(sid)) {
          this.completedSessions.add(sid);
          void this.onSessionTurnSettled(sid);
        }
        if (!this.errorSessions.has(sid)) {
          void this.notifyDispatchedWorkerSettled(sid);
        }
      }
      this.scheduleBroadcast();
    });

    on('api-session/activity', (sid, updatedAt) => {
      if (typeof sid !== 'string') return;
      if (typeof updatedAt === 'number') this.sessionUpdatedAt.set(sid, updatedAt);
      this.contextGovernor.recordUserTouch(sid);
      this.scheduleActivityBroadcast();
    });

    on('api-session/error', (sid, message) => {
      if (typeof sid !== 'string') return;
      this.runningSessions.delete(sid);
      const errText = typeof message === 'string' && message ? message : '执行出错';
      this.errorSessions.set(sid, errText);
      void this.notifyDispatchedWorkerSettled(sid, errText);
      this.scheduleBroadcast();
    });

    on('agent/paused', (payload) => {
      const p = payload as { agent?: { id?: string } } | undefined;
      const sid = p?.agent?.id;
      if (!sid) return;
      this.pausedSessions.add(sid);
      this.scheduleBroadcast();
    });

    on('agent/resumed', (payload) => {
      const p = payload as { agent?: { id?: string } } | undefined;
      const sid = p?.agent?.id;
      if (!sid) return;
      this.pausedSessions.delete(sid);
      this.scheduleBroadcast();
    });

    on('agent/status', (payload) => {
      const p = payload as { agent?: { id?: string }; status?: string } | undefined;
      const sid = p?.agent?.id;
      if (!sid) return;
      if (p?.status === 'running') {
        const wasRunning = this.runningSessions.has(sid);
        this.runningSessions.add(sid);
        this.errorSessions.delete(sid);
        this.completedSessions.delete(sid);
        this.clearReadFlagForSession(sid);
        if (!wasRunning) {
          void this.refreshCurrentTaskTitle(sid);
        }
        this.scheduleBroadcast();
      } else if (p?.status === 'idle') {
        const wasRunning = this.runningSessions.has(sid);
        this.runningSessions.delete(sid);
        if (wasRunning && !this.errorSessions.has(sid)) {
          this.completedSessions.add(sid);
          void this.onSessionTurnSettled(sid);
        }
        if (wasRunning && !this.errorSessions.has(sid)) {
          void this.notifyDispatchedWorkerSettled(sid);
        }
        if (wasRunning) {
          this.scheduleBroadcast();
        }
      }
    });

    on('agent/error', (payload) => {
      const p = payload as { agent?: { id?: string }; error?: unknown } | undefined;
      const sid = p?.agent?.id;
      if (!sid) return;
      this.runningSessions.delete(sid);
      const msg = p?.error instanceof Error ? p.error.message : String(p?.error ?? 'Agent 执行异常');
      this.errorSessions.set(sid, msg);
      void this.notifyDispatchedWorkerSettled(sid, msg);
      this.scheduleBroadcast();
    });

    on('subagent/start', (info) => {
      const p = info as { parentSessionId?: string; parentId?: string } | undefined;
      const parentId = p?.parentSessionId ?? p?.parentId;
      if (!parentId) return;
      this.subagentCounts.set(parentId, (this.subagentCounts.get(parentId) ?? 0) + 1);
      this.scheduleBroadcast();
    });

    on('subagent/end', (info) => {
      const p = info as { parentSessionId?: string; parentId?: string } | undefined;
      const parentId = p?.parentSessionId ?? p?.parentId;
      if (!parentId) return;
      const next = Math.max(0, (this.subagentCounts.get(parentId) ?? 1) - 1);
      if (next === 0) this.subagentCounts.delete(parentId);
      else this.subagentCounts.set(parentId, next);
      this.scheduleBroadcast();
    });

    on('worktree/session-changed', (payload) => {
      const p = payload as { sessionId?: string; session?: { id?: string } } | string | undefined;
      const sid = typeof p === 'string' ? p : p?.sessionId ?? p?.session?.id;
      this.worktreeOrchestrator.invalidateSessionWorktreeCache(sid);
      this.scheduleBroadcast();
    });
    on('worktree/cleanup', () => {
      this.worktreeOrchestrator.invalidateSessionWorktreeCache();
      this.scheduleBroadcast();
    });
    on('workspace/session-archived', () => this.scheduleBroadcast());
    on('workspace/session-deleted', () => this.scheduleBroadcast());
    on('domain/changed', (raw) => {
      const change = raw as
        | {
            readonly domain?: unknown;
            readonly table?: unknown;
            readonly operation?: unknown;
            readonly key?: unknown;
          }
        | undefined;
      if (
        change?.domain === 'workspace' &&
        change.table === 'workspaces' &&
        change.operation === 'deleted' &&
        typeof change.key === 'string'
      ) {
        try {
          this.store.softUnbindWorkspace(change.key);
        } catch {
          // A failed local archive update must never break host durability event delivery.
        }
      }
      this.scheduleBroadcast();
    });
    on('llm/adapters-updated', () => {
      void this.refreshAvailableModels();
    });
    on('llm/models-updated', () => {
      void this.refreshAvailableModels();
    });

    // Initial hydration from live sessions & live DSH model catalog
    void this.hydrateLiveSessions();
    void this.refreshAvailableModels();

    return () => {
      this.disposed = true;
      if (this.emitTimer) {
        clearTimeout(this.emitTimer);
        this.emitTimer = null;
      }
      if (this.activityEmitTimer) {
        clearTimeout(this.activityEmitTimer);
        this.activityEmitTimer = null;
      }
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // ignore
        }
      }
    };
  }

  public async refreshAvailableModels(): Promise<AvailableModelOption[]> {
    if (this.refreshModelsInflight) return this.refreshModelsInflight;
    const job = (async () => {
      try {
        const next = await listAvailableModels(this.ctx);
        const changed = JSON.stringify(next) !== JSON.stringify(this.availableModels);
        this.availableModels = next;
        if (changed) {
          this.scheduleBroadcast();
        }
        return next;
      } catch {
        return this.availableModels;
      } finally {
        this.refreshModelsInflight = null;
      }
    })();
    this.refreshModelsInflight = job;
    return job;
  }

  private async hydrateLiveSessions(): Promise<void> {
    const controller = this.ctx.get<HostSessionControllerService>('sessionController');
    const sessionQuery = this.ctx.get<HostSessionQueryService>('sessionQuery');
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');

    if (controller) {
      try {
        const ac = new AbortController();
        const raw = await controller.list({}, ac.signal);
        const list: readonly HostSessionSummary[] = Array.isArray(raw)
          ? raw
          : (
              raw as
                | {
                    readonly items?: readonly HostSessionSummary[];
                    readonly sessions?: readonly HostSessionSummary[];
                  }
                | undefined
            )?.items ??
            (raw as { readonly sessions?: readonly HostSessionSummary[] } | undefined)?.sessions ??
            [];
        for (const item of list) {
          const sid = item.sessionId ?? item.id;
          if (!sid) continue;
          if (item.title) this.sessionTitles.set(sid, item.title);
          if (item.running) this.runningSessions.add(sid);
          if (item.updatedAt) this.sessionUpdatedAt.set(sid, item.updatedAt);
          if (item.createdAt) this.sessionCreatedAt.set(sid, item.createdAt);
        }
      } catch {
        // Non-fatal during boot
      }
    }

    if (sessionQuery && wsReg) {
      try {
        const workspaceSessionIds = wsReg.list().flatMap((w) => [...w.sessionIds]);
        const pmHistorySessionIds = this.store.listAllMetas().flatMap((meta) =>
          [meta.pmSessionId, ...(meta.previousPmSessionIds ?? [])].filter(
            (sessionId): sessionId is string => Boolean(sessionId)
          )
        );
        const allIds = [...new Set([...workspaceSessionIds, ...pmHistorySessionIds])];
        if (allIds.length > 0) {
          const ac = new AbortController();
          const snaps = await sessionQuery.readTitleSnapshots(allIds, ac.signal);
          for (const snap of snaps) {
            const sid = snap.sessionId ?? snap.header?.id;
            const title = snap.title?.title;
            if (sid && title) {
              this.sessionTitles.set(sid, title);
            }
          }
        }
      } catch {
        // Non-fatal
      }
    }

    this.scheduleBroadcast();
  }

  private clearReadFlagForSession(sessionId: string): void {
    if (this.disposed) return;
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    const ws = wsReg?.resolveBySession(sessionId);
    if (!ws) return;
    const meta = this.store.findMetaByWorkspaceId(ws.id);
    if (meta) {
      this.store.clearSessionCompletedRead(meta.archiveId, sessionId);
    }
  }

  private async onSessionTurnSettled(sessionId: string): Promise<void> {
    if (this.disposed) return;
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    const sessions = this.ctx.get<HostSessionsService>('sessions');
    const ws = wsReg?.resolveBySession(sessionId);
    if (!ws) return;

    const wsPath = this.resolveWorkspacePath(ws.defaultEnvironmentId);
    if (!wsPath) return;
    const bundle = this.store.ensureProjectArchive({
      workspaceId: ws.id,
      name: ws.title,
      path: wsPath
    });
    const liveSession = sessions?.get(sessionId);
    const title = this.sessionTitles.get(sessionId) ?? `会话 ${sessionId.slice(0, 8)}`;

    // 1. If running in a Git Worktree, create/update a Branch Acceptance Card inside PM stream
    const wt = await this.worktreeOrchestrator.inspectSessionWorktreeAsync(
      liveSession,
      wsPath,
      bundle.meta.archiveId
    );
    if (this.disposed) return;
    if (wt && wt.changedFiles > 0) {
      this.worktreeOrchestrator.recordBranchReadyForAcceptance(
        bundle.meta.archiveId,
        ws.title,
        wsPath,
        wt,
        title
      );
      this.scheduleBroadcast();
    }
    // Also reconcile any cleanly committed pm/* worktrees in this repo whose session binding was lost across restarts
    const runningBranches = new Set<string>();
    for (const sid of ws.sessionIds ?? []) {
      if (sid === sessionId || !this.runningSessions.has(sid)) continue;
      const otherWt = this.worktreeOrchestrator.getCachedSessionWorktree(
        sessions?.get(sid),
        wsPath,
        bundle.meta.archiveId
      );
      if (otherWt?.branch) runningBranches.add(otherWt.branch);
    }
    const reconciled = await this.worktreeOrchestrator.reconcileCommittedPmWorktreesAsync(
      bundle.meta.archiveId,
      ws.title,
      wsPath,
      { force: true, excludeBranches: runningBranches }
    );
    if (this.disposed) return;
    if (reconciled > 0) {
      this.scheduleBroadcast();
    }

    // 2. Run silent background context governance (75% / 80% / 90%)
    const prefs = this.store.resolveEffectivePreferences(bundle.meta.archiveId);
    void this.contextGovernor.inspectSessionSilently(
      sessionId,
      bundle.meta.archiveId,
      ws.id,
      ws.title,
      wsPath,
      title,
      prefs
    );
  }

  private async resolveAuxiliaryFallbackRoute(): Promise<HostAuxiliaryRoute | undefined> {
    const isBridge = (provider?: string) => Boolean(provider && /antigravity|agy/i.test(provider));
    const defaults = this.ctx.get<HostAgentDefaultModelService>('agentDefaultModel')?.currentSelection();
    if (defaults?.provider && defaults?.model && !isBridge(defaults.provider)) {
      return { provider: defaults.provider, model: defaults.model };
    }
    const llm = this.ctx.get<HostLlmService>('llm');
    if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
      try {
        const providers = llm.listProviders().filter((p) => !isBridge(p.id));
        providers.sort((a, b) => {
          const rank = (id: string) => (id === 'deepseek-official' ? 0 : id.includes('deepseek') ? 1 : 2);
          return rank(a.id) - rank(b.id);
        });
        for (const p of providers) {
          const models = await llm.listModels(p.id).catch(() => []);
          if (!models || models.length === 0) continue;
          const preferred =
            models.find((m) => /flash|chat/i.test(m.id)) ??
            models.find((m) => !/reasoner|r1/i.test(m.id)) ??
            models[0];
          if (preferred) {
            return { provider: p.id, model: preferred.id };
          }
        }
      } catch {
        // ignore discovery error
      }
    }
    if (defaults?.provider && defaults?.model) {
      return { provider: defaults.provider, model: defaults.model };
    }
    return undefined;
  }

  private async refreshCurrentTaskTitle(sessionId: string): Promise<void> {
    if (this.disposed) return;
    const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
    const liveSession = sessionsSvc?.get(sessionId);
    if (!liveSession) return;
    if (
      liveSession.header?.origin === 'side' ||
      liveSession.header?.origin === 'subagent' ||
      liveSession.header?.parentSession
    ) {
      return;
    }
    if (this.store.findMetaByPmSessionId(sessionId) || this.store.findMetaByQuickQaSessionId(sessionId)) {
      return;
    }

    let events: readonly HostSessionEvent[] = [];
    try {
      if (typeof liveSession.readEvents === 'function') {
        events = await liveSession.readEvents();
      } else if (typeof liveSession.snapshotEvents === 'function') {
        events = liveSession.snapshotEvents();
      }
    } catch {
      return;
    }

    const recent = extractRecentHumanPrompts(events);
    if (!recent) return;

    const cached = this.currentTaskTitles.get(sessionId);
    if (cached && cached.userSeq === recent.userSeq) return;
    if (this.taskTitleAttemptedSeq.get(sessionId) === recent.userSeq) return;
    if (this.taskTitleInflight.get(sessionId) === recent.userSeq) return;

    const llm = this.ctx.get<HostLlmService>('llm');
    if (!llm) return;

    this.taskTitleAttemptedSeq.set(sessionId, recent.userSeq);
    this.taskTitleInflight.set(sessionId, recent.userSeq);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 12_000);
    try {
      const system = loadManagedPrompt('task-title');
      const latestClipped = recent.latestText.slice(0, 600);
      const userInput =
        recent.latestText.length < 24 && recent.previousText
          ? `上一条上下文：${recent.previousText.slice(0, 300)}\n当前最新任务输入：${latestClipped}`
          : `当前最新任务输入：${latestClipped}`;

      let route: HostAuxiliaryRoute | undefined;
      let configure: ((controls: Record<string, unknown>, info: unknown) => Record<string, unknown>) | undefined;
      if (this.auxTaskTitleSlot) {
        try {
          const selection = await this.auxTaskTitleSlot.resolve(
            () => this.resolveAuxiliaryFallbackRoute(),
            ac.signal
          );
          route = selection.route;
          configure = selection.configure;
        } catch {
          route = await this.resolveAuxiliaryFallbackRoute();
        }
      } else {
        route = await this.resolveAuxiliaryFallbackRoute();
      }
      if (!route) return;

      let acc = '';
      if (typeof llm.prepareCall === 'function') {
        const prepared = await llm.prepareCall(
          { provider: route.provider, model: route.model, maxTokens: 48 },
          ac.signal,
          configure
        );
        const stream = prepared.stream({
          ...prepared.config,
          system,
          messages: [{ role: 'user', content: [{ type: 'text', text: userInput }] }],
          sessionId,
          signal: ac.signal
        });
        for await (const chunk of stream) {
          if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
            acc += chunk.text;
          } else if (!chunk.type) {
            acc += chunk.text ?? chunk.delta ?? chunk.content ?? '';
          }
        }
      } else if (typeof llm.stream === 'function') {
        const stream = llm.stream({
          provider: route.provider,
          model: route.model,
          system,
          messages: [{ role: 'user', content: [{ type: 'text', text: userInput }] }],
          maxTokens: 48,
          signal: ac.signal
        });
        for await (const chunk of stream) {
          if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
            acc += chunk.text;
          } else if (!chunk.type) {
            acc += chunk.text ?? chunk.delta ?? chunk.content ?? '';
          }
        }
      }

      const generated = sanitizeTaskTitle(acc);
      if (generated) {
        this.currentTaskTitles.set(sessionId, { title: generated, userSeq: recent.userSeq });
        this.scheduleBroadcast();
      }
    } catch {
      // Non-fatal: hover card gracefully keeps session title fallback
    } finally {
      clearTimeout(timer);
      if (this.taskTitleInflight.get(sessionId) === recent.userSeq) {
        this.taskTitleInflight.delete(sessionId);
      }
    }
  }

  private async notifyDispatchedWorkerSettled(sessionId: string, errorMsg?: string): Promise<void> {
    if (this.disposed) return;
    if (this.reportingSessions.has(sessionId)) return;
    const tracked = this.store.findDispatchedSession(sessionId);
    if (!tracked || !tracked.record.awaitingReport) return;
    const { meta, record } = tracked;
    if (!meta.workspaceId) return;

    this.reportingSessions.add(sessionId);
    try {
      let outputText = '';
      let latestSeq: number | undefined;
      const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
      const liveSession = sessionsSvc?.get(sessionId);
      if (liveSession) {
        let events: readonly HostSessionEvent[] = [];
        try {
          if (typeof liveSession.readEvents === 'function') {
            events = await liveSession.readEvents();
          } else if (typeof liveSession.snapshotEvents === 'function') {
            events = liveSession.snapshotEvents();
          }
        } catch {
          // fall back to empty output
        }
        const extracted = extractLatestAssistantTurnOutput(events);
        outputText = extracted.text;
        latestSeq = extracted.seq;
      }

      // If no error and no assistant text yet, the worker hasn't finished its turn yet (e.g. initial creation idle).
      if (!errorMsg && !outputText) {
        return;
      }
      if (!errorMsg && latestSeq !== undefined && record.lastReportedSeq === latestSeq) {
        this.store.markDispatchedSessionReported(meta.archiveId, sessionId, latestSeq);
        return;
      }

      this.store.markDispatchedSessionReported(meta.archiveId, sessionId, latestSeq);

      // Update standing Quick Q&A status & summary logs for hover card and visual badge
      if (record.kind === 'qa' && meta.quickQaSessionId === sessionId && meta.quickQa) {
        const now = new Date().toISOString();
        const clipped = (errorMsg ? `执行异常：${errorMsg}` : outputText).slice(0, 600);
        this.store.setQuickQa(meta.archiveId, {
          title: meta.quickQa.title,
          updatedAt: now,
          status: errorMsg ? 'error' : 'done',
          logs: [
            ...meta.quickQa.logs.slice(-6),
            { role: errorMsg ? 'err' : 'ai', text: clipped, timestamp: now }
          ]
        });
        this.scheduleBroadcast();
      }

      let worktreeBranch: string | undefined;
      let worktreeChangedFiles: number | undefined;
      if (record.kind === 'desk' && liveSession && meta.lastPath) {
        const wt = await this.worktreeOrchestrator.inspectSessionWorktreeAsync(
          liveSession,
          meta.lastPath,
          meta.archiveId
        );
        if (wt) {
          worktreeBranch = wt.branch;
          worktreeChangedFiles = wt.changedFiles;
        }
      }

      if (this.workerSettledHandler) {
        await this.workerSettledHandler({
          archiveId: meta.archiveId,
          workspaceId: meta.workspaceId,
          workspaceName: meta.workspaceName,
          sessionId,
          kind: record.kind,
          title: record.title,
          outputText,
          ...(errorMsg ? { errorMsg } : {}),
          ...(worktreeBranch ? { worktreeBranch, worktreeChangedFiles } : {})
        });
      }
    } finally {
      this.reportingSessions.delete(sessionId);
    }
  }

  private getWorkspaceRegistry(): WorkspaceRegistryService | null {
    if (this.disposed) return null;
    try {
      return this.ctx.get<WorkspaceRegistryService>('workspaceRegistry') ?? null;
    } catch {
      return null;
    }
  }

  private resolveWorkspacePath(envId: string): string | null {
    const wsReg = this.getWorkspaceRegistry();
    if (!wsReg) return null;
    try {
      const resolved = wsReg.environments.mainDirectory(envId);
      return typeof resolved === 'string' && resolved.length > 0 ? resolved : null;
    } catch {
      return null;
    }
  }

  private readWorkspaceProjection(): WorkspaceProjection {
    const wsReg = this.getWorkspaceRegistry();
    if (!wsReg) {
      return { available: false, complete: false, registry: null, workspaces: [] };
    }
    let entities: ReturnType<WorkspaceRegistryService['list']>;
    try {
      entities = wsReg.list();
    } catch {
      return { available: false, complete: false, registry: null, workspaces: [] };
    }
    if (!Array.isArray(entities)) {
      return { available: false, complete: false, registry: null, workspaces: [] };
    }
    const workspaces: WorkspaceDescriptor[] = [];
    let complete = true;
    for (const entity of entities) {
      const workspacePath = this.resolveWorkspacePath(entity.defaultEnvironmentId);
      if (!workspacePath) {
        complete = false;
        continue;
      }
      workspaces.push({
        workspaceId: entity.id,
        name: entity.title || entity.id,
        path: workspacePath
      });
    }
    return { available: true, complete, registry: wsReg, workspaces };
  }

  public listWorkspaces(): WorkspaceDescriptor[] {
    return this.readWorkspaceProjection().workspaces;
  }

  private reconcileAuthoritativeBindings(
    wsReg: WorkspaceRegistryService,
    activeWorkspaceIds: ReadonlySet<string>
  ): void {
    const protectedIds = new Set(activeWorkspaceIds);
    for (const meta of this.store.listAllMetas()) {
      const workspaceId = meta.workspaceId;
      if (!workspaceId || meta.unboundAt !== null || activeWorkspaceIds.has(workspaceId)) continue;
      let stillRegistered = false;
      if (typeof wsReg.get === 'function') {
        try {
          stillRegistered = wsReg.get(workspaceId) !== undefined;
        } catch {
          stillRegistered = true;
        }
      }
      if (stillRegistered) protectedIds.add(workspaceId);
    }
    this.store.syncSoftUnbinds(protectedIds);
  }

  public sweepIdleQuickQa(nowMs = Date.now(), broadcastOnChange = true): boolean {
    if (this.disposed) return false;
    const idleMs = resolveQuickQaIdleDismissMs();
    let changed = false;
    for (const meta of this.store.listAllMetas()) {
      if (!meta.quickQa && !meta.quickQaSessionId) continue;
      const qaSid = meta.quickQaSessionId ?? null;
      if (qaSid && this.runningSessions.has(qaSid)) continue;

      const updatedTs = meta.quickQa?.updatedAt ? Date.parse(meta.quickQa.updatedAt) : 0;
      const activityTs = qaSid ? (this.sessionUpdatedAt.get(qaSid) ?? 0) : 0;
      const lastActiveMs = Math.max(Number.isFinite(updatedTs) ? updatedTs : 0, activityTs);
      if (lastActiveMs > 0 && nowMs - lastActiveMs < idleMs) continue;

      if (qaSid) {
        this.store.markSessionCompletedRead(meta.archiveId, qaSid);
        this.completedSessions.delete(qaSid);
      }
      this.store.setQuickQa(meta.archiveId, null);
      this.store.setQuickQaSessionId(meta.archiveId, null);
      changed = true;
    }
    if (changed && broadcastOnChange) {
      this.scheduleBroadcast();
    }
    return changed;
  }

  public async reconcileCommittedWorktreesAsync(force = true): Promise<number> {
    if (this.disposed) return 0;
    const workspaces = this.listWorkspaces();
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
    const agentsSvc = this.ctx.get<HostAgentsService>('agents');
    let total = 0;

    for (const ws of workspaces) {
      const bundle = this.store.ensureProjectArchive(ws);
      const wsEntity = wsReg?.get(ws.workspaceId);
      const runningBranches = new Set<string>();
      for (const sid of wsEntity?.sessionIds ?? []) {
        if (sid === bundle.meta.pmSessionId || sid === bundle.meta.quickQaSessionId) continue;
        const liveAgent = agentsSvc?.get(sid);
        const isRunning =
          this.runningSessions.has(sid) || (liveAgent?.status === 'running' && !this.completedSessions.has(sid));
        if (!isRunning) continue;
        const activeWt = this.worktreeOrchestrator.getCachedSessionWorktree(
          sessionsSvc?.get(sid),
          ws.path,
          bundle.meta.archiveId
        );
        if (activeWt?.branch) runningBranches.add(activeWt.branch);
      }
      total += await this.worktreeOrchestrator.reconcileCommittedPmWorktreesAsync(
        bundle.meta.archiveId,
        ws.name,
        ws.path,
        { force, excludeBranches: runningBranches }
      );
    }
    return total;
  }

  private buildPmSessionHistory(meta: PmMeta): PmSessionHistoryOption[] {
    const sessionIds: string[] = [];
    const seen = new Set<string>();
    for (const sessionId of [meta.pmSessionId, ...(meta.previousPmSessionIds ?? [])]) {
      if (!sessionId || seen.has(sessionId)) continue;
      seen.add(sessionId);
      sessionIds.push(sessionId);
    }
    return sessionIds.map((sessionId) => {
      const title = this.sessionTitles.get(sessionId);
      const updatedAtMs = this.sessionUpdatedAt.get(sessionId);
      return {
        sessionId,
        ...(title ? { title } : {}),
        ...(updatedAtMs ? { updatedAt: new Date(updatedAtMs).toISOString() } : {}),
        current: sessionId === meta.pmSessionId
      };
    });
  }

  public buildSnapshot(opts?: { readonly forceReconcile?: boolean }): StudioSnapshot {
    const projection: WorkspaceProjection = this.disposed
      ? { available: false, complete: false, registry: null, workspaces: [] }
      : this.readWorkspaceProjection();
    if ((!projection.available || !projection.complete) && this.lastSnapshot) {
      const staleSnapshot: StudioSnapshot = { ...this.lastSnapshot, revision: this.revision };
      this.lastSnapshot = staleSnapshot;
      return staleSnapshot;
    }
    if (projection.available && projection.complete) {
      this.sweepIdleQuickQa(Date.now(), false);
      this.reconcileAuthoritativeBindings(
        projection.registry!,
        new Set(projection.workspaces.map((w) => w.workspaceId))
      );
    }
    const workspaces = projection.workspaces;
    const wsReg = projection.registry;
    const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
    const agentsSvc = this.ctx.get<HostAgentsService>('agents');
    const worktreesSvc = this.ctx.get<HostWorktreesService>('worktrees');
    const profileCtx = this.ctx.get<HostProfileContextService>('profileContext');

    const leaders: PmLeader[] = [];
    const tasks: OfficeTask[] = [];

    for (const ws of workspaces) {
      const bundle = this.store.ensureProjectArchive(ws);
      const wsEntity = wsReg?.get(ws.workspaceId);
      const runningBranches = new Set<string>();
      for (const sid of wsEntity?.sessionIds ?? []) {
        if (sid === bundle.meta.pmSessionId || sid === bundle.meta.quickQaSessionId) continue;
        const liveAgent = agentsSvc?.get(sid);
        const isRunning = this.runningSessions.has(sid) || (liveAgent?.status === 'running' && !this.completedSessions.has(sid));
        if (!isRunning) continue;
        const activeWt = this.worktreeOrchestrator.getCachedSessionWorktree(
          sessionsSvc?.get(sid),
          ws.path,
          bundle.meta.archiveId
        );
        if (activeWt?.branch) runningBranches.add(activeWt.branch);
      }
      this.worktreeOrchestrator.scheduleReconcileCommittedPmWorktrees(
        bundle.meta.archiveId,
        ws.name,
        ws.path,
        { force: opts?.forceReconcile, excludeBranches: runningBranches },
        () => this.scheduleBroadcast()
      );
      const latestReadyWorktrees = bundle.meta.readyWorktrees;

      const pal = LEADER_PALETTES[hashIndex(ws.workspaceId, LEADER_PALETTES.length)] ?? LEADER_PALETTES[0]!;
      const pmId = `pm-${ws.workspaceId}`;
      const flatChat = bundle.timeline.flatMap((seg) => seg.messages);

      const readSet = new Set(bundle.meta.readCompletedSessionIds);
      const wsSessionIds = wsEntity?.sessionIds ?? [];
      const wsSessionSet = new Set(wsSessionIds);
      const existingSeatMap = bundle.meta.deskSeatOrder ?? {};
      const unassignedCandidates: { readonly sid: string; readonly firstSeenMs: number; readonly wsIdx: number }[] = [];
      wsSessionIds.forEach((sid, wsIdx) => {
        if (sid === bundle.meta.pmSessionId || sid === bundle.meta.quickQaSessionId) return;
        if (sid in existingSeatMap) return;
        const liveSession = sessionsSvc?.get(sid);
        if (
          liveSession?.header?.parentSession ||
          liveSession?.header?.origin === 'subagent' ||
          liveSession?.header?.origin === 'side'
        ) {
          return;
        }
        const liveAgent = agentsSvc?.get(sid);
        const isActiveNow =
          this.errorSessions.has(sid) ||
          this.pausedSessions.has(sid) ||
          this.runningSessions.has(sid) ||
          liveAgent?.status === 'running' ||
          this.completedSessions.has(sid);
        if (!isActiveNow && readSet.has(sid)) return;
        const dispatchedAtRaw = bundle.meta.dispatchedSessions?.[sid]?.dispatchedAt;
        const dispatchedMs = dispatchedAtRaw ? Date.parse(dispatchedAtRaw) : NaN;
        const createdMs = this.sessionCreatedAt.get(sid);
        const firstSeenMs = Number.isFinite(dispatchedMs)
          ? dispatchedMs
          : typeof createdMs === 'number' && Number.isFinite(createdMs)
            ? createdMs
            : Number.MAX_SAFE_INTEGER;
        unassignedCandidates.push({ sid, firstSeenMs, wsIdx });
      });
      unassignedCandidates.sort((a, b) => {
        if (a.firstSeenMs !== b.firstSeenMs) return a.firstSeenMs - b.firstSeenMs;
        if (a.wsIdx !== b.wsIdx) return a.wsIdx - b.wsIdx;
        return a.sid.localeCompare(b.sid);
      });
      const seatOrderMap =
        unassignedCandidates.length > 0
          ? this.store.ensureDeskSeatOrders(
              bundle.meta.archiveId,
              unassignedCandidates.map((c) => c.sid),
              wsSessionSet
            ).deskSeatOrder
          : existingSeatMap;

      leaders.push({
        id: pmId,
        workspaceId: ws.workspaceId,
        workspacePath: ws.path,
        archiveId: bundle.meta.archiveId,
        name: ws.name,
        short: shortenName(ws.name),
        accent: pal.accent,
        shirt: pal.shirt,
        hair: pal.hair,
        skin: pal.skin,
        quickQa: bundle.meta.quickQa
          ? {
              ...bundle.meta.quickQa,
              status:
                bundle.meta.quickQaSessionId && this.runningSessions.has(bundle.meta.quickQaSessionId)
                  ? 'running'
                  : bundle.meta.quickQaSessionId && this.errorSessions.has(bundle.meta.quickQaSessionId)
                    ? 'error'
                    : (bundle.meta.quickQa.status ?? 'done')
            }
          : null,
        chat: flatChat,
        timeline: bundle.timeline,
        projectFile: bundle.projectMd,
        memoryFile: bundle.memoryMd,
        pendingNotes: bundle.meta.pendingNotes,
        repoSources: bundle.repoSources,
        prefOverrides: bundle.prefOverrides,
        readyWorktrees: latestReadyWorktrees,
        suggestedRecovery: bundle.suggestedRecovery,
        pmSessionId: bundle.meta.pmSessionId ?? null,
        pmSessionHistory: this.buildPmSessionHistory(bundle.meta),
        pmModelLabel: bundle.meta.pmModelLabel ?? null,
        pmModelSelection: readLivePmModelSelection(this.ctx, bundle.meta),
        quickQaSessionId: bundle.meta.quickQaSessionId ?? null,
        readCompletedSessionIds: [...bundle.meta.readCompletedSessionIds],
        deskSeatOrder: { ...seatOrderMap }
      });

      const wsTasks: OfficeTask[] = [];
      for (const sid of wsSessionIds) {
        if (sid === bundle.meta.pmSessionId || sid === bundle.meta.quickQaSessionId) {
          continue;
        }
        const liveSession = sessionsSvc?.get(sid);
        // Only surface top-level workspace development sessions (skip subagents/side sessions)
        if (
          liveSession?.header?.parentSession ||
          liveSession?.header?.origin === 'subagent' ||
          liveSession?.header?.origin === 'side'
        ) {
          continue;
        }

        const liveAgent = agentsSvc?.get(sid);
        const wtState = liveSession ? worktreesSvc?.sessionState?.(liveSession) : undefined;
        const wtFailureMsg =
          wtState?.failure?.message?.trim() || (wtState?.failure ? 'Worktree 创建失败，等待处理' : '');
        const isWtCreating = Boolean(!wtFailureMsg && (wtState?.creation || wtState?.waiting === 'creation'));

        const isError = this.errorSessions.has(sid) || Boolean(wtFailureMsg);
        const isConfirm = this.pausedSessions.has(sid);
        const isRunning =
          this.runningSessions.has(sid) ||
          (liveAgent?.status === 'running' && !this.completedSessions.has(sid)) ||
          isWtCreating;
        const isDoneUnread = this.completedSessions.has(sid) && !readSet.has(sid);

        if (!isError && !isConfirm && !isRunning && !isDoneUnread) {
          continue;
        }

        let status: TaskStatus = 'running';
        let progress = '执行中';
        const resolvedErrorMsg = this.errorSessions.get(sid) ?? (wtFailureMsg ? `Worktree 创建失败：${wtFailureMsg}` : undefined);
        if (isError) {
          status = 'error';
          progress = resolvedErrorMsg ?? '执行中断';
        } else if (isConfirm) {
          status = 'confirm';
          progress = '等待人工确认后继续';
        } else if (isDoneUnread) {
          status = 'done';
          progress = '已完成，待你查阅';
        } else if (isWtCreating && !this.runningSessions.has(sid) && liveAgent?.status !== 'running') {
          progress = '正在创建独立 Worktree';
        }

        const wt = this.worktreeOrchestrator.getCachedSessionWorktree(
          liveSession,
          ws.path,
          bundle.meta.archiveId,
          () => this.scheduleBroadcast()
        );
        const hasPendingMerge = Boolean(
          wt && latestReadyWorktrees.some((rw) => rw.branch === wt.branch && rw.status === 'pending')
        );
        const enrichedWt = wt ? { ...wt, waitingMerge: hasPendingMerge } : undefined;

        const shortId = sid.replace(/^session-/, '').slice(0, 8);
        const generatedTaskTitle = this.currentTaskTitles.get(sid)?.title;
        if (!generatedTaskTitle && !this.taskTitleInflight.has(sid) && liveSession) {
          void this.refreshCurrentTaskTitle(sid);
        }
        const sessionTitle = this.sessionTitles.get(sid) ?? `会话 ${shortId}`;
        const title = generatedTaskTitle ?? sessionTitle;
        const updatedTs = this.sessionUpdatedAt.get(sid);
        const seatOrder = seatOrderMap[sid];

        wsTasks.push({
          id: sid,
          pmId,
          sessionId: sid,
          status,
          subagents: this.subagentCounts.get(sid) ?? 0,
          title: title.slice(0, 120),
          ...(generatedTaskTitle ? { taskTitle: generatedTaskTitle } : {}),
          ...(seatOrder !== undefined ? { seatOrder } : {}),
          progress,
          updatedAt: updatedTs ? new Date(updatedTs).toISOString() : undefined,
          errorMsg: isError ? resolvedErrorMsg : undefined,
          question: isConfirm ? '该工位正在等待你的审批或回复，点击进入会话处理。' : undefined,
          worktree: enrichedWt,
          logs: []
        });
      }

      wsTasks.sort((a, b) => {
        const sa = a.seatOrder ?? Number.MAX_SAFE_INTEGER;
        const sb = b.seatOrder ?? Number.MAX_SAFE_INTEGER;
        return sa !== sb ? sa - sb : a.id.localeCompare(b.id);
      });
      tasks.push(...wsTasks);
    }

    const snapshot: StudioSnapshot = assertValidContract(
      StudioSnapshotSchema,
      {
        revision: this.revision,
        hostInstanceId: this.hostInstanceId,
        dshVersion: profileCtx?.runtimeVersion ?? '0.4.0-rc.1',
        globalPreferences: this.store.getGlobalPreferences(),
        availableModels: this.availableModels,
        leaders,
        tasks,
        unboundArchives: this.store.listUnboundArchives()
      },
      'StudioSnapshot'
    );

    this.lastSnapshot = snapshot;
    return snapshot;
  }

  public getSnapshot(): StudioSnapshot {
    if (this.lastSnapshot && !this.emitTimer) {
      return this.lastSnapshot;
    }
    return this.buildSnapshot();
  }

  public notifyChanged(): StudioSnapshot {
    if (this.disposed) {
      return this.lastSnapshot ?? this.buildSnapshot();
    }
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    if (this.activityEmitTimer) {
      clearTimeout(this.activityEmitTimer);
      this.activityEmitTimer = null;
    }
    this.lastBroadcastAt = Date.now();
    this.revision += 1;
    const snap = this.buildSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // ignore closed listener
      }
    }
    return snap;
  }

  public scheduleBroadcast(): void {
    if (this.disposed) return;
    if (this.activityEmitTimer) {
      clearTimeout(this.activityEmitTimer);
      this.activityEmitTimer = null;
    }
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.notifyChanged();
    }, 120);
  }

  private scheduleActivityBroadcast(): void {
    if (this.disposed) return;
    if (this.emitTimer || this.activityEmitTimer) return;
    const elapsed = Date.now() - this.lastBroadcastAt;
    const delayMs = elapsed >= 1500 ? 1500 : Math.max(1500 - elapsed, 120);
    this.activityEmitTimer = setTimeout(() => {
      this.activityEmitTimer = null;
      this.notifyChanged();
    }, delayMs);
  }

  public subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public markTaskRead(
    rawPmId: string,
    rawSessionId: string
  ): {
    readonly ok: boolean;
    readonly statusCode: 200 | 400 | 404 | 409;
    readonly taskId: string;
    readonly alreadyRead?: boolean;
    readonly error?: string;
    readonly snapshot: StudioSnapshot;
  } {
    const pmId = rawPmId.trim();
    const sessionId = rawSessionId.trim();
    if (!pmId || !sessionId) {
      return {
        ok: false,
        statusCode: 400,
        taskId: sessionId,
        error: 'pmId 和 taskId 不能为空',
        snapshot: this.getSnapshot()
      };
    }

    const wsId = pmId.replace(/^pm-/, '');
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    const wsEntity = wsReg?.get(wsId);
    let meta = this.store.findMetaByWorkspaceId(wsId);
    if (!meta && wsEntity) {
      const wsPath = this.resolveWorkspacePath(wsEntity.defaultEnvironmentId);
      if (wsPath) {
        meta = this.store.ensureProjectArchive({
          workspaceId: wsEntity.id,
          name: wsEntity.title,
          path: wsPath
        }).meta;
      }
    }
    if (!meta) {
      return {
        ok: false,
        statusCode: 404,
        taskId: sessionId,
        error: '未找到对应项目工作区或档案',
        snapshot: this.getSnapshot()
      };
    }

    if (sessionId === meta.pmSessionId || sessionId === meta.quickQaSessionId) {
      return {
        ok: false,
        statusCode: 409,
        taskId: sessionId,
        error: 'PM 对话或简单问答会话不支持任务已读归档',
        snapshot: this.getSnapshot()
      };
    }

    const inWorkspace = Boolean(wsEntity?.sessionIds.includes(sessionId));
    const knownCompleted =
      this.completedSessions.has(sessionId) || meta.readCompletedSessionIds.includes(sessionId);
    if (wsEntity && !inWorkspace && !knownCompleted) {
      return {
        ok: false,
        statusCode: 404,
        taskId: sessionId,
        error: '未在当前项目工作区找到对应任务会话',
        snapshot: this.getSnapshot()
      };
    }

    const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
    const agentsSvc = this.ctx.get<HostAgentsService>('agents');
    const worktreesSvc = this.ctx.get<HostWorktreesService>('worktrees');
    const liveSession = sessionsSvc?.get(sessionId);
    if (
      liveSession?.header?.parentSession ||
      liveSession?.header?.origin === 'subagent' ||
      liveSession?.header?.origin === 'side'
    ) {
      return {
        ok: false,
        statusCode: 409,
        taskId: sessionId,
        error: '非一级工位任务会话不支持任务已读归档',
        snapshot: this.getSnapshot()
      };
    }

    const liveAgent = agentsSvc?.get(sessionId);
    const wtState = liveSession ? worktreesSvc?.sessionState?.(liveSession) : undefined;
    const wtFailureMsg =
      wtState?.failure?.message?.trim() || (wtState?.failure ? 'Worktree 创建失败，等待处理' : '');
    const isWtCreating = Boolean(!wtFailureMsg && (wtState?.creation || wtState?.waiting === 'creation'));

    const isError = this.errorSessions.has(sessionId) || Boolean(wtFailureMsg);
    const isConfirm = this.pausedSessions.has(sessionId);
    const isRunning =
      this.runningSessions.has(sessionId) ||
      (liveAgent?.status === 'running' && !this.completedSessions.has(sessionId)) ||
      isWtCreating;

    if (isError) {
      return {
        ok: false,
        statusCode: 409,
        taskId: sessionId,
        error: '报错中的任务不能标记已读，请先重试或排障',
        snapshot: this.getSnapshot()
      };
    }
    if (isConfirm) {
      return {
        ok: false,
        statusCode: 409,
        taskId: sessionId,
        error: '待确认任务不能标记已读，请先进入会话确认处理',
        snapshot: this.getSnapshot()
      };
    }
    if (isRunning) {
      return {
        ok: false,
        statusCode: 409,
        taskId: sessionId,
        error: '运行中的任务不能标记已读，请等待任务完成',
        snapshot: this.getSnapshot()
      };
    }

    const alreadyRead =
      meta.readCompletedSessionIds.includes(sessionId) && !this.completedSessions.has(sessionId);
    this.store.markSessionCompletedRead(meta.archiveId, sessionId);
    this.completedSessions.delete(sessionId);
    const snapshot = this.notifyChanged();
    return {
      ok: true,
      statusCode: 200,
      taskId: sessionId,
      alreadyRead,
      snapshot
    };
  }

  public async retryErrorTask(sessionId: string): Promise<StudioSnapshot> {
    const controller = this.ctx.get<HostSessionControllerService>('sessionController');
    this.errorSessions.delete(sessionId);
    if (controller) {
      const ac = new AbortController();
      await controller
        .prompt(
          {
            requestId: randomUUID(),
            sessionId,
            content: [{ type: 'text', text: '请从上次中断处重试并继续完成当前任务。' }],
            mode: 'queue'
          },
          ac.signal
        )
        .catch(() => undefined);
    }
    return this.notifyChanged();
  }
}
