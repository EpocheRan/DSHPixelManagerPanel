import type { StudioScalePreset, StudioUiState } from '../contracts/office-panel.schema.js';

export const STUDIO_UI_STATE_STORAGE_KEY = 'dsh.pixel-studio.ui-state';
export const LEGACY_DRAWER_HEIGHT_STORAGE_KEY = 'dsh-pixel-pm-drawer-height';

export const STUDIO_SCALE_PRESETS: readonly StudioScalePreset[] = [1.45, 1.75, 2.15];
export const STUDIO_DEFAULT_SCALE: StudioScalePreset = 1.75;

export const DRAWER_MIN_HEIGHT = 44;
export const DRAWER_MIN_EXPANDED_HEIGHT = 120;
export const DRAWER_DEFAULT_EXPANDED_HEIGHT = 250;
export const DRAWER_MAX_SAVED_HEIGHT = 900;
export const DRAWER_FALLBACK_MAX_HEIGHT = 480;

const STUDIO_HEADER_RESERVE = 40;
const STUDIO_CANVAS_MIN_RESERVE = 120;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const DEFAULT_STUDIO_UI_STATE: StudioUiState = {
  version: 1,
  pixelScale: STUDIO_DEFAULT_SCALE,
  drawerExpanded: false,
  drawerExpandedHeight: DRAWER_DEFAULT_EXPANDED_HEIGHT,
  pmHistorySegmentBannerDismissed: false
};

let memoryFallbackState: StudioUiState | null = null;
const studioUiStateListeners = new Set<(state: StudioUiState) => void>();

function notifyStudioUiStateListeners(state: StudioUiState): void {
  for (const listener of studioUiStateListeners) {
    try {
      listener(state);
    } catch {
      // ignore subscriber failure
    }
  }
}

function getBrowserStorage(): StorageLike | null {
  try {
    if (typeof localStorage !== 'undefined' && localStorage !== null) {
      return localStorage;
    }
  } catch {
    // ignore storage access restriction
  }
  return null;
}

export function normalizeStudioScale(raw: unknown): StudioScalePreset | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  for (const preset of STUDIO_SCALE_PRESETS) {
    if (Math.abs(raw - preset) < 0.05) {
      return preset;
    }
  }
  return null;
}

export function sanitizePersistedDrawerHeight(raw: unknown): number | null {
  let num: number;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'string' && raw.trim().length > 0) {
    num = Number(raw.trim());
  } else {
    return null;
  }
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.max(DRAWER_MIN_EXPANDED_HEIGHT, Math.min(DRAWER_MAX_SAVED_HEIGHT, Math.round(num)));
}

export function computeDrawerMaxExpandedHeight(containerHeight: number | null | undefined): number {
  if (
    typeof containerHeight !== 'number' ||
    !Number.isFinite(containerHeight) ||
    containerHeight <= DRAWER_MIN_HEIGHT
  ) {
    return DRAWER_FALLBACK_MAX_HEIGHT;
  }
  const belowHeader = Math.max(DRAWER_MIN_HEIGHT, Math.floor(containerHeight - STUDIO_HEADER_RESERVE));
  const canvasReserve = Math.min(STUDIO_CANVAS_MIN_RESERVE, Math.round(belowHeader * 0.25));
  const canvasSafeMax = Math.max(DRAWER_MIN_HEIGHT, belowHeader - canvasReserve);
  const ratioMax = Math.max(DRAWER_MIN_HEIGHT, Math.round((containerHeight - DRAWER_MIN_HEIGHT) * 0.85));
  return Math.min(DRAWER_MAX_SAVED_HEIGHT, canvasSafeMax, ratioMax);
}

export function clampDrawerExpandedHeight(
  desiredHeight: number,
  containerHeight: number | null | undefined
): number {
  const maxH = computeDrawerMaxExpandedHeight(containerHeight);
  const minH = Math.min(DRAWER_MIN_EXPANDED_HEIGHT, maxH);
  const safeDesired =
    Number.isFinite(desiredHeight) && desiredHeight > 0
      ? Math.round(desiredHeight)
      : DRAWER_DEFAULT_EXPANDED_HEIGHT;
  return Math.max(minH, Math.min(maxH, safeDesired));
}

export function loadLegacyDrawerHeight(storage?: StorageLike | null): number {
  const target = storage !== undefined ? storage : getBrowserStorage();
  if (!target) return DRAWER_DEFAULT_EXPANDED_HEIGHT;
  try {
    const raw = target.getItem(LEGACY_DRAWER_HEIGHT_STORAGE_KEY);
    return sanitizePersistedDrawerHeight(raw) ?? DRAWER_DEFAULT_EXPANDED_HEIGHT;
  } catch {
    return DRAWER_DEFAULT_EXPANDED_HEIGHT;
  }
}

export function saveLegacyDrawerHeight(height: number, storage?: StorageLike | null): number {
  const sanitized = sanitizePersistedDrawerHeight(height) ?? DRAWER_DEFAULT_EXPANDED_HEIGHT;
  const target = storage !== undefined ? storage : getBrowserStorage();
  if (target) {
    try {
      target.setItem(LEGACY_DRAWER_HEIGHT_STORAGE_KEY, String(sanitized));
    } catch {
      // ignore storage write restriction
    }
  }
  return sanitized;
}

export function loadStudioUiState(storage?: StorageLike | null): StudioUiState {
  const target = storage !== undefined ? storage : getBrowserStorage();
  if (!target) {
    return memoryFallbackState ?? DEFAULT_STUDIO_UI_STATE;
  }

  let rawUnified: string | null = null;
  let rawLegacy: string | null = null;
  try {
    rawUnified = target.getItem(STUDIO_UI_STATE_STORAGE_KEY);
    rawLegacy = target.getItem(LEGACY_DRAWER_HEIGHT_STORAGE_KEY);
  } catch {
    return memoryFallbackState ?? DEFAULT_STUDIO_UI_STATE;
  }

  const legacyHeight = sanitizePersistedDrawerHeight(rawLegacy);

  if (rawUnified) {
    try {
      const parsed: unknown = JSON.parse(rawUnified);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const pixelScale = normalizeStudioScale(record['pixelScale']) ?? STUDIO_DEFAULT_SCALE;
        const drawerExpanded =
          typeof record['drawerExpanded'] === 'boolean' ? record['drawerExpanded'] : false;
        const drawerExpandedHeight =
          sanitizePersistedDrawerHeight(record['drawerExpandedHeight']) ??
          legacyHeight ??
          DRAWER_DEFAULT_EXPANDED_HEIGHT;
        const pmHistorySegmentBannerDismissed =
          typeof record['pmHistorySegmentBannerDismissed'] === 'boolean'
            ? record['pmHistorySegmentBannerDismissed']
            : false;
        return {
          version: 1,
          pixelScale,
          drawerExpanded,
          drawerExpandedHeight,
          pmHistorySegmentBannerDismissed
        };
      }
    } catch {
      // fall through to legacy/default fallback
    }
  }

  return {
    version: 1,
    pixelScale: STUDIO_DEFAULT_SCALE,
    drawerExpanded: false,
    drawerExpandedHeight: legacyHeight ?? DRAWER_DEFAULT_EXPANDED_HEIGHT,
    pmHistorySegmentBannerDismissed: false
  };
}

export function saveStudioUiState(
  next: StudioUiState,
  options?: { readonly storage?: StorageLike | null; readonly syncLegacyDrawerHeight?: boolean }
): StudioUiState {
  const normalized: StudioUiState = {
    version: 1,
    pixelScale: normalizeStudioScale(next.pixelScale) ?? STUDIO_DEFAULT_SCALE,
    drawerExpanded: Boolean(next.drawerExpanded),
    drawerExpandedHeight:
      sanitizePersistedDrawerHeight(next.drawerExpandedHeight) ?? DRAWER_DEFAULT_EXPANDED_HEIGHT,
    pmHistorySegmentBannerDismissed: Boolean(next.pmHistorySegmentBannerDismissed)
  };
  memoryFallbackState = normalized;

  const useBrowserStorage = options?.storage === undefined;
  const target = useBrowserStorage ? getBrowserStorage() : options.storage;
  if (target) {
    try {
      target.setItem(STUDIO_UI_STATE_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // ignore storage write restriction
    }
    if (options?.syncLegacyDrawerHeight !== false) {
      try {
        target.setItem(LEGACY_DRAWER_HEIGHT_STORAGE_KEY, String(normalized.drawerExpandedHeight));
      } catch {
        // ignore storage write restriction
      }
    }
  }
  if (useBrowserStorage) {
    notifyStudioUiStateListeners(normalized);
  }
  return normalized;
}

export function setPmHistorySegmentBannerDismissed(
  dismissed: boolean,
  options?: { readonly storage?: StorageLike | null }
): StudioUiState {
  const current = loadStudioUiState(options?.storage);
  return saveStudioUiState(
    {
      ...current,
      pmHistorySegmentBannerDismissed: Boolean(dismissed)
    },
    {
      ...(options?.storage !== undefined ? { storage: options.storage } : {}),
      syncLegacyDrawerHeight: false
    }
  );
}

export function subscribeStudioUiState(listener: (state: StudioUiState) => void): () => void {
  studioUiStateListeners.add(listener);
  const handleStorage = (ev: StorageEvent) => {
    if (ev.key !== null && ev.key !== STUDIO_UI_STATE_STORAGE_KEY) return;
    try {
      listener(loadStudioUiState());
    } catch {
      // ignore subscriber failure
    }
  };
  const hasWindowStorage =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  if (hasWindowStorage) {
    window.addEventListener('storage', handleStorage);
  }
  return () => {
    studioUiStateListeners.delete(listener);
    if (hasWindowStorage) {
      window.removeEventListener('storage', handleStorage);
    }
  };
}
