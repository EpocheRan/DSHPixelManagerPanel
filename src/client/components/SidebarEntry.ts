import { renderIcon } from '../icons.js';
import type {
  ClientContext,
  ClientLayoutService,
  ReactElementLike,
  ReactRuntime,
  SidebarActionSlotProps
} from '../types.js';

export const STUDIO_PANEL_ID = 'pixel-studio';

export function createSidebarEntryComponent(React: ReactRuntime, ctx: ClientContext) {
  const h = React.createElement;

  return function PixelStudioSidebarEntry(props: SidebarActionSlotProps): ReactElementLike {
    const wide = props.wide !== false;
    const isActive = props.usePanelInfo
      ? props.usePanelInfo((info) => info?.activePanelId === STUDIO_PANEL_ID)
      : false;

    const handleToggle = () => {
      const layout = ctx.get<ClientLayoutService>('layout');
      if (!layout) return;
      layout.selectPanel(isActive ? null : STUDIO_PANEL_ID);
    };

    return h(
      'div',
      { className: 'pm-studio-sidebar-wrap' },
      props.children ?? null,
      h(
        'button',
        {
          type: 'button',
          className: `pm-studio-nav-btn${isActive ? ' active' : ''}${wide ? '' : ' narrow'}`,
          title: '虚拟工作室',
          'aria-label': '虚拟工作室',
          'aria-pressed': isActive,
          onClick: handleToggle
        },
        renderIcon(React, 'studio', wide ? 15 : 17, isActive ? 'var(--dsw-alias-state-business-primary, #4e8ef7)' : 'currentColor'),
        wide ? h('span', null, '虚拟工作室') : null
      )
    );
  };
}
