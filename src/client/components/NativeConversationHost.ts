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

function setHiddenAttr(el: Element, attr: string, hidden: boolean): void {
  if (hidden) {
    if (el.getAttribute(attr) !== 'hidden') el.setAttribute(attr, 'hidden');
    if (el.getAttribute('aria-hidden') !== 'true') el.setAttribute('aria-hidden', 'true');
  } else {
    if (el.hasAttribute(attr)) el.removeAttribute(attr);
    if (el.getAttribute('aria-hidden') === 'true') el.removeAttribute('aria-hidden');
  }
}

function sanitizePmAutoFeedbackDom(root: HTMLElement): void {
  const rows = root.querySelectorAll('[data-chat-flow-kind]');
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row) continue;
    const kind = row.getAttribute('data-chat-flow-kind');
    let shouldHide = false;
    if (kind === 'turn-trigger') {
      shouldHide = row.querySelector('[data-turn-trigger]') !== null;
    } else if (kind === 'context') {
      const sourceText = row.querySelector('[data-context-source]')?.textContent?.trim() ?? '';
      shouldHide = sourceText === PM_AUTO_FEEDBACK_SOURCE_KIND || AUTO_FEEDBACK_TEXT_RE.test(row.textContent ?? '');
    } else if (kind === 'user' || kind === 'steering') {
      const bubble = row.querySelector('[data-message-bubble]');
      const rawText = (bubble ?? row).textContent ?? '';
      shouldHide = AUTO_FEEDBACK_TEXT_RE.test(rawText);
    }
    setHiddenAttr(row, 'data-pm-auto-feedback', shouldHide);
  }

  // Hide raw historical `[系统自动回传...]` prompt previews inside TurnNavigator tooltips while keeping PM response previews
  const tooltips = root.querySelectorAll('[role="tooltip"]');
  for (let i = 0; i < tooltips.length; i += 1) {
    const tip = tooltips[i];
    const firstChild = tip?.firstElementChild;
    if (!firstChild) continue;
    const isAutoPreview = AUTO_FEEDBACK_TEXT_RE.test(firstChild.textContent ?? '');
    setHiddenAttr(firstChild, 'data-pm-auto-feedback-preview', isAutoPreview);
  }

  // Hide transient queued auto-feedback items in composer QueueDock if a worker settles mid-turn
  const listItems = root.querySelectorAll('li');
  for (let i = 0; i < listItems.length; i += 1) {
    const li = listItems[i];
    if (!li || li.closest('[data-chat-flow-kind]') || li.closest('[data-pm-minimap="true"]')) continue;
    const isQueuedAuto = AUTO_FEEDBACK_TEXT_RE.test(li.textContent ?? '');
    setHiddenAttr(li, 'data-pm-auto-feedback-queue', isQueuedAuto);
  }

  // Suppress DSH's native left-side TurnNavigator inside PM embedded view so ultra-wide screens
  // never render a duplicate rail alongside our right-side PmTimelineMinimap.
  const navs = root.querySelectorAll('nav');
  for (let i = 0; i < navs.length; i += 1) {
    const nav = navs[i];
    if (!nav || nav.getAttribute('data-pm-minimap') === 'true') continue;
    if (nav.querySelector('button[data-index]')) {
      const slotHost = nav.parentElement;
      setHiddenAttr(slotHost && slotHost !== root ? slotHost : nav, 'data-pm-native-turn-nav', true);
    }
  }
}

export function createEmbeddedConversationComponent(React: ReactRuntime) {
  const h = React.createElement;
  const PmTimelineMinimap = createPmTimelineMinimap(React);

  function EmbeddedChatViews(viewProps: { readonly renderSlot: RenderSlotFn }) {
    return h(React.Fragment, null, viewProps.renderSlot('conversation.session', { view: 'chat' }));
  }

  return function EmbeddedNativeConversation(props: EmbeddedConversationSlotProps): ReactElementLike {
    const session = props.useSession((s) => s);
    const settling = !session.promptAttempted && session.openState === 'loading' && !session.blank;
    const phase = settling ? 'settling' : 'active';
    const role: EmbeddedConversationRole = props.role ?? 'desk';
    const containerRef = React.useRef<HTMLDivElement | null>(null);
    const observerRef = React.useRef<MutationObserver | null>(null);
    const observedElRef = React.useRef<HTMLDivElement | null>(null);

    const bindPmSanitizer = React.useCallback(
      (root: HTMLDivElement | null) => {
        if (role !== 'pm' || !root) {
          observerRef.current?.disconnect();
          observerRef.current = null;
          observedElRef.current = null;
          return;
        }
        sanitizePmAutoFeedbackDom(root);
        if (observedElRef.current === root && observerRef.current) return;
        observerRef.current?.disconnect();
        observedElRef.current = root;
        if (typeof MutationObserver === 'undefined') return;
        const observer = new MutationObserver((records) => {
          for (let i = 0; i < records.length; i += 1) {
            const target = records[i]?.target;
            if (target instanceof Element && target.closest('[data-pm-minimap="true"]')) continue;
            sanitizePmAutoFeedbackDom(root);
            return;
          }
        });
        observer.observe(root, { childList: true, subtree: true, characterData: true });
        observerRef.current = observer;
      },
      [role]
    );

    React.useEffect(() => {
      bindPmSanitizer(containerRef.current);
      return () => {
        observerRef.current?.disconnect();
        observerRef.current = null;
        observedElRef.current = null;
      };
    }, [bindPmSanitizer, props.sessionId]);

    const handleContainerRef = (el: HTMLDivElement | null) => {
      containerRef.current = el;
      if (el && role === 'pm') {
        queueMicrotask(() => {
          if (containerRef.current === el) {
            bindPmSanitizer(el);
          }
        });
      }
    };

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
        renderSlot(PIXEL_STUDIO_CONV_SLOT, {
          headline: props.headline,
          role: props.role ?? 'desk',
          timeline: props.timeline
        })
      )
    );
  };
}
