import { reportQuickQaViewing } from './api.js';

/** Heartbeat while the pane stays open and visible (covers plain "opened / visible" without interaction). */
const VIEWING_HEARTBEAT_MS = 30_000;
/** Real interactions (scroll / wheel / pointer / keyboard / focus) refresh at most this often. */
const VIEWING_INTERACTION_THROTTLE_MS = 5_000;
const INTERACTION_EVENTS = ['scroll', 'wheel', 'pointerdown', 'keydown', 'focusin'] as const;

export interface SessionViewingReporter {
  dispose(): void;
}

function isDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

/** Locate the mounted embedded conversation root of one session (never a global query by id shape). */
export function findSessionConversationRoot(sessionId: string): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const nodes = document.querySelectorAll('[data-pixel-studio-session]');
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node instanceof HTMLElement && node.getAttribute('data-pixel-studio-session') === sessionId) {
      return node;
    }
  }
  return null;
}

/**
 * Report that the user is actively viewing a session: immediately on open, whenever the tab becomes
 * visible again, on real interactions inside the conversation (scroll / wheel / pointer / keyboard /
 * focus, throttled) and on a periodic heartbeat while the pane stays open and visible.
 */
export function startSessionViewingReporter(
  sessionId: string,
  resolveContainer: () => HTMLElement | null
): SessionViewingReporter {
  let disposed = false;
  let lastReportedAt = 0;
  let container: HTMLElement | null = null;

  const report = (force: boolean): void => {
    if (disposed) return;
    const now = Date.now();
    if (!force && now - lastReportedAt < VIEWING_INTERACTION_THROTTLE_MS) return;
    lastReportedAt = now;
    void reportQuickQaViewing(sessionId).catch(() => undefined);
  };

  const onInteraction = (): void => {
    if (!isDocumentVisible()) return;
    report(false);
  };

  const onVisibility = (): void => {
    if (isDocumentVisible()) report(true);
  };

  const unbind = (): void => {
    if (!container) return;
    for (const type of INTERACTION_EVENTS) {
      container.removeEventListener(type, onInteraction, true);
    }
    container = null;
  };

  const bind = (): void => {
    const next = resolveContainer();
    if (next === container) return;
    unbind();
    if (!next) return;
    container = next;
    for (const type of INTERACTION_EVENTS) {
      next.addEventListener(type, onInteraction, { capture: true, passive: true });
    }
  };

  bind();
  report(true);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
  if (typeof window !== 'undefined') window.addEventListener('focus', onVisibility);
  const heartbeat = setInterval(() => {
    if (disposed) return;
    bind();
    if (!isDocumentVisible()) return;
    if (container && !container.isConnected) return;
    report(true);
  }, VIEWING_HEARTBEAT_MS);

  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearInterval(heartbeat);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      if (typeof window !== 'undefined') window.removeEventListener('focus', onVisibility);
      unbind();
    }
  };
}
