import {
  createEmbeddedConversationComponent,
  PIXEL_STUDIO_CONV_SLOT
} from './components/NativeConversationHost.js';
import { createSidebarEntryComponent, STUDIO_PANEL_ID } from './components/SidebarEntry.js';
import { createStudioMainPanel } from './components/StudioMainPanel.js';
import { STUDIO_CSS } from './styles.js';
import type { ClientContext, ReactRuntime } from './types.js';

export function createClientPlugin(React: ReactRuntime) {
  return {
    inject: ['slots'],
    apply(ctx: ClientContext) {
      ctx.effect(() => {
        const styleEl = document.createElement('style');
        styleEl.dataset['plugin'] = 'dsh-pixel-manager-panel';
        styleEl.textContent = STUDIO_CSS;
        document.head.appendChild(styleEl);

        const SidebarEntry = createSidebarEntryComponent(React, ctx);
        const StudioMainPanel = createStudioMainPanel(React, ctx);
        const EmbeddedNativeConversation = createEmbeddedConversationComponent(React);

        const disposeSidebar = ctx.slots.inject('sidebar.session.action', () =>
          ctx.slots.register(
            {
              name: 'sidebar.session.action',
              id: 'dsh-pixel-manager-panel-entry',
              order: 10
            },
            SidebarEntry as (props: Record<string, unknown>) => ReturnType<typeof SidebarEntry>
          )
        );

        const disposeMain = ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: STUDIO_PANEL_ID,
              children: {
                [PIXEL_STUDIO_CONV_SLOT]: { kind: 'single', scope: 'session' }
              }
            },
            StudioMainPanel as (props: Record<string, unknown>) => ReturnType<typeof StudioMainPanel>
          )
        );

        const disposeConv = ctx.slots.inject(PIXEL_STUDIO_CONV_SLOT, () =>
          ctx.slots.register(
            {
              name: PIXEL_STUDIO_CONV_SLOT
            },
            EmbeddedNativeConversation as unknown as (
              props: Record<string, unknown>
            ) => ReturnType<typeof EmbeddedNativeConversation>
          )
        );

        return () => {
          disposeConv();
          disposeSidebar();
          disposeMain();
          styleEl.remove();
        };
      }, 'dsh-pixel-manager-panel-client');
    }
  };
}
