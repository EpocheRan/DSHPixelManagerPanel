import {
  createEmbeddedConversationComponent,
  PIXEL_STUDIO_CONV_SLOT,
  releaseRetainedSessionReferences
} from './components/NativeConversationHost.js';
import {
  createPixelSettingsIcon,
  createPixelSettingsSection
} from './components/PixelSettingsSection.js';
import { createSidebarEntryComponent, STUDIO_PANEL_ID } from './components/SidebarEntry.js';
import { createStudioMainPanel } from './components/StudioMainPanel.js';
import { installStudioSidebarRightBridge } from './sidebar-right-bridge.js';
import { STUDIO_CSS } from './styles.js';
import type { ClientContext, ClientLayoutService, ReactRuntime } from './types.js';

const RELOAD_RESTORE_PANEL_KEY = 'dsh.pixel-studio.reload-restore-at';
const RELOAD_RESTORE_TTL_MS = 15_000;

interface InjectableClientContext extends ClientContext {
  inject?(deps: readonly string[], callback: (scope: ClientContext) => void): unknown;
}

export function createClientPlugin(React: ReactRuntime) {
  return {
    inject: ['slots'],
    apply(ctx: ClientContext) {
      const injectableCtx = ctx as InjectableClientContext;
      const hasContextInject = typeof injectableCtx.inject === 'function';
      if (hasContextInject) {
        injectableCtx.inject?.(['sidebarRight'], (scope) => {
          scope.effect(
            () =>
              installStudioSidebarRightBridge(scope, {
                studioPanelId: STUDIO_PANEL_ID
              }),
            'dsh-pixel-manager-panel-sidebar-right-bridge'
          );
        });
      }

      ctx.effect(() => {
        const disposeSidebarRightBridge = hasContextInject
          ? () => undefined
          : installStudioSidebarRightBridge(ctx, { studioPanelId: STUDIO_PANEL_ID });
        const styleEl = document.createElement('style');
        styleEl.dataset['plugin'] = 'dsh-pixel-manager-panel';
        styleEl.textContent = STUDIO_CSS;
        document.head.appendChild(styleEl);

        const SidebarEntry = createSidebarEntryComponent(React, ctx);
        const StudioMainPanel = createStudioMainPanel(React, ctx);
        const EmbeddedNativeConversation = createEmbeddedConversationComponent(React);
        const PixelSettingsSection = createPixelSettingsSection(React);
        const PixelSettingsIcon = createPixelSettingsIcon(React);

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

        const disposeSettingsSection = ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'dsh-pixel-manager-panel',
              order: 28,
              label: () => '虚拟工作室'
            },
            PixelSettingsSection as (props: Record<string, unknown>) => ReturnType<typeof PixelSettingsSection>
          )
        );

        const disposeSettingsIcon = ctx.slots.inject('settings.section.icon', () =>
          ctx.slots.register(
            {
              name: 'settings.section.icon',
              id: 'dsh-pixel-manager-panel',
              order: 28
            },
            PixelSettingsIcon as (props: Record<string, unknown>) => ReturnType<typeof PixelSettingsIcon>
          )
        );

        // If the user was inside Virtual Studio right before a plugin hot-reload, restore the panel
        // immediately so DSH's retainMainPanels cleanup never strands them on a blank New Session page.
        try {
          if (typeof sessionStorage !== 'undefined') {
            const savedAt = Number(sessionStorage.getItem(RELOAD_RESTORE_PANEL_KEY) ?? '');
            sessionStorage.removeItem(RELOAD_RESTORE_PANEL_KEY);
            if (Number.isFinite(savedAt) && Date.now() - savedAt < RELOAD_RESTORE_TTL_MS) {
              const layout = ctx.get<ClientLayoutService>('layout');
              if (layout && layout.panelInfo?.getSnapshot().activePanelId !== STUDIO_PANEL_ID) {
                layout.selectPanel(STUDIO_PANEL_ID);
              }
            }
          }
        } catch {
          // ignore storage/layout errors
        }

        return () => {
          try {
            const layout = ctx.get<ClientLayoutService>('layout');
            if (
              typeof sessionStorage !== 'undefined' &&
              layout?.panelInfo?.getSnapshot().activePanelId === STUDIO_PANEL_ID
            ) {
              sessionStorage.setItem(RELOAD_RESTORE_PANEL_KEY, String(Date.now()));
            }
          } catch {
            // ignore storage errors
          }
          disposeSidebarRightBridge();
          disposeSettingsIcon();
          disposeSettingsSection();
          disposeConv();
          disposeSidebar();
          disposeMain();
          releaseRetainedSessionReferences();
          styleEl.remove();
        };
      }, 'dsh-pixel-manager-panel-client');
    }
  };
}
