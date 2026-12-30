import type { ReactElementLike, ReactRuntime } from './types.js';
import {
  PROVIDER_MARK_ASSETS,
  type ProviderMarkAsset,
  type ProviderMarkKey
} from './provider-icons.data.js';
import {
  PROVIDER_MARK_ALIASES,
  PROVIDER_MARK_FUZZY_MATCHERS
} from './provider-icons.mapping.js';

// Single provider-icon registry for the PM panel. All picker surfaces (trigger,
// provider rail, group heading) call renderProviderIcon so the brand mapping and
// tile styling cannot drift between call sites. The vendored vectors and matcher
// tables are generated from @local/model-manager by scripts/sync-provider-icons.mjs;
// see THIRD_PARTY_NOTICES.md for provenance and license notices.

const FALLBACK_MONOGRAM = 'M';
const SVG_DATA_PREFIX = 'data:image/svg+xml;base64,';

const dataUrlCache = new Map<string, string>();

function svgDataUrl(svg: string): string {
  const cached = dataUrlCache.get(svg);
  if (cached !== undefined) return cached;
  const url = `${SVG_DATA_PREFIX}${btoa(svg)}`;
  dataUrlCache.set(svg, url);
  return url;
}

function isProviderMarkKey(candidate: string): candidate is ProviderMarkKey {
  return Object.prototype.hasOwnProperty.call(PROVIDER_MARK_ASSETS, candidate);
}

/**
 * Resolve a provider to a brand mark key, mirroring the model-manager picker:
 * exact provider id -> alias table -> ordered keyword matchers over "id + display name".
 */
function resolveProviderMarkKey(providerId: string, providerName: string): ProviderMarkKey | undefined {
  const id = (providerId ?? '').trim();
  if (isProviderMarkKey(id)) return id;
  const alias = PROVIDER_MARK_ALIASES[id];
  if (alias !== undefined) return alias;

  const haystack = `${providerId ?? ''} ${providerName ?? ''}`.toLowerCase();
  for (const [needle, key] of PROVIDER_MARK_FUZZY_MATCHERS) {
    if (haystack.includes(needle)) return key;
  }
  return undefined;
}

function resolveMonogram(providerId: string, providerName: string): string {
  const source = (providerName || providerId || FALLBACK_MONOGRAM).trim();
  const first = Array.from(source)[0];
  return (first ?? FALLBACK_MONOGRAM).toUpperCase();
}

function iconSize(size: number): number {
  return Number.isFinite(size) && size > 0 ? Math.round(size) : 18;
}

function tileRadius(size: number): number {
  return Math.max(4, Math.round(size * 0.27));
}

function brandMark(
  React: ReactRuntime,
  key: ProviderMarkKey,
  asset: ProviderMarkAsset,
  size: number
): ReactElementLike {
  const h = React.createElement;
  const tone = asset.ink === 'color' ? '' : ` pm-studio-provider-mark--${asset.ink}-ink`;
  const logoClass = 'pm-studio-provider-mark-logo';
  const common = {
    alt: '',
    'aria-hidden': 'true',
    draggable: false
  };
  const logos: ReactElementLike[] = [];
  if (asset.lightSvg !== undefined) {
    // Dark-theme artwork stays the default; light-theme recolor is toggled by CSS so
    // white-ink marks stay legible on a light tile.
    logos.push(
      h('img', { ...common, className: `${logoClass} ${logoClass}--dark`, src: svgDataUrl(asset.svg) }),
      h('img', { ...common, className: `${logoClass} ${logoClass}--light`, src: svgDataUrl(asset.lightSvg) })
    );
  } else {
    logos.push(h('img', { ...common, className: logoClass, src: svgDataUrl(asset.svg) }));
  }
  return h(
    'span',
    {
      className: `pm-studio-provider-mark pm-studio-provider-mark--brand${tone}`,
      style: { width: `${size}px`, height: `${size}px`, borderRadius: `${tileRadius(size)}px` },
      'data-pm-provider-mark': key,
      'data-pm-provider-mark-kind': 'brand',
      'aria-hidden': 'true'
    },
    ...logos
  );
}

function monogramMark(React: ReactRuntime, providerId: string, providerName: string, size: number): ReactElementLike {
  const h = React.createElement;
  return h(
    'span',
    {
      className: 'pm-studio-provider-mark pm-studio-provider-mark--monogram pm-studio-mp-monogram',
      style: {
        width: `${size}px`,
        height: `${size}px`,
        borderRadius: `${tileRadius(size)}px`,
        fontSize: `${Math.max(9, Math.round(size * 0.46))}px`
      },
      'data-pm-provider-mark': 'monogram',
      'data-pm-provider-mark-kind': 'monogram',
      'aria-hidden': 'true'
    },
    resolveMonogram(providerId, providerName)
  );
}

/**
 * Render one provider icon inside the shared rounded tile. Known providers get their
 * registered brand mark; anything else gets a deterministic monogram that keeps the
 * same tile geometry, so unknown/stale providers never look broken or shift layout.
 */
export function renderProviderIcon(
  React: ReactRuntime,
  providerId: string,
  providerName: string,
  size = 18
): ReactElementLike {
  const resolvedSize = iconSize(size);
  const key = resolveProviderMarkKey(providerId, providerName);
  if (key !== undefined) {
    return brandMark(React, key, PROVIDER_MARK_ASSETS[key], resolvedSize);
  }
  return monogramMark(React, providerId, providerName, resolvedSize);
}
