/**
 * Shared pure session/task title normalization and priority resolution helpers
 * used by both Host (RuntimeHub / PmEngine / PmStore / WorktreeOrchestrator)
 * and Client (synthesizeDeskTasks) to prevent fallback to generic `会话 <id>`
 * placeholders when a real title, PM dispatch title, or user prompt summary exists.
 */

const PLACEHOLDER_TITLE_RE =
  /^(?:会话\s+[a-z0-9][a-z0-9_-]{3,}|new\s+(?:chat|session)|新对话|新会话|untitled(?:\s+session)?|未命名(?:会话)?)$/i;

function formatShortSessionId(sessionId: string): string {
  const cleaned = sessionId.replace(/^session-/i, '').trim();
  return (cleaned || sessionId).slice(0, 8);
}

export function formatFallbackSessionTitle(sessionId: string): string {
  return `会话 ${formatShortSessionId(sessionId)}`;
}

function isPlaceholderSessionTitle(title: string | null | undefined): boolean {
  const trimmed = typeof title === 'string' ? title.trim() : '';
  if (!trimmed) return true;
  return PLACEHOLDER_TITLE_RE.test(trimmed);
}

export function cleanRealSessionTitle(title: string | null | undefined): string | undefined {
  if (typeof title !== 'string') return undefined;
  const normalized = title.replace(/\s+/g, ' ').trim();
  if (!normalized || isPlaceholderSessionTitle(normalized)) return undefined;
  return normalized.slice(0, 120);
}

export function summarizePromptAsTempTitle(
  promptText: string | null | undefined,
  maxLen = 36
): string | undefined {
  if (typeof promptText !== 'string') return undefined;
  const stripped = promptText
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/\[image attached:[\s\S]*?\]/gi, ' ')
    .trim();
  if (!stripped || stripped.startsWith('[系统自动回传')) return undefined;
  const firstLine = stripped
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s`]+/, '').trim())
    .find((line) => line.length > 0);
  if (!firstLine) return undefined;
  const collapsed = firstLine.replace(/\s+/g, ' ').trim();
  if (!collapsed || isPlaceholderSessionTitle(collapsed)) return undefined;
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export interface TaskTitleSources {
  readonly sessionId: string;
  readonly currentTaskTitle?: string | null;
  readonly sessionTitle?: string | null;
  readonly dispatchedTitle?: string | null;
  readonly promptSummary?: string | null;
}

export function resolveTaskDisplayTitle(sources: TaskTitleSources): string {
  return (
    cleanRealSessionTitle(sources.currentTaskTitle) ??
    cleanRealSessionTitle(sources.sessionTitle) ??
    cleanRealSessionTitle(sources.dispatchedTitle) ??
    summarizePromptAsTempTitle(sources.promptSummary) ??
    formatFallbackSessionTitle(sources.sessionId)
  );
}
