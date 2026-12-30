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
      : ctx.get<ClientLayoutService>('layout')?.panelInfo?.getSnapshot().activePanelId === STUDIO_PANEL_ID;

    const handleToggle = () => {
      const layout = ctx.get<ClientLayoutService>('layout');
      if (!layout) return;
      layout.selectPanel(isActive ? null : STUDIO_PANEL_ID);
    };

    return h(
      'div',
      { className: `pm-studio-sidebar-wrap${wide ? '' : ' narrow'}` },
      props.children ?? null,
      h(
        'button',
        {
          type: 'button',
          className: `pm-studio-nav-btn${isActive ? ' active' : ''}${wide ? '' : ' narrow'}`,
          'data-pixel-studio-nav': 'entry',
          'data-active': isActive ? 'true' : 'false',
          title: '虚拟工作室',
          'aria-label': '虚拟工作室',
          'aria-current': isActive ? 'page' : undefined,
          onClick: handleToggle
        },
        h(
          'span',
          { className: 'pm-studio-nav-btn-icon', 'aria-hidden': true },
          renderIcon(React, 'studio', wide ? 16 : 18, 'currentColor')
        ),
        wide ? h('span', { className: 'pm-studio-nav-btn-label' }, '虚拟工作室') : null
      )
    );
  };
}
