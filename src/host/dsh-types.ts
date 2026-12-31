import type { IncomingMessage, ServerResponse } from 'node:http';

interface HostWorkspaceEntity {
  readonly id: string;
  readonly defaultEnvironmentId: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly sessionIds: readonly string[];
}

interface HostEnvironmentStore {
  mainDirectory(id: string): string;
}

export interface WorkspaceRegistryService {
  readonly environments: HostEnvironmentStore;
  list(): HostWorkspaceEntity[];
  get(id: string): HostWorkspaceEntity | undefined;
  resolveBySession(sessionId: string): HostWorkspaceEntity | undefined;
  archiveSession(sessionId: string, options?: { readonly stopActivity?: boolean }): Promise<void>;
  unarchiveSession(sessionId: string): Promise<void>;
}

export interface HostSessionSummary {
  readonly sessionId?: string;
  readonly id?: string;
  readonly title?: string;
  readonly displayTitle?: string;
  readonly projections?: {
    readonly kind?: string;
    readonly asOfSeq?: number;
    readonly values?: Readonly<Record<string, unknown>>;
  };
  readonly running?: boolean;
  readonly cwd?: string;
  readonly updatedAt?: number;
  readonly createdAt?: number;
  readonly archived?: boolean;
  readonly pinned?: boolean;
  readonly blank?: boolean;
  readonly parentSession?: string;
  readonly parentSessionId?: string;
  readonly origin?: string;
}

interface HostSessionActivityItem {
  readonly id: string;
  readonly label?: string;
}

export interface HostSessionActivity {
  readonly kind: string;
  readonly items?: readonly HostSessionActivityItem[];
}

export interface HostSessionActivityRequest {
  readonly sessionId: string;
}

export type HostPromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image';
      readonly mediaType: string;
      readonly data: string;
      readonly name?: string;
    }
  | { readonly type: 'file'; readonly receiptId: string };

export interface HostImageAttachmentRef {
  readonly attachmentId: string;
  readonly mediaType: string;
  readonly bytes?: number;
  readonly width?: number;
  readonly height?: number;
  readonly name?: string;
}

export interface HostFileAttachmentRef {
  readonly attachmentId: string;
  readonly name: string;
  readonly bytes?: number;
}

export interface HostAttachmentsService {
  readImage?(
    ref: HostImageAttachmentRef,
    signal?: AbortSignal
  ): Promise<{ readonly ref?: HostImageAttachmentRef; readonly data: Uint8Array }>;
  readFileStream?(ref: HostFileAttachmentRef, signal?: AbortSignal): AsyncIterable<Uint8Array>;
  imageHostPath?(ref: HostImageAttachmentRef): string | undefined;
  fileHostPath?(ref: HostFileAttachmentRef): string | undefined;
}

export interface HostFileUploadsService {
  uploadStream?(request: {
    readonly sessionId: string;
    readonly data: AsyncIterable<Uint8Array>;
    readonly signal?: AbortSignal;
    readonly name?: string;
  }): Promise<{ readonly receiptId: string; readonly file?: HostFileAttachmentRef }>;
}

export interface HostSessionControllerService {
  list(
    request: Record<string, never>,
    signal: AbortSignal
  ): Promise<
    | { readonly items?: readonly HostSessionSummary[]; readonly sessions?: readonly HostSessionSummary[] }
    | readonly HostSessionSummary[]
  >;
  create(request: {
    readonly workspaceId?: string;
    readonly cwd?: string;
    readonly agentPreset?: string;
  }): Promise<{ readonly sessionId: string }>;
  prompt(
    request: {
      readonly requestId: string;
      readonly sessionId: string;
      readonly content: readonly HostPromptContentPart[];
      readonly mode: 'queue' | 'steer';
    },
    signal: AbortSignal
  ): Promise<unknown>;
  rename(request: { readonly sessionId: string; readonly title: string }): Promise<unknown>;
  /** Cancel one active Agent turn without dropping its pending inbox. */
  cancel?(request: { readonly sessionId: string }): { readonly accepted: true } | Promise<unknown>;
  /** Read passive Session state (running / pending queue / pending input) without resuming an Agent. */
  state?(request: { readonly sessionId: string }, signal: AbortSignal): Promise<HostSessionState>;
  /** Mutate one still-pending queue occurrence (e.g. drop a queued prompt so a stop holds). */
  updateQueue?(request: {
    readonly sessionId: string;
    readonly itemId: string;
    readonly action: { readonly kind: 'remove' };
  }): Promise<unknown>;
  selectModel?(request: {
    readonly sessionId: string;
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
  }): Promise<unknown>;
  resolveAgent?(sessionId: string): Promise<
    | { readonly agent: HostAgent }
    | { readonly error: { readonly message?: string; readonly code?: string } }
  >;
}

interface HostSessionQueuedItem {
  readonly id: string;
  readonly placement: 'queued' | 'steering' | 'context';
}

export interface HostSessionState {
  readonly active: boolean;
  readonly running: boolean;
  readonly queue: readonly HostSessionQueuedItem[] | null;
  readonly pendingInput: readonly string[];
}

export interface HostSessionEvent {
  readonly type: string;
  readonly seq?: number;
  readonly time?: number;
  readonly data?: Record<string, unknown>;
}

export interface HostSession {
  readonly id: string;
  /** Next event sequence (the current log length), when exposed by the Host session. */
  readonly seq?: number;
  readonly header?: {
    readonly id: string;
    readonly cwd?: string;
    readonly parentSession?: string;
    readonly origin?: string;
  };
  readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly HostSessionEvent[]>;
  snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): readonly HostSessionEvent[];
}

export interface HostSessionsService {
  get(id: string): HostSession | undefined;
  list(): HostSession[];
  flush?(session: HostSession): Promise<boolean>;
}

export interface HostSessionReadState {
  readonly sessionId: string;
  readonly completedTurn: number;
  readonly failed: boolean;
  readonly readTurn: number;
  readonly manualUnread: boolean;
}

type HostSessionReadFrame =
  | { readonly type: 'baseline'; readonly items: readonly HostSessionReadState[] }
  | { readonly type: 'changed'; readonly state: HostSessionReadState };

export interface HostSessionStatusService {
  /** Host-owned shared reading records behind DSH's `sessionStatus` Remote. */
  mark(
    sessionId: string,
    action:
      | { readonly type: 'read'; readonly throughTurn: number }
      | { readonly type: 'unread' }
      | { readonly type: 'acknowledge'; readonly throughTurn: number }
  ): Promise<void>;
  /** Follow accessible reading records; every connection starts with a complete baseline. */
  follow?(signal: AbortSignal): AsyncIterable<HostSessionReadFrame>;
}

interface HostWorkspaceBaseline {
  readonly archivedSessionIds?: readonly string[];
  readonly pinnedSessionIds?: readonly string[];
}

type HostWorkspaceFollowFrame =
  | { readonly type: 'baseline'; readonly value?: HostWorkspaceBaseline }
  | { readonly type: 'replace'; readonly value?: HostWorkspaceBaseline }
  | { readonly type: 'archived'; readonly archivedSessionIds?: readonly string[] }
  | { readonly type: 'pinned'; readonly pinnedSessionIds?: readonly string[] }
  | { readonly type: string };

export interface HostWorkspaceControllerService {
  /** Follow durable workspace state including authoritative archivedSessionIds & pinnedSessionIds. */
  follow?(signal: AbortSignal): AsyncIterable<HostWorkspaceFollowFrame>;
}

interface HostAgentFollowupMessage {
  readonly id: string;
  readonly role: 'user';
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly source: Readonly<Record<string, unknown>> & { readonly kind: string };
}

interface HostAgent {
  readonly id: string;
  readonly session?: HostSession;
  readonly status?: string;
  readonly ctx?: HostContext;
  readonly inbox?: {
    readonly nextTurn?: readonly unknown[];
    readonly nextStep?: readonly unknown[];
  };
  readonly options?: {
    readonly provider?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
  };
  followup?(message: HostAgentFollowupMessage): void;
  readonly model?: {
    current?(): { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string } | undefined;
    select?(selection: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }): void;
  };
}

export interface HostSubagentRunInfo {
  readonly runId?: string;
  readonly provider?: string;
  readonly parentSessionId?: string;
  readonly parentId?: string;
  readonly id?: string;
  readonly childId?: string;
  readonly local?: boolean;
}

export interface HostSubagentRunEndInfo extends HostSubagentRunInfo {
  readonly stopReason?: string;
  readonly lastAssistantMessage?: readonly unknown[];
}

interface HostSubagentDescendantEntry {
  readonly kind: 'child' | 'diagnostic';
  readonly id: string;
  readonly parentId: string;
  readonly depth: number;
  readonly activity?: 'running' | 'inactive';
  readonly mode?: 'one-shot' | 'external' | 'continuable';
  readonly label?: string;
  readonly name?: string;
  readonly reason?: string;
}

export interface HostSubagentsService {
  rootOf?(caller: HostAgent): HostAgent;
  capacityOf?(caller: HostAgent): { readonly running: number; readonly limit: number };
  listDescendants?(rootSessionId: string, signal?: AbortSignal): Promise<readonly HostSubagentDescendantEntry[]>;
  /** Interrupt one live child's current execution under an exact live ancestor Agent. */
  interrupt?(
    targetSessionId: string,
    authority: { readonly kind: 'user' } | { readonly kind: 'ancestor'; readonly agent: HostAgent }
  ): void;
}

export interface HostJobView {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly description?: string;
  readonly owner?: string;
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed';
  readonly attached?: true;
  readonly detail?: string;
  readonly exitCode?: number;
  readonly startedAt: number;
  readonly finishedAt?: number;
}

export type HostJobEvent =
  | {
      readonly type: 'registered' | 'progress' | 'stopping' | 'detached' | 'removed';
      readonly job: HostJobView;
    }
  | {
      readonly type: 'settled';
      readonly job: HostJobView;
      readonly cause?: 'producer' | 'kill' | 'teardown';
      readonly awaited?: boolean;
    }
  | {
      readonly type: 'output';
      readonly id: string;
      readonly owner?: string;
      readonly total: number;
    };

export interface HostJobsService {
  readonly events?: {
    subscribe(
      filter: { readonly owner: string } | { readonly owners: 'all' | 'scope' },
      listener: (event: HostJobEvent) => void
    ): () => void;
  };
  list?(caller?: string): readonly HostJobView[];
  /** Request cancellation of a job owned by `caller` (the owner session id). */
  kill?(id: string, caller?: string, reason?: string): 'requested' | 'already-finished';
}

export interface HostAgentsService {
  get(id: string): HostAgent | undefined;
  list(): HostAgent[];
  currentInitiator?(): HostAgent | undefined;
  create(options?: {
    readonly sessionId?: string;
    readonly agentOptions?: {
      readonly provider?: string;
      readonly model?: string;
      readonly reasoningEffort?: string;
    };
    readonly meta?: {
      readonly cwd?: string;
      readonly origin?: 'subagent' | 'side' | 'rewind';
      readonly parentSession?: string;
      readonly agentPreset?: string;
    };
    readonly setup?: (agentCtx: HostContext, agent: HostAgent) => void;
  }): Promise<{ readonly agent: HostAgent; dispose(): Promise<void> }>;
  resume?(options: {
    readonly resumeSessionId: string;
    readonly agentOptions?: {
      readonly provider?: string;
      readonly model?: string;
      readonly reasoningEffort?: string;
    };
    readonly setup?: (agentCtx: HostContext, agent: HostAgent) => void;
  }): Promise<{ readonly agent: HostAgent; dispose(): Promise<void> }>;
}

export interface HostSystemPromptService {
  section(section: {
    readonly name: string;
    readonly order: number;
    readonly text: string | (() => string);
    readonly interpolate?: boolean;
    readonly complete?: boolean;
  }): () => void;
}

export interface HostSessionQueryService {
  readTitleSnapshots(
    sessionIds: readonly string[],
    signal?: AbortSignal
  ): Promise<
    readonly {
      readonly sessionId?: string;
      readonly title?: { readonly title?: string } | null;
      readonly header?: {
        readonly id?: string;
        readonly origin?: string;
        readonly parentSession?: string;
      };
    }[]
  >;
  readSession?(sessionId: string): Promise<
    | {
        readonly events?: readonly HostSessionEvent[];
      }
    | undefined
  >;
}

interface HostWorktreeSessionState {
  readonly editable?: boolean;
  readonly created?: {
    readonly path: string;
    readonly branch: string;
    readonly baseCommit?: string;
    readonly repositoryRoot?: string;
  } | null;
  readonly entered?: {
    readonly path: string;
    readonly branch: string;
    readonly repositoryRoot?: string;
  } | null;
  readonly request?: {
    readonly from: string | null;
    readonly name: string | null;
  } | null;
  readonly creation?: {
    readonly phase?: string;
    readonly branch?: string;
  } | null;
  readonly failure?: {
    readonly branch?: string;
    readonly phase?: string;
    readonly message?: string;
  } | null;
  readonly waiting?: 'creation' | 'restoration' | null;
}

export interface HostSessionProjectionsService {
  getProjections?(
    session: HostSession,
    keys: readonly string[]
  ):
    | {
        readonly values?: Record<string, unknown>;
      }
    | {
        readonly error: unknown;
      };
  onChanged?(
    listener: (session: HostSession, key: string, value: unknown, seq: number) => void
  ): () => void;
}

export interface HostWorkingDirectoryService {
  get?(session: HostSession): string | undefined;
  set?(agent: HostAgent, path: string, signal?: AbortSignal): Promise<string>;
}

export interface HostWorktreesService {
  sessionState(session: HostSession): HostWorktreeSessionState | undefined;
  request(session: HostSession, from: string | null, name: string | null, signal: AbortSignal): Promise<void>;
  create(
    agent: HostAgent,
    request?: { readonly name?: string; readonly from?: string },
    signal?: AbortSignal
  ): Promise<{
    readonly path: string;
    readonly branch: string;
    readonly baseCommit?: string;
    readonly repositoryRoot: string;
  }>;
  enter(
    agent: HostAgent,
    request: { readonly name: string },
    signal?: AbortSignal
  ): Promise<{ readonly path: string; readonly branch: string }>;
  exit(agent: HostAgent, signal?: AbortSignal): Promise<unknown>;
}

export interface HostTokenMeterService {
  contextPressure(session: HostSession): {
    readonly pressureTokens?: number;
    readonly contextWindow?: number;
  };
}

interface HostModelSelection {
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
}

export interface HostAgentDefaultModelService {
  currentSelection(): HostModelSelection | undefined;
}

interface HostLlmStreamChunk {
  readonly type?: string;
  readonly text?: string;
  readonly delta?: string;
  readonly content?: string;
}

export interface HostAuxiliaryRoute {
  readonly provider: string;
  readonly model: string;
}

interface HostAuxiliarySelection {
  readonly route: HostAuxiliaryRoute;
  readonly requestedEffort?: string;
  readonly configure?: (controls: Record<string, unknown>, info: unknown) => Record<string, unknown>;
}

export interface HostAuxiliarySlot {
  resolve(
    primary?: HostAuxiliaryRoute | (() => Promise<HostAuxiliaryRoute | undefined>),
    signal?: AbortSignal
  ): Promise<HostAuxiliarySelection>;
}

export interface HostAuxiliaryModelService {
  readonly constructor?: {
    bindSlot?(
      ctx: HostContext,
      task: {
        readonly id: string;
        readonly defaultModel: 'auxiliary' | 'primary';
        readonly defaultEffort: 'lowest' | 'inherit';
        readonly label: Readonly<Record<string, string>>;
      },
      page?: 'bundle' | 'builtin'
    ): HostAuxiliarySlot;
  };
}

export interface HostLlmService {
  listProviders?(): readonly { readonly id: string; readonly name: string }[];
  listModels?(provider: string): Promise<readonly { readonly id: string; readonly name: string }[]>;
  isModelInCatalog?(provider: string, model: string): Promise<boolean>;
  resolveCallConfig?(selection: {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
  }): Promise<unknown>;
  resolveModelInfo?(
    provider: string,
    model: string
  ): Promise<{
    readonly provider: string;
    readonly id: string;
    readonly name?: string;
    readonly reasoning?: {
      readonly efforts: readonly { readonly id: string; readonly name?: string }[];
      readonly defaultEffort?: string;
    };
  }>;
  prepareCall?(
    request: { readonly provider: string; readonly model: string; readonly maxTokens?: number },
    signal?: AbortSignal,
    configure?: (controls: Record<string, unknown>, info: unknown) => Record<string, unknown>
  ): Promise<{
    readonly config: Record<string, unknown>;
    stream(options: Record<string, unknown>): AsyncIterable<HostLlmStreamChunk>;
  }>;
  stream(options: {
    readonly provider: string;
    readonly model: string;
    readonly system?: string;
    readonly messages: readonly {
      readonly role: 'user' | 'assistant';
      readonly content: readonly { readonly type: 'text'; readonly text: string }[];
    }[];
    readonly temperature?: number;
    readonly maxTokens?: number;
    readonly signal?: AbortSignal;
  }): AsyncIterable<HostLlmStreamChunk>;
}

export interface HostWebServerService {
  register(route: {
    readonly kind: 'exact' | 'prefix';
    readonly path: string;
    readonly auth?: 'anonymous' | 'required' | 'deny';
    readonly handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
  }): () => void;
}

interface HostToolExecution {
  readonly name: string;
  readonly arguments?: unknown;
  readonly agent?: { readonly id?: string };
  readonly callId?: string;
}

interface HostToolGuardDenial {
  readonly reason: string;
  readonly info?: {
    readonly name: string;
    readonly code: string;
    readonly reason?: string;
  };
}

interface HostToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: Record<string, unknown>;
    render(args: unknown, value: unknown): { readonly type: 'text'; readonly text: string }[];
  };
  isConcurrencySafe?(args: unknown): boolean;
  execute(args: Record<string, unknown>, context?: unknown): Promise<unknown>;
}

export interface HostToolsService {
  register(tool: HostToolDefinition): () => void;
  restrict?(filter: {
    readonly allow?: readonly string[];
    readonly deny?: readonly string[];
  }): () => void;
  guard?(fn: (execution: Readonly<HostToolExecution>) => string | HostToolGuardDenial | undefined): () => void;
}

export interface HostProfileContextService {
  readonly runtimeVersion?: string;
}

export interface HostDesktopFilesService {
  canOpen?(): boolean;
  open(
    request: { readonly path: string; readonly action?: 'open' | 'reveal'; readonly application?: string },
    signal: AbortSignal
  ): Promise<{ readonly opened: boolean }>;
}

export interface HostContext {
  get<T = unknown>(name: string): T | undefined;
  on(event: string, listener: (...args: unknown[]) => unknown): () => void;
  effect(callback: () => void | (() => void), label?: string): () => void;
}
