import type { PmHistorySegment } from '../../contracts/office-panel.schema.js';
import type {
  ClientContext,
  ClientSessionReference,
  ClientSessionsService,
  EmbeddedConversationRole,
  EmbeddedConversationSlotProps,
  ReactElementLike,
  ReactRuntime,
  RenderSlotFn,
  SessionProviderComponent
} from '../types.js';
import { createPmTimelineMinimap } from './PmTimelineMinimap.js';

export const PIXEL_STUDIO_CONV_SLOT = 'pixel.studio.conversation';

const PM_AUTO_FEEDBACK_SOURCE_KIND = 'pixel-pm-worker-settled';
const AUTO_FEEDBACK_TEXT_RE = /^\s*\[系统自动回传(?:·[^\]]{1,24})?\]/;
const TARGET_FLOW_KINDS = new Set(['turn-trigger', 'context', 'user', 'steering']);
const TARGET_FLOW_SELECTOR =
  '[data-chat-flow-kind="turn-trigger"],[data-chat-flow-kind="context"],[data-chat-flow-kind="user"],[data-chat-flow-kind="steering"]';
const NATIVE_TURN_NAV_ATTR = 'data-pm-native-turn-nav';
const MAX_INCREMENTAL_PENDING_NODES = 48;

function setHiddenAttr(el: Element, attr: string, hidden: boolean): void {
  if (hidden) {
    if (el.getAttribute(attr) !== 'hidden') el.setAttribute(attr, 'hidden');
    if (el.getAttribute('aria-hidden') !== 'true') el.setAttribute('aria-hidden', 'true');
  } else {
    if (el.hasAttribute(attr)) el.removeAttribute(attr);
    if (el.getAttribute('aria-hidden') === 'true') el.removeAttribute('aria-hidden');
  }
}

function sanitizeChatFlowRow(row: Element): void {
  const kind = row.getAttribute('data-chat-flow-kind');
  if (!kind || !TARGET_FLOW_KINDS.has(kind)) {
    setHiddenAttr(row, 'data-pm-auto-feedback', false);
    return;
  }
  let shouldHide = false;
  if (kind === 'turn-trigger') {
    shouldHide = row.querySelector('[data-turn-trigger]') !== null;
  } else if (kind === 'context') {
    const sourceText = row.querySelector('[data-context-source]')?.textContent?.trim() ?? '';
    shouldHide =
      sourceText === PM_AUTO_FEEDBACK_SOURCE_KIND || AUTO_FEEDBACK_TEXT_RE.test(row.textContent ?? '');
  } else if (kind === 'user' || kind === 'steering') {
    const bubble = row.querySelector('[data-message-bubble]');
    const rawText = (bubble ?? row).textContent ?? '';
    shouldHide = AUTO_FEEDBACK_TEXT_RE.test(rawText);
  }
  setHiddenAttr(row, 'data-pm-auto-feedback', shouldHide);
}

function sanitizeTooltip(tip: Element): void {
  const firstChild = tip.firstElementChild;
  if (!firstChild) return;
  const isAutoPreview = AUTO_FEEDBACK_TEXT_RE.test(firstChild.textContent ?? '');
  setHiddenAttr(firstChild, 'data-pm-auto-feedback-preview', isAutoPreview);
}

function sanitizeQueueListItem(li: Element): void {
  if (li.closest('[data-chat-flow-kind]') || li.closest('[data-pm-minimap="true"]')) return;
  const isQueuedAuto = AUTO_FEEDBACK_TEXT_RE.test(li.textContent ?? '');
  setHiddenAttr(li, 'data-pm-auto-feedback-queue', isQueuedAuto);
}

function isNativeTurnNavigatorNav(nav: Element, root: Element): boolean {
  if (!nav.isConnected || !root.contains(nav)) return false;
  if (nav.getAttribute('data-pm-minimap') === 'true' || nav.closest('[data-pm-minimap="true"]')) {
    return false;
  }
  if (nav.closest('[data-chat-flow]') || nav.closest('[data-composer-seat]')) {
    return false;
  }
  if (nav.querySelector('button[data-index]') !== null) {
    return true;
  }
  // DSH TurnNavigator mounts <div.slot><nav> inside [data-conversation-scroll] before
  // @tanstack/react-virtual populates button[data-index] via ResizeObserver.
  if (nav.closest('[data-conversation-scroll]') !== null) {
    const slotHost = nav.parentElement;
    if (
      slotHost &&
      slotHost !== root &&
      !slotHost.hasAttribute('data-conversation-scroll') &&
      !slotHost.hasAttribute('data-conversation-content') &&
      slotHost.querySelector('[data-chat-flow]') === null &&
      slotHost.querySelector('[data-composer-seat]') === null &&
      slotHost.parentElement?.querySelector('[data-chat-flow]') !== null
    ) {
      return true;
    }
  }
  return false;
}

function resolveNativeTurnNavHost(nav: Element, root: Element): Element | null {
  const slotHost = nav.parentElement;
  if (
    slotHost &&
    slotHost !== root &&
    !slotHost.hasAttribute('data-conversation-scroll') &&
    !slotHost.hasAttribute('data-conversation-content') &&
    slotHost.querySelector('[data-chat-flow]') === null &&
    slotHost.querySelector('[data-composer-seat]') === null
  ) {
    return slotHost;
  }
  return null;
}

function sanitizeNativeTurnNav(nav: Element, root: Element): void {
  if (!isNativeTurnNavigatorNav(nav, root)) return;
  const slotHost = resolveNativeTurnNavHost(nav, root);
  if (slotHost) {
    setHiddenAttr(slotHost, NATIVE_TURN_NAV_ATTR, true);
  }
  setHiddenAttr(nav, NATIVE_TURN_NAV_ATTR, true);
}

function restoreNativeTurnNavs(root: Element): void {
  const hiddenNodes = root.querySelectorAll(`[${NATIVE_TURN_NAV_ATTR}="hidden"]`);
  for (let i = 0; i < hiddenNodes.length; i += 1) {
    const node = hiddenNodes[i];
    if (node) setHiddenAttr(node, NATIVE_TURN_NAV_ATTR, false);
  }
}

function sanitizePmAutoFeedbackDom(scope: Element, root: Element = scope): void {
  const rows = scope.querySelectorAll(TARGET_FLOW_SELECTOR);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row) sanitizeChatFlowRow(row);
  }

  // Hide raw historical `[系统自动回传...]` prompt previews inside TurnNavigator tooltips while keeping PM response previews
  const tooltips = scope.querySelectorAll('[role="tooltip"]');
  for (let i = 0; i < tooltips.length; i += 1) {
    const tip = tooltips[i];
    if (tip) sanitizeTooltip(tip);
  }

  // Hide transient queued auto-feedback items in composer QueueDock if a worker settles mid-turn
  if (!scope.closest('[data-chat-flow-kind]')) {
    const listItems = scope.querySelectorAll('li');
    for (let i = 0; i < listItems.length; i += 1) {
      const li = listItems[i];
      if (li) sanitizeQueueListItem(li);
    }
  }

  // Suppress DSH's native left-side TurnNavigator inside PM embedded view so ultra-wide screens
  // never render a duplicate rail alongside our right-side PmTimelineMinimap.
  if (scope.matches('nav')) {
    sanitizeNativeTurnNav(scope, root);
  }
  const navs = scope.querySelectorAll('nav');
  for (let i = 0; i < navs.length; i += 1) {
    const nav = navs[i];
    if (nav) sanitizeNativeTurnNav(nav, root);
  }
}

function sanitizeElementScope(el: Element, root: Element): void {
  if (!el.isConnected || el.closest('[data-pm-minimap="true"]')) return;

  const flowRow = el.matches('[data-chat-flow-kind]') ? el : el.closest('[data-chat-flow-kind]');
  if (flowRow) {
    const kind = flowRow.getAttribute('data-chat-flow-kind');
    if (kind && TARGET_FLOW_KINDS.has(kind)) {
      sanitizeChatFlowRow(flowRow);
    }
    return;
  }

  const ancestorNav = el.matches('nav') ? el : el.closest('nav');
  if (ancestorNav && root.contains(ancestorNav)) {
    sanitizeNativeTurnNav(ancestorNav, root);
    const tip = el.matches('[role="tooltip"]') ? el : el.closest('[role="tooltip"]');
    if (tip) sanitizeTooltip(tip);
    return;
  }

  const tip = el.matches('[role="tooltip"]') ? el : el.closest('[role="tooltip"]');
  if (tip) {
    sanitizeTooltip(tip);
    return;
  }

  const li = el.tagName === 'LI' ? el : el.closest('li');
  if (li) {
    sanitizeQueueListItem(li);
    return;
  }

  sanitizePmAutoFeedbackDom(el, root);
}

export function createEmbeddedConversationComponent(React: ReactRuntime) {
  const h = React.createElement;
  const PmTimelineMinimap = createPmTimelineMinimap(React);

  function EmbeddedChatViews(viewProps: { readonly renderSlot: RenderSlotFn }) {
    return h(React.Fragment, null, viewProps.renderSlot('conversation.session', { view: 'chat' }));
  }

  return function EmbeddedNativeConversation(props: EmbeddedConversationSlotProps): ReactElementLike {
    const settling = props.useSession(
      (s) => !s.promptAttempted && s.openState === 'loading' && !s.blank
    );
    const phase = settling ? 'settling' : 'active';
    const role: EmbeddedConversationRole = props.role ?? 'desk';
    const containerRef = React.useRef<HTMLDivElement | null>(null);
    const cleanupRef = React.useRef<(() => void) | null>(null);
    const observedElRef = React.useRef<HTMLDivElement | null>(null);

    const bindPmSanitizer = React.useCallback(
      (root: HTMLDivElement | null) => {
        if (role !== 'pm' || !root) {
          cleanupRef.current?.();
          cleanupRef.current = null;
          observedElRef.current = null;
          return;
        }
        if (observedElRef.current === root && cleanupRef.current) return;
        cleanupRef.current?.();
        cleanupRef.current = null;
        observedElRef.current = root;
        // Full sweep only on first bind / session switch. Subsequent renders
        // are handled incrementally by the observer below.
        sanitizePmAutoFeedbackDom(root, root);

        if (typeof MutationObserver === 'undefined') {
          cleanupRef.current = () => {
            restoreNativeTurnNavs(root);
          };
          return;
        }

        let fullSweepPending = false;
        const pendingNodes = new Set<Element>();
        let flushRafId = 0;
        let flushTimerId: ReturnType<typeof setTimeout> | null = null;

        const flushPending = () => {
          flushRafId = 0;
          flushTimerId = null;
          if (!root.isConnected) {
            fullSweepPending = false;
            pendingNodes.clear();
            return;
          }
          if (fullSweepPending) {
            fullSweepPending = false;
            pendingNodes.clear();
            sanitizePmAutoFeedbackDom(root, root);
            return;
          }
          if (pendingNodes.size === 0) return;
          const batch = Array.from(pendingNodes);
          pendingNodes.clear();
          for (let i = 0; i < batch.length; i += 1) {
            const el = batch[i];
            if (el) sanitizeElementScope(el, root);
          }
        };

        const scheduleFlush = () => {
          if (flushRafId !== 0 || flushTimerId !== null) return;
          if (typeof requestAnimationFrame === 'function') {
            flushRafId = requestAnimationFrame(flushPending);
          } else {
            flushTimerId = setTimeout(flushPending, 16);
          }
        };

        const observer = new MutationObserver((records) => {
          let queued = false;
          for (let i = 0; i < records.length; i += 1) {
            if (fullSweepPending) break;
            const rec = records[i];
            if (!rec) continue;

            if (rec.type === 'characterData') {
              const parent = rec.target.parentElement;
              if (!parent || parent.closest('[data-pm-minimap="true"]')) continue;
              const flow = parent.closest('[data-chat-flow-kind]');
              if (flow) {
                const kind = flow.getAttribute('data-chat-flow-kind');
                if (kind && TARGET_FLOW_KINDS.has(kind)) {
                  pendingNodes.add(flow);
                  queued = true;
                }
                continue;
              }
              const tip = parent.closest('[role="tooltip"]');
              if (tip) {
                pendingNodes.add(tip);
                queued = true;
                continue;
              }
              const li = parent.closest('li');
              if (li) {
                pendingNodes.add(li);
                queued = true;
              }
              continue;
            }

            if (rec.type === 'childList' && rec.addedNodes.length > 0) {
              const targetEl = rec.target.nodeType === 1 ? (rec.target as Element) : null;
              if (targetEl?.closest('[data-pm-minimap="true"]')) continue;
              if (targetEl) {
                const targetFlow = targetEl.closest('[data-chat-flow-kind]');
                if (targetFlow) {
                  const kind = targetFlow.getAttribute('data-chat-flow-kind');
                  if (kind && TARGET_FLOW_KINDS.has(kind)) {
                    pendingNodes.add(targetFlow);
                    queued = true;
                  }
                  continue;
                }
                const targetNav = targetEl.closest('nav');
                if (targetNav && targetNav.getAttribute('data-pm-minimap') !== 'true') {
                  pendingNodes.add(targetNav);
                  queued = true;
                  continue;
                }
                const targetTip = targetEl.closest('[role="tooltip"]');
                if (targetTip) {
                  pendingNodes.add(targetTip);
                  queued = true;
                  continue;
                }
              }

              for (let j = 0; j < rec.addedNodes.length; j += 1) {
                const added = rec.addedNodes[j];
                if (!added || added.nodeType !== 1) continue;
                const addedEl = added as Element;
                if (addedEl.matches('[data-pm-minimap="true"]') || addedEl.closest('[data-pm-minimap="true"]')) {
                  continue;
                }
                const flowKind = addedEl.getAttribute('data-chat-flow-kind');
                if (flowKind && !TARGET_FLOW_KINDS.has(flowKind)) {
                  continue;
                }
                pendingNodes.add(addedEl);
                queued = true;
                if (pendingNodes.size >= MAX_INCREMENTAL_PENDING_NODES) {
                  fullSweepPending = true;
                  pendingNodes.clear();
                  break;
                }
              }
            }
          }

          if (queued || fullSweepPending) {
            scheduleFlush();
          }
        });

        observer.observe(root, { childList: true, subtree: true, characterData: true });
        cleanupRef.current = () => {
          observer.disconnect();
          if (flushRafId !== 0 && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(flushRafId);
          }
          if (flushTimerId !== null) {
            clearTimeout(flushTimerId);
          }
          pendingNodes.clear();
          restoreNativeTurnNavs(root);
        };
      },
      [role]
    );

    React.useEffect(() => {
      bindPmSanitizer(containerRef.current);
      return () => {
        cleanupRef.current?.();
        cleanupRef.current = null;
        observedElRef.current = null;
      };
    }, [bindPmSanitizer, props.sessionId]);

    const handleContainerRef = React.useCallback(
      (el: HTMLDivElement | null) => {
        containerRef.current = el;
        if (el && role === 'pm') {
          queueMicrotask(() => {
            if (containerRef.current === el) {
              bindPmSanitizer(el);
            }
          });
        }
      },
      [bindPmSanitizer, role]
    );

    return h(
      'div',
      {
        ref: handleContainerRef,
        className: 'pm-studio-native-conv',
        'data-pixel-studio-session': props.sessionId,
        'data-pixel-studio-role': role
      },
      props.renderFactorySlot(
        'conversation.content',
        {
          variant: 'embedded',
          phase,
          hero: false,
          headline: ''
        },
        {
          slots: { views: EmbeddedChatViews }
        }
      ),
      role === 'pm'
        ? h(PmTimelineMinimap, {
            containerRef,
            sessionId: props.sessionId,
            timeline: props.timeline
          })
        : null
    );
  };
}

export interface NativeSessionPaneProps {
  readonly sessionId: string | null;
  readonly headline: string;
  readonly role?: EmbeddedConversationRole;
  readonly timeline?: readonly PmHistorySegment[];
  readonly loadingText?: string;
  readonly SessionProvider?: SessionProviderComponent;
  readonly renderSlot?: RenderSlotFn;
  readonly onOpenNativeSession?: (sessionId: string) => void;
  readonly onSessionMissing?: (sessionId: string) => void;
  /** Show the "slow" hint after this many milliseconds. */
  readonly slowLoadMs?: number;
  /** Stop waiting for the DSH history-open promise after this many milliseconds. */
  readonly readyTimeoutMs?: number;
  /** Keep recently used session references alive across view switches (default 5, 0 disables). */
  readonly keepAliveLimit?: number;
  /** Retry hook for the pre-session ensure phase (targetId is still null). */
  readonly onRetryResolve?: () => void;
}

const DEFAULT_SLOW_LOAD_MS = 8_000;
const DEFAULT_READY_TIMEOUT_MS = 20_000;
const DEFAULT_KEEP_ALIVE_LIMIT = 5;
const KEEP_ALIVE_TTL_MS = 5 * 60 * 1000;

interface PooledSessionReference {
  readonly ref: ClientSessionReference;
  readonly at: number;
}

/**
 * Small LRU of already-opened session references. Switching between the PM,
 * a task desk and Quick Q&A must not tear down the DSH connection and force a
 * fresh cold history page (which can be multi-megabyte) on every switch.
 * References are released after a short TTL or when evicted; the plugin
 * disposer calls `releaseRetainedSessionReferences()`.
 */
const retainedSessionPool = new Map<string, PooledSessionReference>();
let sessionPoolClosed = false;
let poolSweepTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePoolSweep(): void {
  if (poolSweepTimer !== null || retainedSessionPool.size === 0) return;
  poolSweepTimer = setTimeout(() => {
    poolSweepTimer = null;
    const now = Date.now();
    for (const [id, entry] of retainedSessionPool) {
      if (now - entry.at > KEEP_ALIVE_TTL_MS) {
        retainedSessionPool.delete(id);
        entry.ref.release();
      }
    }
    if (retainedSessionPool.size > 0) schedulePoolSweep();
  }, KEEP_ALIVE_TTL_MS + 1000);
  const maybeUnref = poolSweepTimer as unknown as { unref?: () => void };
  if (typeof maybeUnref.unref === 'function') maybeUnref.unref();
}

function takeRetainedReference(sessionId: string): ClientSessionReference | null {
  const entry = retainedSessionPool.get(sessionId);
  if (!entry) return null;
  retainedSessionPool.delete(sessionId);
  if (Date.now() - entry.at > KEEP_ALIVE_TTL_MS) {
    entry.ref.release();
    return null;
  }
  return entry.ref;
}

function parkRetainedReference(sessionId: string, ref: ClientSessionReference, limit: number): void {
  if (limit <= 0 || sessionPoolClosed) {
    ref.release();
    return;
  }
  const existing = retainedSessionPool.get(sessionId);
  if (existing && existing.ref !== ref) existing.ref.release();
  retainedSessionPool.delete(sessionId);
  retainedSessionPool.set(sessionId, { ref, at: Date.now() });
  while (retainedSessionPool.size > limit) {
    const oldest = retainedSessionPool.entries().next().value as [string, PooledSessionReference] | undefined;
    if (!oldest) break;
    retainedSessionPool.delete(oldest[0]);
    if (oldest[1].ref !== ref) oldest[1].ref.release();
  }
  schedulePoolSweep();
}

/** Release every cached session reference (plugin dispose / hot reload). */
export function releaseRetainedSessionReferences(): void {
  sessionPoolClosed = true;
  if (poolSweepTimer !== null) {
    clearTimeout(poolSweepTimer);
    poolSweepTimer = null;
  }
  for (const entry of retainedSessionPool.values()) entry.ref.release();
  retainedSessionPool.clear();
}

function timelineSignature(timeline?: readonly PmHistorySegment[]): string {
  if (!timeline || timeline.length === 0) return '';
  let signature = '';
  for (const segment of timeline) {
    const first = segment.messages[0];
    const last = segment.messages[segment.messages.length - 1];
    signature += `${segment.id}\u0001${segment.title}\u0001${segment.messages.length}\u0001${
      first?.id ?? ''
    }:${first?.text.length ?? 0}\u0001${last?.id ?? ''}:${last?.text.length ?? 0}\u0002`;
  }
  return signature;
}

/**
 * Native conversation props are mostly stable references from DSH slots.
 * Compare the render-relevant fields (and a compact timeline signature) so an
 * unrelated SSE/activity update never re-renders the mounted ChatView tree.
 * Callbacks are intentionally ignored: they only run on user actions and stay
 * functionally equivalent across parent renders.
 */
function nativeSessionPanePropsEqual(
  previous: NativeSessionPaneProps,
  next: NativeSessionPaneProps
): boolean {
  if (previous.sessionId !== next.sessionId) return false;
  if (previous.headline !== next.headline) return false;
  if ((previous.role ?? 'desk') !== (next.role ?? 'desk')) return false;
  if ((previous.loadingText ?? '') !== (next.loadingText ?? '')) return false;
  if (previous.SessionProvider !== next.SessionProvider) return false;
  if (previous.renderSlot !== next.renderSlot) return false;
  if (previous.slowLoadMs !== next.slowLoadMs || previous.readyTimeoutMs !== next.readyTimeoutMs) {
    return false;
  }
  if (previous.keepAliveLimit !== next.keepAliveLimit) return false;
  return timelineSignature(previous.timeline) === timelineSignature(next.timeline);
}

export function createNativeSessionPane(React: ReactRuntime, ctx: ClientContext) {
  const h = React.createElement;
  sessionPoolClosed = false;

  function NativeSessionPaneImpl(props: NativeSessionPaneProps): ReactElementLike {
    const [retained, setRetained] = React.useState<{
      readonly sessionId: string;
      readonly ref: ClientSessionReference;
    } | null>(null);
    const [retainError, setRetainError] = React.useState<string | null>(null);
    const [readyFor, setReadyFor] = React.useState<string | null>(null);
    const [phase, setPhase] = React.useState<'idle' | 'connecting' | 'slow' | 'timeout' | 'error'>('idle');
    const [attempt, setAttempt] = React.useState(0);
    const [now, setNow] = React.useState<number>(() => Date.now());
    const startedAtRef = React.useRef<number | null>(null);
    const timedOutRef = React.useRef(false);
    const heldRef = React.useRef<ClientSessionReference | null>(null);
    const recoveredRef = React.useRef<Set<string>>(new Set<string>());
    const onMissingRef = React.useRef(props.onSessionMissing);
    onMissingRef.current = props.onSessionMissing;
    const slowLoadMs = props.slowLoadMs ?? DEFAULT_SLOW_LOAD_MS;
    const readyTimeoutMs = props.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    const keepAliveLimitRef = React.useRef(props.keepAliveLimit ?? DEFAULT_KEEP_ALIVE_LIMIT);
    keepAliveLimitRef.current = props.keepAliveLimit ?? DEFAULT_KEEP_ALIVE_LIMIT;

    React.useEffect(() => {
      const targetId = props.sessionId;
      if (!targetId) {
        const previous = heldRef.current;
        heldRef.current = null;
        if (previous) {
          if (timedOutRef.current) previous.release();
          else parkRetainedReference(previous.sessionId, previous, keepAliveLimitRef.current);
        }
        setRetained(null);
        setReadyFor(null);
        setRetainError(null);
        setPhase('idle');
        startedAtRef.current = null;
        return;
      }

      if (heldRef.current && heldRef.current.sessionId !== targetId) {
        const previous = heldRef.current;
        heldRef.current = null;
        if (timedOutRef.current) previous.release();
        else parkRetainedReference(previous.sessionId, previous, keepAliveLimitRef.current);
        setRetained(null);
      }

      const sessions = ctx.get<ClientSessionsService>('sessions');
      if (!sessions) {
        setRetainError('DSH sessions 服务未就绪');
        setPhase('error');
        return;
      }

      let cancelled = false;
      timedOutRef.current = false;
      let slowTimer: ReturnType<typeof setTimeout> | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let missingRetryTimer: ReturnType<typeof setTimeout> | null = null;
      const clearTimers = () => {
        if (slowTimer !== null) clearTimeout(slowTimer);
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        if (missingRetryTimer !== null) clearTimeout(missingRetryTimer);
        slowTimer = null;
        timeoutTimer = null;
        missingRetryTimer = null;
      };
      setRetainError(null);
      setReadyFor(null);
      setPhase('connecting');
      startedAtRef.current = Date.now();
      setNow(Date.now());
      slowTimer = setTimeout(() => {
        if (!cancelled) setPhase((current) => (current === 'connecting' ? 'slow' : current));
      }, slowLoadMs);
      timeoutTimer = setTimeout(() => {
        if (!cancelled) {
          timedOutRef.current = true;
          setPhase((current) => (current === 'connecting' || current === 'slow' ? 'timeout' : current));
        }
      }, readyTimeoutMs);

      const acquire = async () => {
        try {
          let nextRef = takeRetainedReference(targetId);
          if (!nextRef) {
            let known = Boolean(sessions.list?.getSnapshot().byId[targetId]);
            if (!known && typeof sessions.refresh === 'function') {
              await sessions.refresh();
              if (cancelled) return;
              known = Boolean(sessions.list?.getSnapshot().byId[targetId]);
            }
            if (!known && typeof sessions.refresh === 'function') {
              await new Promise((resolve) => setTimeout(resolve, 180));
              if (cancelled) return;
              await sessions.refresh();
              if (cancelled) return;
              known = Boolean(sessions.list?.getSnapshot().byId[targetId]);
            }
            if (!known) {
              if (onMissingRef.current && !recoveredRef.current.has(targetId)) {
                recoveredRef.current.add(targetId);
                onMissingRef.current(targetId);
                // Parent recovery may resolve without changing sessionId prop;
                // re-attempt once so a completed ensure can be picked up.
                missingRetryTimer = setTimeout(() => {
                  if (!cancelled) setAttempt((current) => current + 1);
                }, 1500);
                return;
              }
            }
            nextRef = sessions.retain(targetId, {
              source: 'controllerOperation',
              connection: true,
              facets: { conversation: true }
            });
          }
          if (cancelled) {
            parkRetainedReference(targetId, nextRef, keepAliveLimitRef.current);
            return;
          }
          const prev = heldRef.current;
          heldRef.current = nextRef;
          setRetained({ sessionId: targetId, ref: nextRef });
          if (prev) parkRetainedReference(prev.sessionId, prev, keepAliveLimitRef.current);

          void nextRef.ready.then(
            () => {
              if (cancelled || heldRef.current !== nextRef) return;
              clearTimers();
              timedOutRef.current = false;
              setReadyFor(targetId);
              setPhase('idle');
            },
            (err: unknown) => {
              if (cancelled || heldRef.current !== nextRef) return;
              clearTimers();
              setPhase('error');
              setRetainError(err instanceof Error ? err.message : String(err));
              heldRef.current = null;
              nextRef.release();
            }
          );
        } catch (err) {
          if (cancelled) return;
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('unknown session') && onMissingRef.current && !recoveredRef.current.has(targetId)) {
            recoveredRef.current.add(targetId);
            onMissingRef.current(targetId);
            missingRetryTimer = setTimeout(() => {
              if (!cancelled) setAttempt((current) => current + 1);
            }, 1500);
            return;
          }
          clearTimers();
          setPhase('error');
          setRetainError(msg);
        }
      };

      void acquire();

      return () => {
        cancelled = true;
        clearTimers();
      };
    }, [props.sessionId, attempt, readyTimeoutMs, slowLoadMs]);

    React.useEffect(() => {
      return () => {
        const held = heldRef.current;
        heldRef.current = null;
        if (held) {
          if (timedOutRef.current) held.release();
          else parkRetainedReference(held.sessionId, held, keepAliveLimitRef.current);
        }
      };
    }, []);

    const targetId = props.sessionId;
    const readyRef = targetId && retained?.sessionId === targetId && readyFor === targetId ? retained : null;
    const ready = readyRef !== null;
    const waiting = Boolean(targetId) && !ready && phase !== 'error' && phase !== 'timeout';
    React.useEffect(() => {
      if (!waiting) return;
      const timer = setInterval(() => setNow(Date.now()), 1000);
      return () => clearInterval(timer);
    }, [waiting]);

    const elapsedSeconds = () => {
      const startedAt = startedAtRef.current;
      if (startedAt === null) return 0;
      return Math.max(0, Math.round((Math.max(now, startedAt) - startedAt) / 1000));
    };

    const retry = () => {
      const held = heldRef.current;
      heldRef.current = null;
      held?.release();
      setRetained(null);
      setReadyFor(null);
      setRetainError(null);
      setPhase('idle');
      startedAtRef.current = null;
      recoveredRef.current.clear();
      setAttempt((current) => current + 1);
    };

    const openNative = () => {
      if (targetId && props.onOpenNativeSession) props.onOpenNativeSession(targetId);
    };

    const renderPending = (
      state: 'loading' | 'slow' | 'timeout' | 'error',
      title: string,
      hint?: string,
      onRetry?: () => void
    ): ReactElementLike => {
      const elapsed = state === 'error' ? 0 : elapsedSeconds();
      return h(
        'div',
        {
          className: 'pm-studio-native-fallback pm-studio-native-pending',
          'data-pm-native-state': state
        },
        h(
          'div',
          { className: 'pm-studio-native-pending-card' },
          h('div', { className: 'pm-studio-native-pending-title' }, title),
          elapsed > 0 ? h('div', { className: 'pm-studio-native-pending-meta' }, `已等待 ${elapsed} 秒`) : null,
          hint ? h('div', { className: 'pm-studio-native-pending-hint' }, hint) : null,
          h(
            'div',
            { className: 'pm-studio-native-pending-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'pm-studio-btn sm',
                'data-pm-native-retry': 'true',
                onClick: onRetry ?? retry
              },
              '重试'
            ),
            props.onOpenNativeSession && targetId
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'pm-studio-btn sm',
                    'data-pm-native-open': 'true',
                    onClick: openNative
                  },
                  '全屏打开'
                )
              : null
          )
        )
      );
    };

    if (retainError) {
      return renderPending(
        'error',
        `原生会话加载失败：${retainError}`,
        '可重试，或全屏打开原生会话查看错误细节。'
      );
    }

    if (!targetId) {
      if (props.onRetryResolve) {
        return renderPending(
          'loading',
          props.loadingText ?? '正在初始化原生会话…',
          '正在等待 DSH 创建或恢复会话；若长时间无响应，可重试。',
          props.onRetryResolve
        );
      }
      return h(
        'div',
        { className: 'pm-studio-native-fallback' },
        props.loadingText ?? '正在连接原生 DSH 对话...'
      );
    }

    if (!ready) {
      const elapsed = elapsedSeconds();
      if (phase === 'timeout') {
        return renderPending(
          'timeout',
          `会话历史载入超时（已等待 ${elapsed} 秒）`,
          '会话历史较长或 DSH 宿主正忙；可重试重新打开，或全屏打开原生会话。'
        );
      }
      if (phase === 'slow') {
        return renderPending(
          'slow',
          `会话历史载入较慢…（已等待 ${elapsed} 秒）`,
          '可能在等待宿主处理长历史或子会话流，可继续等待、重试或全屏打开。'
        );
      }
      return renderPending(
        'loading',
        props.loadingText ?? '正在载入会话历史…',
        '正在等待 DSH 打开会话历史窗口，完成后会自动显示对话。'
      );
    }
    if (!readyRef) {
      return h(
        'div',
        { className: 'pm-studio-native-fallback' },
        props.loadingText ?? '正在连接原生 DSH 对话...'
      );
    }

    const SessionProvider = props.SessionProvider;
    const renderSlot = props.renderSlot;
    if (!SessionProvider || !renderSlot) {
      return h(
        'div',
        { className: 'pm-studio-native-fallback' },
        '当前槽位未提供原生 SessionProvider'
      );
    }

    return h(
      'div',
      { className: 'pm-studio-native-host' },
      h(
        SessionProvider,
        { session: readyRef.ref },
        renderSlot(PIXEL_STUDIO_CONV_SLOT, {
          headline: props.headline,
          role: props.role ?? 'desk',
          timeline: props.timeline
        })
      )
    );
  }

  const memo = React.memo;
  return typeof memo === 'function'
    ? memo(NativeSessionPaneImpl, nativeSessionPanePropsEqual)
    : NativeSessionPaneImpl;
}
