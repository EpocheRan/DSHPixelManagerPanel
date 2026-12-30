import type { PmToolPolicy } from '../contracts/office-panel.schema.js';

export const DEFAULT_PM_TOOL_POLICY: PmToolPolicy = 'full_access';

/**
 * Authorized read-only write-tool boundary for Quick Q&A (`kind === 'qa'`).
 * Authorization basis:
 * - docs/adr/0003-pm-session-governance-and-worktree.md §3
 * - openspec/specs/pm-session-governance/spec.md (桌旁只读调研问答)
 * Lifted immediately when the user clicks "转入工位" (`promoteQuickQaToDesk`).
 */
export const QA_DENY_WRITE_TOOLS = [
  'write',
  'edit',
  'apply_patch',
  'pwsh',
  'subagent',
  'subagent_fork',
  'cua_run_code',
  'enter_worktree',
  'exit_worktree',
  'pixel_pm_studio'
] as const;

interface ToolRestrictionFilter {
  readonly allow?: readonly string[];
  readonly deny?: readonly string[];
}

type ToolGuardFn = (execution: { readonly name: string }) => string | undefined;

export interface PmAgentToolPolicyResolution {
  readonly mode: PmToolPolicy;
  readonly restrict: ToolRestrictionFilter | null;
  readonly guard: ToolGuardFn | null;
}

export interface QuickQaToolPolicyResolution {
  readonly mode: 'read_only';
  readonly authorizationBasis: string;
  readonly restrict: ToolRestrictionFilter;
  readonly guard: null;
}

/**
 * Resolve plugin-layer tool policy for a PM agent.
 * Principle: unauthorized restrictions MUST NOT exist — default is `full_access`
 * (zero plugin-layer `tools.restrict`, zero `tools.guard`, full DSH platform tools).
 * Only when the user explicitly opts in to `dispatcher_only` does the plugin restrict
 * PM to `pixel_pm_studio`, with a transparent notice naming the preference toggle.
 *
 * External agent bridge note:
 * - Bridges such as `dsh-agy-link` / `claude-code` / `codex-cli` / `*-acp` may default
 *   `forwardSystemPrompt=false` and expose their own bridge-native tools outside DSH's
 *   `tools.restrict` surface.
 * - For those bridge providers, the plugin automatically injects a lightweight
 *   `pixel-pm-bridge-context` anti-amnesia identity/redline notice (from managed
 *   `prompts/system/pm-bridge-guard.md`) without adding unauthorized DSH tool blocks;
 *   enabling `dispatcher_only` continues to enforce DSH-side tool restriction cleanly.
 */
export function resolvePmAgentToolPolicy(policy?: PmToolPolicy): PmAgentToolPolicyResolution {
  if (policy === 'dispatcher_only') {
    return {
      mode: 'dispatcher_only',
      restrict: { allow: ['pixel_pm_studio'] },
      guard: (execution) =>
        execution.name !== 'pixel_pm_studio'
          ? `当前 PM 已由用户在「项目状态 → PM 协作偏好 → PM 工具权限」显式开启「仅调度」模式（pmToolPolicy=dispatcher_only），暂仅允许调用 pixel_pm_studio（已拦截 ${execution.name}）。如需恢复完整工具权限，请在「PM 协作偏好」中将「PM 工具权限」切回「完全权限」。`
          : undefined
    };
  }
  return {
    mode: 'full_access',
    restrict: null,
    guard: null
  };
}

/**
 * Resolve plugin-layer tool policy for Quick Q&A (`kind === 'qa'`).
 * Preserves the user-designed read-only exploration semantics (ADR-0003 §3) without
 * registering an unauthorized monotonic guard; lifted via disposer on `promoteQuickQaToDesk`.
 */
export function resolveQuickQaToolPolicy(): QuickQaToolPolicyResolution {
  return {
    mode: 'read_only',
    authorizationBasis: 'ADR-0003 §3 & openspec/specs/pm-session-governance/spec.md',
    restrict: { deny: [...QA_DENY_WRITE_TOOLS] },
    guard: null
  };
}
