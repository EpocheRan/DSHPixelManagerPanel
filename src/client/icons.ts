import type { ReactElementLike, ReactRuntime } from './types.js';

export type IconName =
  | 'studio'
  | 'alert'
  | 'help'
  | 'check'
  | 'checkCircle'
  | 'activity'
  | 'branch'
  | 'gitMerge'
  | 'layers'
  | 'message'
  | 'external'
  | 'chevUp'
  | 'chevDown'
  | 'chevLeft'
  | 'chevRight'
  | 'plus'
  | 'close'
  | 'refresh'
  | 'search'
  | 'filter'
  | 'file'
  | 'fileText'
  | 'globe'
  | 'image'
  | 'table'
  | 'copy'
  | 'folder'
  | 'restore'
  | 'trash'
  | 'panelRight'
  | 'clock'
  | 'eye'
  | 'bell'
  | 'user'
  | 'pm'
  | 'archive';

export function renderIcon(
  React: ReactRuntime,
  name: IconName,
  size = 14,
  color = 'currentColor'
): ReactElementLike {
  const h = React.createElement;
  const svgProps: Record<string, unknown> = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: color,
    strokeWidth: 1.9,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    style: { display: 'inline-block', flexShrink: 0, verticalAlign: 'middle' }
  };

  switch (name) {
    case 'studio':
      return h(
        'svg',
        svgProps,
        h('rect', { x: 3, y: 3, width: 8, height: 8, rx: 1.5 }),
        h('rect', { x: 13, y: 3, width: 8, height: 8, rx: 1.5 }),
        h('rect', { x: 3, y: 13, width: 8, height: 8, rx: 1.5 }),
        h('rect', { x: 13, y: 13, width: 8, height: 8, rx: 1.5 })
      );
    case 'alert':
      return h(
        'svg',
        svgProps,
        h('circle', { cx: 12, cy: 12, r: 9 }),
        h('line', { x1: 12, y1: 8, x2: 12, y2: 12.5 }),
        h('line', { x1: 12, y1: 16, x2: 12.01, y2: 16 })
      );
    case 'help':
      return h(
        'svg',
        svgProps,
        h('circle', { cx: 12, cy: 12, r: 9 }),
        h('path', { d: 'M9.5 9.5a2.5 2.5 0 0 1 4.8.8c0 1.7-2.3 2.1-2.3 3.2' }),
        h('line', { x1: 12, y1: 16.5, x2: 12.01, y2: 16.5 })
      );
    case 'check':
      return h('svg', svgProps, h('polyline', { points: '20 6 9 17 4 12' }));
    case 'checkCircle':
      return h(
        'svg',
        svgProps,
        h('path', { d: 'M22 11.08V12a10 10 0 1 1-5.93-9.14' }),
        h('polyline', { points: '22 4 12 14.01 9 11.01' })
      );
    case 'activity':
      return h('svg', svgProps, h('polyline', { points: '22 12 18 12 15 20 9 4 6 12 2 12' }));
    case 'branch':
      return h(
        'svg',
        svgProps,
        h('circle', { cx: 18, cy: 18, r: 3 }),
        h('circle', { cx: 6, cy: 6, r: 3 }),
        h('path', { d: 'M13 6h3a2 2 0 0 1 2 2v7' }),
        h('line', { x1: 6, y1: 9, x2: 6, y2: 21 })
      );
    case 'gitMerge':
      return h(
        'svg',
        svgProps,
        h('circle', { cx: 18, cy: 18, r: 3 }),
        h('circle', { cx: 6, cy: 6, r: 3 }),
        h('path', { d: 'M6 21V9a9 9 0 0 0 9 9' })
      );
    case 'layers':
      return h(
        'svg',
        svgProps,
        h('path', { d: 'M12 2L2 7l10 5 10-5-10-5z' }),
        h('polyline', { points: '2 17 12 22 22 17' }),
        h('polyline', { points: '2 12 12 17 22 12' })
      );
    case 'message':
      return h(
        'svg',
        svgProps,
        h('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' })
      );
    case 'external':
      return h(
        'svg',
        svgProps,
        h('path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }),
        h('polyline', { points: '15 3 21 3 21 9' }),
        h('line', { x1: 10, y1: 14, x2: 21, y2: 3 })
      );
    case 'chevUp':
      return h('svg', svgProps, h('polyline', { points: '18 15 12 9 6 15' }));
    case 'chevDown':
      return h('svg', svgProps, h('polyline', { points: '6 9 12 15 18 9' }));
    case 'chevLeft':
      return h('svg', svgProps, h('polyline', { points: '15 18 9 12 15 6' }));
    case 'chevRight':
      return h('svg', svgProps, h('polyline', { points: '9 18 15 12 9 6' }));
    case 'plus':
      return h(
        'svg',
        svgProps,
        h('line', { x1: 12, y1: 5, x2: 12, y2: 19 }),
        h('line', { x1: 5, y1: 12, x2: 19, y2: 12 })
      );
    case 'close':
      return h(
        'svg',
        svgProps,
        h('line', { x1: 18, y1: 6, x2: 6, y2: 18 }),
        h('line', { x1: 6, y1: 6, x2: 18, y2: 18 })
      );
    case 'refresh':
      return h(
        'svg',
        svgProps,
        h('polyline', { points: '23 4 23 10 17 10' }),
        h('path', { d: 'M20.49 15a9 9 0 1 1-2.12-9.36L23 10' })
      );
    case 'search':
      return h(
        'svg',
        svgProps,
        h('circle', { cx: 11, cy: 11, r: 7 }),
        h('line', { x1: 21, y1: 21, x2: 16.65, y2: 16.65 })
      );
    case 'filter':
      return h('svg', svgProps, h('path', { d: 'M22 3H2l8 9.46V19l4 2v-8.54L22 3z' }));
    case 'file':
      return h(
        'svg',
        svgProps,
        h('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }),
        h('polyline', { points: '14 2 14 8 20 8' })
      );
    case 'fileText':
      return h(
        'svg',
        svgProps,
        h('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }),
        h('polyline', { points: '14 2 14 8 20 8' }),
        h('line', { x1: 16, y1: 13, x2: 8, y2: 13 }),
        h('line', { x1: 16, y1: 17, x2: 8, y2: 17 })
      );
    case 'globe':
      return h(
        'svg',
        svgProps,
        h('circle', { cx: 12, cy: 12, r: 9 }),
        h('line', { x1: 3, y1: 12, x2: 21, y2: 12 }),
        h('path', { d: 'M12 3a14.5 14.5 0 0 1 0 18a14.5 14.5 0 0 1 0-18z' })
      );
    case 'image':
      return h(
        'svg',
        svgProps,
        h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }),
        h('circle', { cx: 8.5, cy: 8.5, r: 1.5 }),
        h('polyline', { points: '21 15 16 10 5 21' })
      );
    case 'table':
      return h(
        'svg',
        svgProps,
        h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }),
        h('line', { x1: 3, y1: 9, x2: 21, y2: 9 }),
        h('line', { x1: 3, y1: 15, x2: 21, y2: 15 }),
        h('line', { x1: 9, y1: 9, x2: 9, y2: 21 })
      );
    case 'copy':
      return h(
        'svg',
        svgProps,
        h('rect', { x: 9, y: 9, width: 13, height: 13, rx: 2 }),
        h('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' })
      );
    case 'folder':
      return h(
        'svg',
        svgProps,
        h('path', { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' })
      );
    case 'restore':
      return h(
        'svg',
        svgProps,
        h('polyline', { points: '1 4 1 10 7 10' }),
        h('path', { d: 'M3.51 15a9 9 0 1 0 2.13-9.36L1 10' })
      );
    case 'trash':
      return h(
        'svg',
        svgProps,
        h('polyline', { points: '3 6 5 6 21 6' }),
        h('path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }),
        h('path', { d: 'M10 11v6' }),
        h('path', { d: 'M14 11v6' })
      );
    case 'panelRight':
      return h(
        'svg',
        svgProps,
        h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }),
        h('line', { x1: 15, y1: 3, x2: 15, y2: 21 })
      );
    case 'clock':
      return h(
        'svg',
        svgProps,
        h('circle', { cx: 12, cy: 12, r: 9 }),
        h('polyline', { points: '12 7 12 12 15.5 14' })
      );
    case 'eye':
      return h(
        'svg',
        svgProps,
        h('path', { d: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z' }),
        h('circle', { cx: 12, cy: 12, r: 3 })
      );
    case 'bell':
      return h(
        'svg',
        svgProps,
        h('path', { d: 'M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9' }),
        h('path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' })
      );
    case 'user':
      return h(
        'svg',
        svgProps,
        h('path', { d: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2' }),
        h('circle', { cx: 12, cy: 7, r: 4 })
      );
    case 'pm':
      return h(
        'svg',
        svgProps,
        h('rect', { x: 3, y: 4, width: 18, height: 14, rx: 3 }),
        h('line', { x1: 8, y1: 21, x2: 16, y2: 21 }),
        h('line', { x1: 12, y1: 18, x2: 12, y2: 21 })
      );
    case 'archive':
      return h(
        'svg',
        svgProps,
        h('rect', { x: 3, y: 4, width: 18, height: 5, rx: 1 }),
        h('path', { d: 'M5 9v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9' }),
        h('line', { x1: 10, y1: 14, x2: 14, y2: 14 })
      );
  }
}
