import type {
  OfficeTask,
  PmLeader,
  PmPreferences,
  WorktreeAcceptanceCard
} from '../contracts/office-panel.schema.js';

type TaskMergeUiPhase = 'none' | 'auto_merging' | 'manual_merge';

export function resolveEffectiveMergePolicy(
  leader: Pick<PmLeader, 'prefOverrides'> | undefined,
  globalPreferences: Pick<PmPreferences, 'mergePolicy'> | undefined
): 'confirm' | 'auto_green' {
  return leader?.prefOverrides?.mergePolicy ?? globalPreferences?.mergePolicy ?? 'auto_green';
}

export function isMergeCardManualActionable(
  card: Pick<
    WorktreeAcceptanceCard,
    'status' | 'conflicts' | 'dirtyBlockers' | 'conflictResolving' | 'autoMerging' | 'autoMergeFallback'
  >,
  mergePolicy: 'confirm' | 'auto_green'
): boolean {
  if (card.status !== 'pending') return false;
  if (mergePolicy === 'confirm') return true;
  if (card.autoMerging === true) return false;
  return (
    card.conflicts > 0 ||
    (card.dirtyBlockers?.length ?? 0) > 0 ||
    card.conflictResolving === true ||
    card.autoMergeFallback === true
  );
}

export function resolveTaskMergeUiPhase(
  task: Pick<OfficeTask, 'status' | 'read' | 'worktree'>,
  leader: Pick<PmLeader, 'prefOverrides' | 'readyWorktrees'> | undefined,
  globalPreferences: Pick<PmPreferences, 'mergePolicy'> | undefined
): TaskMergeUiPhase {
  if (task.status !== 'done' || task.read || !task.worktree) {
    return 'none';
  }
  const wt = task.worktree;
  const mergePolicy = resolveEffectiveMergePolicy(leader, globalPreferences);
  const matchingCard = (leader?.readyWorktrees ?? []).find((c) => c.branch === wt.branch);

  // Already merged or explicitly kept branches never prompt to merge again.
  if (matchingCard && matchingCard.status !== 'pending') {
    return 'none';
  }

  // Active auto_green settle / preflight / auto-commit / merge / dist rebuild pipeline.
  if (mergePolicy === 'auto_green' && (wt.autoMerging === true || matchingCard?.autoMerging === true)) {
    return 'auto_merging';
  }

  if (mergePolicy === 'confirm') {
    const hasCommittedChanges = (wt.committedFiles ?? wt.changedFiles) > 0;
    return wt.waitingMerge || matchingCard?.status === 'pending' || hasCommittedChanges || wt.conflicts > 0
      ? 'manual_merge'
      : 'none';
  }

  // Under auto_green, only surface manual merge CTA when auto-merge fell back / hit conflicts / blockers.
  const needsManualIntervention =
    wt.autoMergeFallback === true ||
    wt.conflicts > 0 ||
    Boolean(matchingCard && isMergeCardManualActionable(matchingCard, 'auto_green'));

  return needsManualIntervention ? 'manual_merge' : 'none';
}

type MergeCardPhase = 'detecting' | 'resolving' | 'verifying' | 'keeping' | 'closure';

export interface MergeCardProgress {
  readonly phase: MergeCardPhase;
  /** The single explanation line shown at a fixed position while this flow is active. */
  readonly text: string;
}

/**
 * Single source of truth for the one explanation line a merge card shows while a flow is
 * active: no status capsules, just this line whose wording follows the current phase.
 */
export function resolveMergeCardProgress(input: {
  readonly card: Pick<
    WorktreeAcceptanceCard,
    'branch' | 'baseBranch' | 'conflicts' | 'conflictResolving' | 'mergeClosure'
  >;
  readonly leaderId: string;
  readonly pending?: {
    readonly pmId: string;
    readonly branch: string;
    readonly kind: 'merge' | 'keep' | 'resolve_conflict';
  } | null;
}): MergeCardProgress | null {
  const { card, leaderId } = input;
  const pending =
    input.pending && input.pending.pmId === leaderId && input.pending.branch === card.branch ? input.pending : null;
  if (card.conflictResolving === true || pending?.kind === 'resolve_conflict') {
    return {
      phase: 'resolving',
      text: `检测到合并冲突，PM 已自动派发工位同步 ${card.baseBranch} 并解决冲突，请稍候…`
    };
  }
  if (card.mergeClosure?.state === 'agent_working') {
    return {
      phase: 'closure',
      text: `PM 已派工位自主收口（${card.mergeClosure.blocker}），完成后自动合并，请稍候…`
    };
  }
  if (pending?.kind === 'keep') {
    return { phase: 'keeping', text: '正在暂缓合并并保留 Worktree，请稍候…' };
  }
  if (pending?.kind === 'merge') {
    return card.conflicts > 0
      ? { phase: 'detecting', text: '正在检测合并冲突，请稍候…' }
      : { phase: 'verifying', text: `正在验证并合并到 ${card.baseBranch}，请稍候…` };
  }
  return null;
}
