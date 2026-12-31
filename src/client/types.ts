import type { PmHistorySegment, PmMessageEnvelope } from '../contracts/office-panel.schema.js';

export interface ReactElementLike {
  readonly type: unknown;
  readonly props: Record<string, unknown>;
}

type ReactNodeLike =
  | ReactElementLike
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly ReactNodeLike[];

interface ReactRefObject<T> {
  current: T;
}

export interface ReactRuntime {
  createElement<P extends object>(
    type: (props: P) => ReactNodeLike,
    props: P,
    ...children: ReactNodeLike[]
  ): ReactElementLike;
  createElement(
    type: unknown,
    props?: Record<string, unknown> | null,
    ...children: ReactNodeLike[]
  ): ReactElementLike;
  Fragment: unknown;
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void];
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  useRef<T>(initial: null): ReactRefObject<T | null>;
  useRef<T>(initial: T): ReactRefObject<T>;
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T;
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T;
  memo?<P extends object>(
    component: (props: P) => ReactNodeLike,
    areEqual?: (previous: P, next: P) => boolean
  ): (props: P) => ReactNodeLike;
}

export interface ClientLayoutService {
  readonly panelInfo?: {
    getSnapshot(): { readonly activePanelId: string | null };
  };
  selectPanel(panelId: string | null): void;
  toggleSidebar?(): void;
}

export interface ClientUiWorkspaceService {
  openSession(sessionId: string): void;
  archiveSession?(sessionId: string, options?: { readonly stopActivity?: boolean }): Promise<void>;
}

export interface ClientSessionReference {
  readonly sessionId: string;
  readonly ready: Promise<unknown>;
  release(): void;
}

export interface ClientSessionsService {
  readonly list: {
    getSnapshot(): ClientSessionListState;
  };
  refresh(): Promise<void>;
  retain(
    target: string,
    options: {
      readonly source: string;
      readonly connection?: boolean;
      readonly facets?: Readonly<Partial<Record<string, true>>>;
    }
  ): ClientSessionReference;
}

interface ClientSlotsService {
  inject(key: string, callback: () => () => void): () => void;
  register(
    options: {
      readonly name: string;
      readonly id?: string;
      readonly key?: string;
      readonly order?: number;
      readonly label?: string | (() => string);
      readonly children?: Record<string, { readonly kind: 'single' | 'list' | 'keyed'; readonly scope: 'root' | 'session' | 'session-maybe' }>;
    },
    component: (props: Record<string, unknown>) => ReactNodeLike
  ): () => void;
}

export interface ClientContext {
  get<T = unknown>(name: string): T | undefined;
  readonly slots: ClientSlotsService;
  effect(callback: () => void | (() => void), label?: string): () => void;
}

interface ClientWorkspaceView {
  readonly workspaceId: string;
  readonly path: string;
  readonly title: string;
  readonly sessionIds: readonly string[];
}

export interface ClientWorkspaceSnapshot {
  readonly items: readonly ClientWorkspaceView[];
  readonly archivedSessionIds: readonly string[];
  readonly pinnedSessionIds?: readonly string[];
  readonly phase: 'pending' | 'ready';
}

interface ClientSessionSummary {
  readonly id: string;
  readonly title?: string;
  readonly displayTitle: string;
  readonly cwd?: string;
  readonly parentId?: string;
  readonly origin?: 'subagent' | 'side' | 'rewind';
  readonly running: boolean;
  readonly blank: boolean;
  readonly updatedAt: number;
}

export interface ClientSessionListState {
  readonly ids: readonly string[];
  readonly byId: Readonly<Record<string, ClientSessionSummary>>;
  readonly phase: 'pending' | 'ready';
}

interface ClientSessionStatusEntry {
  readonly running: boolean | undefined;
  readonly pendingInteraction: unknown;
  readonly completionUnread: boolean;
  readonly completionFailed: boolean;
}

export type ClientSessionStatusSnapshot = ReadonlyMap<string, ClientSessionStatusEntry>;

/** DSH's shared reading-record service; marks the same unread state used by native session lists. */
export interface ClientSessionStatusService {
  mark(sessionId: string, unread: boolean): Promise<void>;
  readonly readingReady?: { getSnapshot(): boolean };
}

interface SlotStandardProps {
  readonly usePanelInfo?: <T>(selector: (info: { readonly activePanelId: string | null }) => T) => T;
  readonly useWorkspaces?: <T>(
    selector: (snap: ClientWorkspaceSnapshot) => T,
    isEqual?: (a: T, b: T) => boolean
  ) => T;
  readonly useSessions?: <T>(
    selector: (snap: ClientSessionListState) => T,
    isEqual?: (a: T, b: T) => boolean
  ) => T;
  readonly useSessionStatus?: <T>(
    selector: (snap: ClientSessionStatusSnapshot) => T,
    isEqual?: (a: T, b: T) => boolean
  ) => T;
  readonly useTheme?: <T = unknown>(selector?: (snap: unknown) => T) => T;
}

export interface SidebarActionSlotProps extends SlotStandardProps {
  readonly wide?: boolean;
  readonly children?: ReactNodeLike;
}

export type SessionProviderComponent = (props: {
  readonly session: ClientSessionReference;
  readonly children?: ReactNodeLike;
}) => ReactNodeLike;

export type RenderSlotFn = (
  slotName: string,
  ownerProps: Record<string, unknown>,
  options?: Record<string, unknown>
) => ReactNodeLike;

type RenderFactorySlotFn = (
  factoryName: string,
  input: Record<string, unknown>,
  options?: Record<string, unknown>
) => ReactNodeLike;

export interface MainPanelSlotProps extends SlotStandardProps {
  readonly SessionProvider?: SessionProviderComponent;
  readonly renderSlot?: RenderSlotFn;
}

export type EmbeddedConversationRole = 'pm' | 'qa' | 'desk';

interface EmbeddedNativeCapabilities {
  readonly hideTurnNavigator?: boolean;
  readonly hideAutoFeedbackNotices?: boolean;
  readonly suppressStaleRetry?: boolean;
}

export interface EmbeddedConversationSlotProps {
  readonly sessionId: string;
  readonly headline?: string;
  readonly role?: EmbeddedConversationRole;
  readonly timeline?: readonly PmHistorySegment[];
  readonly milestones?: readonly PmMessageEnvelope[];
  readonly onSelectHistorySegment?: (segmentId: string) => void;
  readonly nativeCapabilities?: EmbeddedNativeCapabilities;
  readonly useSession: <T>(
    selector: (snap: {
      readonly blank: boolean;
      readonly awaitingFirstTurn: boolean;
      readonly running: boolean;
      readonly promptAttempted: boolean;
      readonly openState: string;
      readonly pendingSubmissions?: readonly unknown[];
    }) => T
  ) => T;
  readonly useConversation: <T>(selector: (snap: { readonly activeTargets: ReadonlySet<unknown> }) => T) => T;
  readonly useSessions: <T>(selector: (snap: ClientSessionListState) => T) => T;
  readonly renderFactorySlot: RenderFactorySlotFn;
}

export type ActiveTarget =
  | { readonly type: 'leader'; readonly pmId: string }
  | { readonly type: 'qa'; readonly pmId: string; readonly sessionId?: string }
  | { readonly type: 'task'; readonly taskId: string; readonly pmId: string };
