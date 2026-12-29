import type {
  ClientContext,
  ClientSessionReference,
  ClientSessionsService,
  EmbeddedConversationSlotProps,
  ReactElementLike,
  ReactRuntime,
  RenderSlotFn,
  SessionProviderComponent
} from '../types.js';

export const PIXEL_STUDIO_CONV_SLOT = 'pixel.studio.conversation';

export function createEmbeddedConversationComponent(React: ReactRuntime) {
  const h = React.createElement;

  function EmbeddedChatViews(viewProps: { readonly renderSlot: RenderSlotFn }) {
    return h(React.Fragment, null, viewProps.renderSlot('conversation.session', { view: 'chat' }));
  }

  return function EmbeddedNativeConversation(props: EmbeddedConversationSlotProps): ReactElementLike {
    const session = props.useSession((s) => s);
    const settling = !session.promptAttempted && session.openState === 'loading' && !session.blank;
    const phase = settling ? 'settling' : 'active';

    return h(
      'div',
      { className: 'pm-studio-native-conv', 'data-pixel-studio-session': props.sessionId },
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
        renderSlot(PIXEL_STUDIO_CONV_SLOT, { headline: props.headline })
      )
    );
  };
}
