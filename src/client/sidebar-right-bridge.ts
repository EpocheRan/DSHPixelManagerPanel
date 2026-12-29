import type { ClientContext } from './types.js';

const RESOURCE_SCHEME = 'dsh-resource://';
const FILE_ADDRESS_PREFIX = 'dsh-resource://file/';
const NO_SURFACE_ERR_SUBSTRING = 'no session surface is mounted';
const DEFAULT_MOUNT_TIMEOUT_MS = 2500;
const MOUNT_POLL_INTERVAL_MS = 24;

interface ObservableLike<T> {
  getSnapshot(): T;
  subscribe?(listener: () => void): () => void;
}

interface SidebarRightLike {
  readonly mounted?: ObservableLike<string | undefined>;
  retain?(sessionId: string, signal: AbortSignal): Promise<() => void>;
  openResource(address: string, options?: Record<string, unknown>): void;
  openTab(kind: string, options?: Record<string, unknown>): void;
  openContent(kind: string, content: unknown, options?: Record<string, unknown>): void;
  openResourceIn?(sessionId: string, address: string, options?: Record<string, unknown>): void;
  openTabIn?(sessionId: string, kind: string, options?: Record<string, unknown>): unknown;
}

interface BridgeLayoutService {
  readonly panelInfo?: ObservableLike<{ readonly activePanelId: string | null }>;
  selectPanel(panelId: string | null): void;
}

interface BridgeSessionSummary {
  readonly id: string;
  readonly cwd?: string;
  readonly origin?: 'subagent' | 'side' | 'rewind';
  readonly blank?: boolean;
  readonly updatedAt?: number;
  readonly retainedBy?: Readonly<Record<string, number | undefined>>;
  readonly projectionValues?: {
    readonly workingDirectory?: unknown;
  };
}

interface BridgeSessionsService {
  readonly list?: ObservableLike<{
    readonly ids: readonly string[];
    readonly byId: Readonly<Record<string, BridgeSessionSummary | undefined>>;
  }>;
  refresh?(): Promise<void>;
}

interface BridgeWorkspaceItem {
  readonly workspaceId: string;
  readonly path: string;
  readonly sessionIds: readonly string[];
}

interface BridgeWorkspacesService {
  readonly list?: ObservableLike<{
    readonly items: readonly BridgeWorkspaceItem[];
    readonly archivedSessionIds?: readonly string[];
  }>;
}

interface BridgeUiWorkspaceService {
  openSession(sessionId: string): void;
  openWorkspace?(workspaceId: string): Promise<void>;
}

interface BridgeUiSessionService {
  readonly adapter?: {
    readonly current?: ObservableLike<{ readonly key?: string }>;
  };
}

interface BridgeRemoteResult<T> {
  readonly ok: boolean;
  readonly value?: T;
}

interface BridgeRemoteService {
  readonly workspaceFiles?: {
    stat?(
      sessionId: string,
      location: { readonly path: string; readonly hostId?: string },
      signal?: AbortSignal
    ): Promise<BridgeRemoteResult<{ readonly absolutePath?: string }>>;
  };
  readonly desktopFiles?: {
    canOpen?(): Promise<BridgeRemoteResult<boolean>>;
    open?(request: { readonly path: string; readonly action?: 'open' | 'reveal' }): Promise<BridgeRemoteResult<unknown>>;
  };
}

type ParsedFileAddress =
  | { readonly scope: 'session'; readonly sessionId: string; readonly path: string; readonly hostId?: string }
  | { readonly scope: 'absolute'; readonly path: string };

type SurfaceMountPlan =
  | { readonly kind: 'reveal-current'; readonly sessionId: string }
  | { readonly kind: 'open-session'; readonly sessionId: string }
  | { readonly kind: 'open-workspace'; readonly workspaceId: string }
  | { readonly kind: 'none' };

interface BridgeOptions {
  readonly studioPanelId: string;
  readonly mountTimeoutMs?: number;
  readonly getActiveEmbeddedSessionId?: () => string | null;
  readonly openWindow?: (url: string) => void;
  readonly onFallbackNotice?: (message: string) => void;
}

function isWindowsStylePath(value: string): boolean {
  return /^[A-Za-z]:[/\\]/.test(value) || value.startsWith('\\\\');
}

function isAbsoluteWorkspacePath(filePath: string): boolean {
  return filePath.startsWith('/') || isWindowsStylePath(filePath);
}

function resolveWorkspacePath(cwd: string | undefined, filePath: string): string {
  if (isAbsoluteWorkspacePath(filePath) || !cwd) return filePath;
  const separator = isWindowsStylePath(cwd) && cwd.includes('\\') ? '\\' : '/';
  const base = cwd.replace(/[/\\]+$/, '');
  const relative = filePath.replace(/^(?:\.?[/\\])+/, '');
  return `${base}${separator}${relative}`;
}

function normalizePathForCompare(raw: string | undefined): string {
  if (!raw) return '';
  const slash = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(slash) || slash.startsWith('//') ? slash.toLowerCase() : slash;
}

function isDriveSegment(segment: string | undefined): boolean {
  return segment !== undefined && /^[A-Za-z]:$/.test(segment);
}

function parseHostQuery(address: string, suffixStart: number): string | undefined {
  if (suffixStart === -1 || address[suffixStart] !== '?') return undefined;
  const hash = address.indexOf('#', suffixStart + 1);
  const query = address.slice(suffixStart + 1, hash === -1 ? undefined : hash);
  for (const part of query.split('&')) {
    if (!part.startsWith('host=')) continue;
    const decoded = decodeURIComponent(part.slice(5));
    return decoded.length > 0 ? decoded : undefined;
  }
  return undefined;
}

function parseFileAddress(address: string): ParsedFileAddress | undefined {
  try {
    if (!address.startsWith(FILE_ADDRESS_PREFIX)) return undefined;
    const end = address.search(/[?#]/);
    const body = address.slice(FILE_ADDRESS_PREFIX.length, end === -1 ? undefined : end);
    const [scope, ...rest] = body.split('/');
    if (scope === 'session') {
      const [id, ...segments] = rest;
      if (!id || segments.length === 0) return undefined;
      const hostId = parseHostQuery(address, end);
      return {
        scope: 'session',
        sessionId: decodeURIComponent(id),
        path: segments.map(decodeURIComponent).join('/'),
        ...(hostId === undefined ? {} : { hostId })
      };
    }
    if (scope === 'absolute') {
      const unc = rest[0] === '' && rest.length > 1;
      const segments = (unc ? rest.slice(1) : rest).map(decodeURIComponent);
      if (segments.length === 0 || !segments[0]) return undefined;
      if (unc) return { scope: 'absolute', path: `//${segments.join('/')}` };
      return {
        scope: 'absolute',
        path: isDriveSegment(segments[0]) ? segments.join('/') : `/${segments.join('/')}`
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function extractSessionIdFromAddress(
  address: string,
  knownSessions: Readonly<Record<string, BridgeSessionSummary | undefined>> | undefined
): string | undefined {
  const parsedFile = parseFileAddress(address);
  if (parsedFile?.scope === 'session') return parsedFile.sessionId;
  if (!address.startsWith(RESOURCE_SCHEME)) return undefined;
  const end = address.search(/[?#]/);
  const segments = address
    .slice(RESOURCE_SCHEME.length, end === -1 ? undefined : end)
    .split('/')
    .slice(1);
  if (!knownSessions) return undefined;
  for (const seg of segments) {
    if (!seg) continue;
    try {
      const decoded = decodeURIComponent(seg);
      if (Object.prototype.hasOwnProperty.call(knownSessions, decoded) && knownSessions[decoded]) {
        return decoded;
      }
    } catch {
      // ignore malformed segments
    }
  }
  return undefined;
}

function readActiveEmbeddedSessionFromDom(): string | null {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return null;
  }
  const el = document.querySelector('[data-pixel-studio-session]');
  const sid = el?.getAttribute('data-pixel-studio-session')?.trim();
  return sid || null;
}

function isNoSurfaceError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.includes(NO_SURFACE_ERR_SUBSTRING);
}

function isPrimaryUserSession(
  summary: BridgeSessionSummary | undefined,
  archivedSet: ReadonlySet<string>
): summary is BridgeSessionSummary {
  if (!summary) return false;
  if (archivedSet.has(summary.id)) return false;
  return summary.origin !== 'side' && summary.origin !== 'subagent';
}

function sessionWorkingDirectory(summary: BridgeSessionSummary | undefined): string | undefined {
  const projected = summary?.projectionValues?.workingDirectory;
  return typeof projected === 'string' && projected.length > 0 ? projected : summary?.cwd;
}

function pickBestCandidateSession(
  ids: readonly string[],
  byId: Readonly<Record<string, BridgeSessionSummary | undefined>>,
  archivedSet: ReadonlySet<string>
): string | undefined {
  let bestNonBlank: BridgeSessionSummary | undefined;
  let bestBlank: BridgeSessionSummary | undefined;
  for (const id of ids) {
    const summary = byId[id];
    if (!isPrimaryUserSession(summary, archivedSet)) continue;
    const target = summary.blank ? bestBlank : bestNonBlank;
    const currentTs = summary.updatedAt ?? 0;
    const prevTs = target?.updatedAt ?? -Infinity;
    if (!target || currentTs > prevTs) {
      if (summary.blank) bestBlank = summary;
      else bestNonBlank = summary;
    }
  }
  return bestNonBlank?.id ?? bestBlank?.id;
}

function resolveSurfacePlan(
  ctx: ClientContext,
  originSessionId: string | undefined
): SurfaceMountPlan {
  const sessionsSnap = ctx.get<BridgeSessionsService>('sessions')?.list?.getSnapshot();
  const byId = sessionsSnap?.byId ?? {};
  const allIds = sessionsSnap?.ids ?? Object.keys(byId);
  const wsSnap = ctx.get<BridgeWorkspacesService>('workspaces')?.list?.getSnapshot();
  const archivedSet = new Set<string>(wsSnap?.archivedSessionIds ?? []);
  const originSummary = originSessionId ? byId[originSessionId] : undefined;

  // 1. If the gesture originated in a normal first-class session (desk task or first-class QA),
  // mount that exact session so the user keeps conversational context beside the right sidebar.
  if (originSessionId && isPrimaryUserSession(originSummary, archivedSet)) {
    return { kind: 'open-session', sessionId: originSessionId };
  }

  // 2. For hidden PM (origin === 'side') or address-less calls, prefer reusing an already-selected
  // native mainView session so we never expose hidden PM sessions or clobber user selection.
  const uiSessionCurrent = ctx.get<BridgeUiSessionService>('uiSession')?.adapter?.current?.getSnapshot()?.key;
  if (uiSessionCurrent && isPrimaryUserSession(byId[uiSessionCurrent], archivedSet)) {
    return { kind: 'reveal-current', sessionId: uiSessionCurrent };
  }
  for (const id of allIds) {
    const row = byId[id];
    if (isPrimaryUserSession(row, archivedSet) && (row.retainedBy?.['mainView'] ?? 0) > 0) {
      return { kind: 'reveal-current', sessionId: id };
    }
  }

  // 3. Post-reboot / no active native session: pick the best non-archived session from the matching workspace.
  const workspaces = wsSnap?.items ?? [];
  const originCwd = normalizePathForCompare(sessionWorkingDirectory(originSummary));
  const matchedWorkspace = workspaces.find((ws) => {
    if (originSessionId && ws.sessionIds.includes(originSessionId)) return true;
    if (!originCwd) return false;
    const wsPath = normalizePathForCompare(ws.path);
    return wsPath.length > 0 && (originCwd === wsPath || originCwd.startsWith(`${wsPath}/`));
  });

  if (matchedWorkspace) {
    const wsSession = pickBestCandidateSession(matchedWorkspace.sessionIds, byId, archivedSet);
    if (wsSession) return { kind: 'open-session', sessionId: wsSession };
  }

  // 4. Next, try any workspace's primary session or any known primary session.
  for (const ws of workspaces) {
    const wsSession = pickBestCandidateSession(ws.sessionIds, byId, archivedSet);
    if (wsSession) return { kind: 'open-session', sessionId: wsSession };
  }
  const anyPrimary = pickBestCandidateSession(allIds, byId, archivedSet);
  if (anyPrimary) return { kind: 'open-session', sessionId: anyPrimary };

  // 5. If a workspace exists with zero sessions yet, connect/create a clean blank session via uiWorkspace.
  const workspaceForConnect = matchedWorkspace ?? workspaces[0];
  if (workspaceForConnect && typeof ctx.get<BridgeUiWorkspaceService>('uiWorkspace')?.openWorkspace === 'function') {
    return { kind: 'open-workspace', workspaceId: workspaceForConnect.workspaceId };
  }

  // 6. Last resort: if originSessionId exists in session list (standalone with zero workspaces), mount it.
  if (originSessionId && byId[originSessionId]) {
    return { kind: 'open-session', sessionId: originSessionId };
  }

  return { kind: 'none' };
}

function isSafeHttpUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.trim().length === 0) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

async function openLocalFileFallback(
  ctx: ClientContext,
  address: string,
  signal: AbortSignal
): Promise<boolean> {
  const parsed = parseFileAddress(address);
  if (!parsed) return false;
  // Never bypass remote execution host boundaries with local OS open.
  if (parsed.scope === 'session' && parsed.hostId !== undefined) return false;

  const remote = ctx.get<BridgeRemoteService>('remote');
  if (!remote?.desktopFiles?.open) return false;

  let targetPath = parsed.path;
  if (parsed.scope === 'session') {
    const summary = ctx.get<BridgeSessionsService>('sessions')?.list?.getSnapshot().byId[parsed.sessionId];
    targetPath = resolveWorkspacePath(sessionWorkingDirectory(summary), parsed.path);
    // Preserve Host path & permission validation via workspaceFiles.stat before opening locally.
    if (typeof remote.workspaceFiles?.stat === 'function') {
      try {
        const statRes = await remote.workspaceFiles.stat(parsed.sessionId, { path: targetPath }, signal);
        if (signal.aborted || !statRes?.ok || !statRes.value?.absolutePath) {
          return false;
        }
        targetPath = statRes.value.absolutePath;
      } catch {
        return false;
      }
    }
  }

  if (typeof remote.desktopFiles.canOpen === 'function') {
    try {
      const can = await remote.desktopFiles.canOpen();
      if (signal.aborted || !can?.ok || can.value !== true) {
        return false;
      }
    } catch {
      return false;
    }
  }

  try {
    const res = await remote.desktopFiles.open({ path: targetPath });
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

async function waitForMountedAndExecute(
  sidebarRight: SidebarRightLike,
  preferredSessionId: string | undefined,
  execute: (mountedSessionId: string) => void,
  timeoutMs: number,
  signal: AbortSignal
): Promise<boolean> {
  if (signal.aborted) return false;

  const waitController = new AbortController();
  const onParentAbort = () => waitController.abort();
  signal.addEventListener('abort', onParentAbort, { once: true });
  const deadlineTimer = setTimeout(() => waitController.abort(), timeoutMs);
  const waitSignal = waitController.signal;

  let releaseHold: (() => void) | undefined;

  try {
    if (preferredSessionId && typeof sidebarRight.retain === 'function') {
      try {
        releaseHold = await sidebarRight.retain(preferredSessionId, waitSignal);
      } catch {
        // Mounting may still succeed via the active UI session even if retain rejects or times out.
      }
      if (waitSignal.aborted) return false;
    }

    const attempt = (): 'done' | 'retry' => {
      const mountedId = sidebarRight.mounted?.getSnapshot();
      if (!mountedId) return 'retry';
      try {
        execute(mountedId);
        return 'done';
      } catch (err: unknown) {
        if (isNoSurfaceError(err)) return 'retry';
        throw err;
      }
    };

    if (attempt() === 'done') return true;

    return await new Promise<boolean>((resolve, reject) => {
      let settled = false;
      let unsubscribe: (() => void) | undefined;
      let pollTimer: ReturnType<typeof setInterval> | undefined;

      const finish = (ok: boolean, fatalError?: unknown) => {
        if (settled) return;
        settled = true;
        unsubscribe?.();
        if (pollTimer !== undefined) clearInterval(pollTimer);
        waitSignal.removeEventListener('abort', onWaitAbort);
        if (fatalError !== undefined) reject(fatalError);
        else resolve(ok);
      };

      const onWaitAbort = () => finish(false);

      const check = () => {
        if (settled || waitSignal.aborted) {
          finish(false);
          return;
        }
        try {
          if (attempt() === 'done') {
            finish(true);
          }
        } catch (err: unknown) {
          finish(false, err);
        }
      };

      waitSignal.addEventListener('abort', onWaitAbort, { once: true });
      if (typeof sidebarRight.mounted?.subscribe === 'function') {
        unsubscribe = sidebarRight.mounted.subscribe(check);
      }
      pollTimer = setInterval(check, MOUNT_POLL_INTERVAL_MS);
      check();
    });
  } finally {
    clearTimeout(deadlineTimer);
    signal.removeEventListener('abort', onParentAbort);
    releaseHold?.();
  }
}

export function installStudioSidebarRightBridge(
  ctx: ClientContext,
  options: BridgeOptions
): () => void {
  const sidebarRight = ctx.get<SidebarRightLike>('sidebarRight');
  if (!sidebarRight) {
    return () => undefined;
  }

  const studioPanelId = options.studioPanelId;
  const mountTimeoutMs = options.mountTimeoutMs ?? DEFAULT_MOUNT_TIMEOUT_MS;
  const getEmbeddedSessionId = options.getActiveEmbeddedSessionId ?? readActiveEmbeddedSessionFromDom;
  const openExternalWindow =
    options.openWindow ??
    ((url: string) => {
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    });

  const ownDescOpenResource = Object.getOwnPropertyDescriptor(sidebarRight, 'openResource');
  const ownDescOpenTab = Object.getOwnPropertyDescriptor(sidebarRight, 'openTab');
  const ownDescOpenContent = Object.getOwnPropertyDescriptor(sidebarRight, 'openContent');
  const ownDescOpenResourceIn = Object.getOwnPropertyDescriptor(sidebarRight, 'openResourceIn');
  const ownDescOpenTabIn = Object.getOwnPropertyDescriptor(sidebarRight, 'openTabIn');

  const origOpenResource = sidebarRight.openResource.bind(sidebarRight);
  const origOpenTab = sidebarRight.openTab.bind(sidebarRight);
  const origOpenContent = sidebarRight.openContent.bind(sidebarRight);
  const origOpenResourceIn =
    typeof sidebarRight.openResourceIn === 'function'
      ? sidebarRight.openResourceIn.bind(sidebarRight)
      : undefined;
  const origOpenTabIn =
    typeof sidebarRight.openTabIn === 'function' ? sidebarRight.openTabIn.bind(sidebarRight) : undefined;

  let disposed = false;
  let inFlight: AbortController | null = null;

  const isStudioUnmountedSurface = (): boolean => {
    if (disposed) return false;
    const layout = ctx.get<BridgeLayoutService>('layout');
    const activePanelId = layout?.panelInfo?.getSnapshot().activePanelId ?? null;
    if (activePanelId !== studioPanelId) return false;
    const mounted = sidebarRight.mounted?.getSnapshot();
    return mounted === undefined || mounted === null;
  };

  const runWithSurfaceRecovery = (
    originSessionId: string | undefined,
    executeOnMounted: (mountedSessionId: string) => void,
    fallback?: (signal: AbortSignal) => Promise<boolean>
  ): void => {
    inFlight?.abort();
    const controller = new AbortController();
    inFlight = controller;
    const { signal } = controller;

    void (async () => {
      try {
        const sessions = ctx.get<BridgeSessionsService>('sessions');
        const resolvedOrigin = originSessionId ?? getEmbeddedSessionId() ?? undefined;
        if (
          resolvedOrigin &&
          sessions &&
          !sessions.list?.getSnapshot().byId[resolvedOrigin] &&
          typeof sessions.refresh === 'function'
        ) {
          await sessions.refresh().catch(() => undefined);
          if (signal.aborted) return;
        }

        const plan = resolveSurfacePlan(ctx, resolvedOrigin);
        const layout = ctx.get<BridgeLayoutService>('layout');
        const uiWorkspace = ctx.get<BridgeUiWorkspaceService>('uiWorkspace');
        let preferredSessionId: string | undefined;
        let mountTriggered = false;

        if (plan.kind === 'reveal-current' && layout) {
          preferredSessionId = plan.sessionId;
          layout.selectPanel(null);
          mountTriggered = true;
        } else if (plan.kind === 'open-session' && uiWorkspace) {
          preferredSessionId = plan.sessionId;
          uiWorkspace.openSession(plan.sessionId);
          mountTriggered = true;
        } else if (plan.kind === 'open-workspace' && uiWorkspace?.openWorkspace) {
          await uiWorkspace.openWorkspace(plan.workspaceId);
          if (signal.aborted) return;
          mountTriggered = true;
        }

        if (mountTriggered) {
          const opened = await waitForMountedAndExecute(
            sidebarRight,
            preferredSessionId,
            executeOnMounted,
            mountTimeoutMs,
            signal
          );
          if (opened || signal.aborted) return;
        }

        if (fallback) {
          const ok = await fallback(signal);
          if (ok || signal.aborted) return;
        }

        options.onFallbackNotice?.('当前无法挂载右侧栏预览，且系统默认打开不可用');
      } catch (err: unknown) {
        if (!signal.aborted) {
          const msg = err instanceof Error ? err.message : String(err);
          options.onFallbackNotice?.(`无法打开目标资源：${msg}`);
        }
      } finally {
        if (inFlight === controller) {
          inFlight = null;
        }
      }
    })();
  };

  const wrappedOpenResource: SidebarRightLike['openResource'] = (address, openOptions) => {
    if (!isStudioUnmountedSurface()) {
      origOpenResource(address, openOptions);
      return;
    }
    if (typeof address !== 'string' || !address.startsWith(RESOURCE_SCHEME)) {
      origOpenResource(address, openOptions);
      return;
    }
    const known = ctx.get<BridgeSessionsService>('sessions')?.list?.getSnapshot().byId;
    const originSessionId = extractSessionIdFromAddress(address, known);
    runWithSurfaceRecovery(
      originSessionId,
      () => origOpenResource(address, openOptions),
      (signal) => openLocalFileFallback(ctx, address, signal)
    );
  };

  const wrappedOpenTab: SidebarRightLike['openTab'] = (kind, openOptions) => {
    if (!isStudioUnmountedSurface()) {
      origOpenTab(kind, openOptions);
      return;
    }
    const params = openOptions?.['params'] as Record<string, unknown> | undefined;
    const paramSessionId = typeof params?.['sessionId'] === 'string' ? params['sessionId'] : undefined;
    const browserUrl = kind === 'browser' ? params?.['url'] : undefined;
    runWithSurfaceRecovery(
      paramSessionId,
      () => origOpenTab(kind, openOptions),
      async () => {
        if (kind === 'browser' && isSafeHttpUrl(browserUrl)) {
          openExternalWindow(browserUrl);
          return true;
        }
        return false;
      }
    );
  };

  const wrappedOpenContent: SidebarRightLike['openContent'] = (kind, content, openOptions) => {
    if (!isStudioUnmountedSurface()) {
      origOpenContent(kind, content, openOptions);
      return;
    }
    runWithSurfaceRecovery(undefined, () => origOpenContent(kind, content, openOptions));
  };

  const wrappedOpenResourceIn: SidebarRightLike['openResourceIn'] = origOpenResourceIn
    ? (sessionId, address, openOptions) => {
        if (!isStudioUnmountedSurface()) {
          origOpenResourceIn(sessionId, address, openOptions);
          return;
        }
        if (typeof address !== 'string' || !address.startsWith(RESOURCE_SCHEME)) {
          origOpenResourceIn(sessionId, address, openOptions);
          return;
        }
        runWithSurfaceRecovery(
          sessionId,
          () => origOpenResource(address, openOptions),
          (signal) => openLocalFileFallback(ctx, address, signal)
        );
      }
    : undefined;

  const wrappedOpenTabIn: SidebarRightLike['openTabIn'] = origOpenTabIn
    ? (sessionId, kind, openOptions) => {
        if (!isStudioUnmountedSurface()) {
          return origOpenTabIn(sessionId, kind, openOptions);
        }
        const params = openOptions?.['params'] as Record<string, unknown> | undefined;
        const browserUrl = kind === 'browser' ? params?.['url'] : undefined;
        runWithSurfaceRecovery(
          sessionId,
          () => origOpenTab(kind, openOptions),
          async () => {
            if (kind === 'browser' && isSafeHttpUrl(browserUrl)) {
              openExternalWindow(browserUrl);
              return true;
            }
            return false;
          }
        );
        return undefined;
      }
    : undefined;

  sidebarRight.openResource = wrappedOpenResource;
  sidebarRight.openTab = wrappedOpenTab;
  sidebarRight.openContent = wrappedOpenContent;
  if (wrappedOpenResourceIn) {
    sidebarRight.openResourceIn = wrappedOpenResourceIn;
  }
  if (wrappedOpenTabIn) {
    sidebarRight.openTabIn = wrappedOpenTabIn;
  }

  const restoreMethod = (
    key: 'openResource' | 'openTab' | 'openContent' | 'openResourceIn' | 'openTabIn',
    wrapped: unknown,
    ownDesc: PropertyDescriptor | undefined
  ) => {
    const record = sidebarRight as unknown as Record<string, unknown>;
    if (record[key] !== wrapped) return;
    if (ownDesc) {
      Object.defineProperty(sidebarRight, key, ownDesc);
    } else {
      delete record[key];
    }
  };

  return () => {
    disposed = true;
    inFlight?.abort();
    inFlight = null;
    restoreMethod('openResource', wrappedOpenResource, ownDescOpenResource);
    restoreMethod('openTab', wrappedOpenTab, ownDescOpenTab);
    restoreMethod('openContent', wrappedOpenContent, ownDescOpenContent);
    if (wrappedOpenResourceIn) {
      restoreMethod('openResourceIn', wrappedOpenResourceIn, ownDescOpenResourceIn);
    }
    if (wrappedOpenTabIn) {
      restoreMethod('openTabIn', wrappedOpenTabIn, ownDescOpenTabIn);
    }
  };
}
