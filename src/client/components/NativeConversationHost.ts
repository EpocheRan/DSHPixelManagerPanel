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

export const PIXEL_STUDIO_CONV_SLOT = 'pixel.studio.conversation';

const PM_AUTO_FEEDBACK_SOURCE_KIND = 'pixel-pm-worker-settled';
const AUTO_FEEDBACK_TEXT_RE = /^\s*\[系统自动回传(?:·[^\]]{1,24})?\]/;
const TARGET_FLOW_KINDS = new Set(['turn-trigger', 'context', 'user', 'steering']);
const TARGET_FLOW_SELECTOR =
  '[data-chat-flow-kind="turn-trigger"],[data-chat-flow-kind="context"],[data-chat-flow-kind="user"],[data-chat-flow-kind="steering"]';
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
  if (li.closest('[data-chat-flow-kind]')) return;
  const isQueuedAuto = AUTO_FEEDBACK_TEXT_RE.test(li.textContent ?? '');
  setHiddenAttr(li, 'data-pm-auto-feedback-queue', isQueuedAuto);
}

function sanitizePmAutoFeedbackDom(root: Element): void {
  const rows = root.querySelectorAll(TARGET_FLOW_SELECTOR);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row) sanitizeChatFlowRow(row);
  }

  // Hide raw historical `[系统自动回传...]` prompt previews inside TurnNavigator tooltips while keeping PM response previews
  const tooltips = root.querySelectorAll('[role="tooltip"]');
  for (let i = 0; i < tooltips.length; i += 1) {
    const tip = tooltips[i];
    if (tip) sanitizeTooltip(tip);
  }

  // Hide transient queued auto-feedback items in composer QueueDock if a worker settles mid-turn
  if (!root.closest('[data-chat-flow-kind]')) {
    const listItems = root.querySelectorAll('li');
    for (let i = 0; i < listItems.length; i += 1) {
      const li = listItems[i];
      if (li) sanitizeQueueListItem(li);
    }
  }
}

function sanitizeElementScope(el: Element): void {
  if (!el.isConnected) return;

  const flowRow = el.matches('[data-chat-flow-kind]') ? el : el.closest('[data-chat-flow-kind]');
  if (flowRow) {
    const kind = flowRow.getAttribute('data-chat-flow-kind');
    if (kind && TARGET_FLOW_KINDS.has(kind)) {
      sanitizeChatFlowRow(flowRow);
    }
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

  sanitizePmAutoFeedbackDom(el);
}

export function createEmbeddedConversationComponent(React: ReactRuntime) {
  const h = React.createElement;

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

    React.useEffect(() => {
      if (role !== 'pm') return;
      const root = containerRef.current;
      if (!root) return;

      sanitizePmAutoFeedbackDom(root);

      if (typeof MutationObserver === 'undefined') return;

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
          sanitizePmAutoFeedbackDom(root);
          return;
        }
        if (pendingNodes.size === 0) return;
        const batch = Array.from(pendingNodes);
        pendingNodes.clear();
        for (let i = 0; i < batch.length; i += 1) {
          const el = batch[i];
          if (el) sanitizeElementScope(el);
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
            if (!parent) continue;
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
      return () => {
        observer.disconnect();
        if (flushRafId !== 0 && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(flushRafId);
        }
        if (flushTimerId !== null) {
          clearTimeout(flushTimerId);
        }
        pendingNodes.clear();
      };
    }, [role, props.sessionId]);

    return h(
      'div',
      {
        ref: containerRef,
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
      )
    );
  };
}

export interface NativeSessionPaneProps {
  readonly sessionId: string | null;
  readonly headline: string;
  readonly role?: EmbeddedConversationRole;
  readonly loadingText?: string;
  readonly SessionProvider?: SessionProviderComponent;
  readonly renderSlot?: RenderSlotFn;
  readonly onSessionMissing?: (sessionId: string) => void;
}

export function createNativeSessionPane(React: ReactRuntime, ctx: ClientContext) {
  const h = React.createElement;

  return function NativeSessionPane(props: NativeSessionPaneProps): ReactElementLike {
    const [retained, setRetained] = React.useState<{
      readonly sessionId: string;
      readonly ref: ClientSessionReference;
    } | null>(null);
    const [retainError, setRetainError] = React.useState<string | null>(null);
    const heldRef = React.useRef<ClientSessionReference | null>(null);
    const recoveredRef = React.useRef<Set<string>>(new Set<string>());
    const onMissingRef = React.useRef(props.onSessionMissing);
    onMissingRef.current = props.onSessionMissing;

    React.useEffect(() => {
      const targetId = props.sessionId;
      if (!targetId) {
        heldRef.current?.release();
        heldRef.current = null;
        setRetained(null);
        setRetainError(null);
        return;
      }

      const sessions = ctx.get<ClientSessionsService>('sessions');
      if (!sessions) {
        setRetainError('DSH sessions 服务未就绪');
        return;
      }

      let cancelled = false;
      setRetainError(null);

      const acquire = async () => {
        try {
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
              return;
            }
          }

          const nextRef = sessions.retain(targetId, {
            source: 'controllerOperation',
            connection: true,
            facets: { conversation: true }
          });
          if (cancelled) {
            nextRef.release();
            return;
          }
          const prev = heldRef.current;
          heldRef.current = nextRef;
          setRetained({ sessionId: targetId, ref: nextRef });
          prev?.release();

          void nextRef.ready.catch((err: unknown) => {
            if (!cancelled) {
              setRetainError(err instanceof Error ? err.message : String(err));
            }
          });
        } catch (err) {
          if (cancelled) return;
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('unknown session') && onMissingRef.current && !recoveredRef.current.has(targetId)) {
            recoveredRef.current.add(targetId);
            onMissingRef.current(targetId);
            return;
          }
          setRetainError(msg);
        }
      };

      void acquire();

      return () => {
        cancelled = true;
      };
    }, [props.sessionId]);

    React.useEffect(() => {
      return () => {
        heldRef.current?.release();
        heldRef.current = null;
      };
    }, []);

    if (retainError) {
      return h(
        'div',
        { className: 'pm-studio-native-fallback' },
        `原生会话加载失败：${retainError}`
      );
    }

    if (!props.sessionId || !retained || retained.sessionId !== props.sessionId) {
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
        { session: retained.ref },
        renderSlot(PIXEL_STUDIO_CONV_SLOT, { headline: props.headline, role: props.role ?? 'desk' })
      )
    );
  };
}
