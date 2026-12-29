import { randomUUID } from 'node:crypto';
import {
  StudioSnapshotSchema,
  type OfficeTask,
  type PmLeader,
  type StudioSnapshot,
  type TaskStatus
} from '../contracts/office-panel.schema.js';
import { assertValidContract } from '../contracts/validator.js';
import type { PmStore, WorkspaceDescriptor } from '../storage/pm-store.js';
import type { ContextGovernor } from './context-governor.js';
import type {
  HostContext,
  HostProfileContextService,
  HostSessionControllerService,
  HostSessionQueryService,
  HostSessionSummary,
  HostSessionsService,
  WorkspaceRegistryService
} from './dsh-types.js';
import type { WorktreeOrchestrator } from './worktree-orchestrator.js';

const LEADER_PALETTES: readonly { accent: string; shirt: string; hair: string; skin: string }[] = [
  { accent: '#5b8def', shirt: '#3a66c4', hair: '#2a2232', skin: '#f3c6a5' },
  { accent: '#a78bfa', shirt: '#7c5ce6', hair: '#1f2335', skin: '#f0bfa0' },
  { accent: '#34d399', shirt: '#218c66', hair: '#3b271c', skin: '#e6b18a' },
  { accent: '#f59e0b', shirt: '#b87014', hair: '#241c1a', skin: '#f4caa8' },
  { accent: '#f472b6', shirt: '#b5437c', hair: '#2b1e2e', skin: '#f2c4a6' },
  { accent: '#38bdf8', shirt: '#2178a8', hair: '#1d2636', skin: '#ecc09f' }
];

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

export class RuntimeHub {
  private revision = 0;
  private readonly listeners = new Set<SnapshotListener>();
  private readonly runningSessions = new Set<string>();
  private readonly pausedSessions = new Set<string>();
  private readonly errorSessions = new Map<string, string>();
  private readonly completedSessions = new Set<string>();
  private readonly subagentCounts = new Map<string, number>();
  private readonly sessionTitles = new Map<string, string>();
  private readonly sessionUpdatedAt = new Map<string, number>();
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSnapshot: StudioSnapshot | null = null;

  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore,
    private readonly worktreeOrchestrator: WorktreeOrchestrator,
    private readonly contextGovernor: ContextGovernor
  ) {}

  public attachHostEvents(): () => void {
    const disposers: (() => void)[] = [];

    const on = (event: string, fn: (...args: unknown[]) => void): void => {
      try {
        disposers.push(this.ctx.on(event, fn));
      } catch {
        // Optional event not registered in this profile
      }
    };

    on('api-session/added', (raw) => {
      const summary = raw as HostSessionSummary | undefined;
      const sid = summary?.sessionId ?? summary?.id;
      if (!sid) return;
      if (summary?.title) this.sessionTitles.set(sid, summary.title);
      if (summary?.running) this.runningSessions.add(sid);
      if (summary?.updatedAt) this.sessionUpdatedAt.set(sid, summary.updatedAt);
      this.scheduleBroadcast();
    });

    on('api-session/removed', (sid) => {
      if (typeof sid !== 'string') return;
      this.runningSessions.delete(sid);
      this.pausedSessions.delete(sid);
      this.errorSessions.delete(sid);
      this.completedSessions.delete(sid);
      this.subagentCounts.delete(sid);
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
      } else {
        this.runningSessions.delete(sid);
        if (wasRunning && !this.errorSessions.has(sid)) {
          this.completedSessions.add(sid);
          this.onSessionTurnSettled(sid);
        }
      }
      this.scheduleBroadcast();
    });

    on('api-session/activity', (sid, updatedAt) => {
      if (typeof sid !== 'string') return;
      if (typeof updatedAt === 'number') this.sessionUpdatedAt.set(sid, updatedAt);
      this.contextGovernor.recordUserTouch(sid);
      this.scheduleBroadcast();
    });

    on('api-session/error', (sid, message) => {
      if (typeof sid !== 'string') return;
      this.runningSessions.delete(sid);
      this.errorSessions.set(sid, typeof message === 'string' && message ? message : '执行出错');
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

    on('agent/error', (payload) => {
      const p = payload as { agent?: { id?: string }; error?: unknown } | undefined;
      const sid = p?.agent?.id;
      if (!sid) return;
      this.runningSessions.delete(sid);
      const msg = p?.error instanceof Error ? p.error.message : String(p?.error ?? 'Agent 执行异常');
      this.errorSessions.set(sid, msg);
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

    on('worktree/session-changed', () => this.scheduleBroadcast());
    on('worktree/cleanup', () => this.scheduleBroadcast());
    on('workspace/session-archived', () => this.scheduleBroadcast());
    on('workspace/session-deleted', () => this.scheduleBroadcast());
    on('domain/changed', () => this.scheduleBroadcast());

    // Initial hydration from live sessions
    void this.hydrateLiveSessions();

    return () => {
      if (this.emitTimer) {
        clearTimeout(this.emitTimer);
        this.emitTimer = null;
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
        }
      } catch {
        // Non-fatal during boot
      }
    }

    if (sessionQuery && wsReg) {
      try {
        const allIds = wsReg.list().flatMap((w) => [...w.sessionIds]);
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
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    const ws = wsReg?.resolveBySession(sessionId);
    if (!ws) return;
    const meta = this.store.findMetaByWorkspaceId(ws.id);
    if (meta) {
      this.store.clearSessionCompletedRead(meta.archiveId, sessionId);
    }
  }

  private onSessionTurnSettled(sessionId: string): void {
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    const sessions = this.ctx.get<HostSessionsService>('sessions');
    const ws = wsReg?.resolveBySession(sessionId);
    if (!ws) return;

    const wsPath = this.resolveWorkspacePath(ws.defaultEnvironmentId);
    const bundle = this.store.ensureProjectArchive({
      workspaceId: ws.id,
      name: ws.title,
      path: wsPath
    });
    const liveSession = sessions?.get(sessionId);
    const title = this.sessionTitles.get(sessionId) ?? `会话 ${sessionId.slice(0, 8)}`;

    // 1. If running in a Git Worktree, create/update a Branch Acceptance Card inside PM stream
    const wt = this.worktreeOrchestrator.inspectSessionWorktree(liveSession, wsPath);
    if (wt && wt.changedFiles > 0) {
      this.worktreeOrchestrator.recordBranchReadyForAcceptance(
        bundle.meta.archiveId,
        ws.title,
        wsPath,
        wt,
        title
      );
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

  private resolveWorkspacePath(envId: string): string {
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    try {
      return wsReg?.environments.mainDirectory(envId) ?? process.cwd();
    } catch {
      return process.cwd();
    }
  }

  public listWorkspaces(): WorkspaceDescriptor[] {
    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    if (!wsReg) return [];
    return wsReg.list().map((w) => ({
      workspaceId: w.id,
      name: w.title || w.id,
      path: this.resolveWorkspacePath(w.defaultEnvironmentId)
    }));
  }

  public buildSnapshot(): StudioSnapshot {
    const workspaces = this.listWorkspaces();
    this.store.syncSoftUnbinds(new Set(workspaces.map((w) => w.workspaceId)));

    const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
    const sessionsSvc = this.ctx.get<HostSessionsService>('sessions');
    const profileCtx = this.ctx.get<HostProfileContextService>('profileContext');

    const leaders: PmLeader[] = [];
    const tasks: OfficeTask[] = [];

    for (const ws of workspaces) {
      const bundle = this.store.ensureProjectArchive(ws);
      const pal = LEADER_PALETTES[hashIndex(ws.workspaceId, LEADER_PALETTES.length)] ?? LEADER_PALETTES[0]!;
      const pmId = `pm-${ws.workspaceId}`;
      const flatChat = bundle.timeline.flatMap((seg) => seg.messages);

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
        quickQa: bundle.meta.quickQa,
        chat: flatChat,
        timeline: bundle.timeline,
        projectFile: bundle.projectMd,
        memoryFile: bundle.memoryMd,
        pendingNotes: bundle.meta.pendingNotes,
        repoSources: bundle.repoSources,
        prefOverrides: bundle.prefOverrides,
        readyWorktrees: bundle.meta.readyWorktrees,
        suggestedRecovery: bundle.suggestedRecovery,
        pmSessionId: bundle.meta.pmSessionId ?? null,
        pmModelLabel: bundle.meta.pmModelLabel ?? null,
        quickQaSessionId: bundle.meta.quickQaSessionId ?? null
      });

      const wsEntity = wsReg?.get(ws.workspaceId);
      const readSet = new Set(bundle.meta.readCompletedSessionIds);

      for (const sid of wsEntity?.sessionIds ?? []) {
        const liveSession = sessionsSvc?.get(sid);
        // Only surface top-level workspace development sessions (skip subagents/side sessions)
        if (
          liveSession?.header?.parentSession ||
          liveSession?.header?.origin === 'subagent' ||
          liveSession?.header?.origin === 'side'
        ) {
          continue;
        }

        const isError = this.errorSessions.has(sid);
        const isConfirm = this.pausedSessions.has(sid);
        const isRunning = this.runningSessions.has(sid);
        const isDoneUnread = this.completedSessions.has(sid) && !readSet.has(sid);

        if (!isError && !isConfirm && !isRunning && !isDoneUnread) {
          continue;
        }

        let status: TaskStatus = 'running';
        let progress = '执行中';
        if (isError) {
          status = 'error';
          progress = this.errorSessions.get(sid) ?? '执行中断';
        } else if (isConfirm) {
          status = 'confirm';
          progress = '等待人工确认后继续';
        } else if (isDoneUnread) {
          status = 'done';
          progress = '已完成，待你查阅';
        }

        const wt = this.worktreeOrchestrator.inspectSessionWorktree(liveSession, ws.path);
        const hasPendingMerge = Boolean(
          wt && bundle.meta.readyWorktrees.some((rw) => rw.branch === wt.branch && rw.status === 'pending')
        );
        const enrichedWt = wt ? { ...wt, waitingMerge: hasPendingMerge } : undefined;

        const shortId = sid.replace(/^session-/, '').slice(0, 8);
        const title = this.sessionTitles.get(sid) ?? `会话 ${shortId}`;
        const updatedTs = this.sessionUpdatedAt.get(sid);

        tasks.push({
          id: sid,
          pmId,
          sessionId: sid,
          status,
          subagents: this.subagentCounts.get(sid) ?? 0,
          title: title.slice(0, 120),
          progress,
          updatedAt: updatedTs ? new Date(updatedTs).toISOString() : undefined,
          errorMsg: isError ? this.errorSessions.get(sid) : undefined,
          question: isConfirm ? '该工位正在等待你的审批或回复，点击进入会话处理。' : undefined,
          worktree: enrichedWt,
          logs: []
        });
      }
    }

    const snapshot: StudioSnapshot = assertValidContract(
      StudioSnapshotSchema,
      {
        revision: this.revision,
        dshVersion: profileCtx?.runtimeVersion ?? '0.4.0-rc.1',
        globalPreferences: this.store.getGlobalPreferences(),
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
    return this.lastSnapshot ?? this.buildSnapshot();
  }

  public notifyChanged(): StudioSnapshot {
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
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.notifyChanged();
    }, 120);
  }

  public subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public markTaskRead(pmId: string, sessionId: string): StudioSnapshot {
    const wsId = pmId.replace(/^pm-/, '');
    const meta = this.store.findMetaByWorkspaceId(wsId);
    if (meta) {
      this.store.markSessionCompletedRead(meta.archiveId, sessionId);
    }
    this.completedSessions.delete(sessionId);
    return this.notifyChanged();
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
