import fs from 'node:fs';
import path from 'node:path';
import type { ArchiveDigest, ArchiveDigestItem, PmMeta } from '../contracts/office-panel.schema.js';
import { formatFallbackSessionTitle } from '../contracts/session-title.js';
import type { PmStore } from '../storage/pm-store.js';
import { SESSION_GOVERNANCE_DEFAULTS } from './context-governor.js';
import type { HostContext, WorkspaceRegistryService } from './dsh-types.js';
import {
  computeSessionDebts,
  type WorkspaceArchiveGovernor,
  type WorkspaceRuntimeStateProvider
} from './workspace-archive-governor.js';

export interface LegacyMigrationPlan {
  readonly archiveId: string;
  readonly createdAt: string;
  readonly emptyShellIds: readonly string[];
  readonly pmDeskIds: readonly string[];
  readonly oldPmSessionIds: readonly string[];
  readonly manualSuggestedIds: readonly string[];
  readonly debtSessionIds: readonly string[];
}

export interface LegacyMigrationReceipt {
  readonly backupId: string;
  readonly archiveId: string;
  readonly completedAt: string;
  readonly archivedEmptyShellIds: readonly string[];
  readonly archivedPmDeskIds: readonly string[];
  readonly archivedOldPmSessionIds: readonly string[];
  readonly manualSuggestedIds: readonly string[];
  readonly debtSessionIds: readonly string[];
}

export interface LegacyMigrationRunResult {
  readonly skipped: boolean;
  readonly backupId?: string;
  readonly receipt?: LegacyMigrationReceipt;
}

export interface LegacyRollbackResult {
  readonly ok: boolean;
  readonly backupId: string;
  readonly unarchivedSessionIds: readonly string[];
  readonly restoredMeta: PmMeta;
}

function formatBackupTimestamp(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/[:.]/g, '-');
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

export class LegacySessionMigrator {
  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore,
    private readonly archiveGovernor: WorkspaceArchiveGovernor
  ) {}

  public diagnose(
    archiveId: string,
    provider: WorkspaceRuntimeStateProvider,
    nowMs = Date.now()
  ): LegacyMigrationPlan {
    const meta = this.store.getMetaByArchiveId(archiveId);
    const nowIso = new Date(nowMs).toISOString();
    if (!meta) {
      return {
        archiveId,
        createdAt: nowIso,
        emptyShellIds: [],
        pmDeskIds: [],
        oldPmSessionIds: [],
        manualSuggestedIds: [],
        debtSessionIds: []
      };
    }

    const archivedPmSet = new Set(meta.archivedPmSessions ?? []);
    const oldPmSessionIds = (meta.previousPmSessionIds ?? []).filter(
      (sid) => Boolean(sid) && sid !== meta.pmSessionId && !archivedPmSet.has(sid)
    );
    const hiddenSet = new Set<string>(
      [
        meta.pmSessionId,
        meta.quickQaSessionId,
        ...(meta.quickQas ?? []).map((q) => q.sessionId),
        ...(meta.previousPmSessionIds ?? []),
        ...(meta.archivedPmSessions ?? [])
      ].filter((id): id is string => Boolean(id))
    );

    const emptyShellIds: string[] = [];
    const pmDeskIds: string[] = [];
    const manualSuggestedIds: string[] = [];
    const debtSessionIds: string[] = [];

    for (const view of provider.listWorkspaceSessions(archiveId)) {
      if (view.archived || hiddenSet.has(view.sessionId)) continue;
      if (meta.sessionLifecycles?.[view.sessionId]?.archivedAt) continue;

      const dispatchedByPm = this.store.isSessionDispatchedByPm(meta, view.sessionId);
      const debts = computeSessionDebts(meta, view, dispatchedByPm);
      if (debts.length > 0) {
        if (debts.includes('error') || debts.includes('unmerged_worktree') || debts.includes('unacknowledged')) {
          debtSessionIds.push(view.sessionId);
        }
        continue;
      }

      if (
        view.blank &&
        (view.createdAtMs === undefined ||
          nowMs - view.createdAtMs >= SESSION_GOVERNANCE_DEFAULTS.emptyShellMinAgeMs)
      ) {
        emptyShellIds.push(view.sessionId);
        continue;
      }

      if (dispatchedByPm) {
        // Never sweep a freshly dispatched/touched desk as a "legacy" old session during first-boot migration:
        // only sessions whose last dispatch/touch is at least 30 minutes old qualify as legacy.
        const lc = meta.sessionLifecycles?.[view.sessionId];
        const touchMs = lc?.lastTouchedAt ? Date.parse(lc.lastTouchedAt) : NaN;
        const dispatchMs = meta.dispatchedSessions?.[view.sessionId]?.dispatchedAt
          ? Date.parse(meta.dispatchedSessions[view.sessionId]!.dispatchedAt)
          : NaN;
        const refMs = Math.max(
          Number.isFinite(touchMs) ? touchMs : 0,
          Number.isFinite(dispatchMs) ? dispatchMs : 0,
          typeof view.createdAtMs === 'number' && Number.isFinite(view.createdAtMs) ? view.createdAtMs : 0
        );
        if (refMs > 0 && nowMs - refMs < SESSION_GOVERNANCE_DEFAULTS.roundSweepGraceMs) {
          continue;
        }
        pmDeskIds.push(view.sessionId);
      } else {
        // User-opened manual sessions: NEVER auto-archived, only listed as suggestions
        // unless the user has already durably dismissed suggestions for this session.
        if (!this.store.isArchiveSuggestionDismissed(meta, view.sessionId)) {
          manualSuggestedIds.push(view.sessionId);
        }
      }
    }

    return {
      archiveId,
      createdAt: nowIso,
      emptyShellIds,
      pmDeskIds,
      oldPmSessionIds,
      manualSuggestedIds,
      debtSessionIds
    };
  }

  /**
   * 4-step idempotent one-time legacy session migration:
   * 1. Diagnose (classify empty shells, PM desks, old PMs, manual suggestions, debts)
   * 2. Backup (`meta.json` + `history/` -> `backups/pre-archive-<ts>/`, write `migration-plan.json`)
   * 3. Execute under workspace lock in strict order: Empty shells -> PM desks -> Old PMs
   *    (re-checking debts immediately before each archive; never deleting readyWorktrees or git worktrees)
   * 4. Write `migration-receipt.json` & surface ArchiveDigest card with rollback backupId
   */
  public async runMigration(params: {
    readonly archiveId: string;
    readonly workspaceName: string;
    readonly provider: WorkspaceRuntimeStateProvider;
    readonly disposeOldPmHandle?: (sessionId: string) => Promise<void>;
    readonly nowMs?: number;
    readonly force?: boolean;
  }): Promise<LegacyMigrationRunResult> {
    const nowMs = params.nowMs ?? Date.now();
    return this.archiveGovernor.withArchiveLock(params.archiveId, async () => {
      const meta = this.store.getMetaByArchiveId(params.archiveId);
      if (!meta) return { skipped: true };
      if (meta.legacyMigrationCompletedAt && !params.force) {
        return { skipped: true, backupId: meta.legacyMigrationBackupId ?? undefined };
      }

      const plan = this.diagnose(params.archiveId, params.provider, nowMs);
      const nowIso = new Date(nowMs).toISOString();
      const hasWork =
        plan.emptyShellIds.length > 0 ||
        plan.pmDeskIds.length > 0 ||
        plan.oldPmSessionIds.length > 0 ||
        plan.manualSuggestedIds.length > 0;

      if (!hasWork) {
        this.store.saveMeta({
          ...meta,
          legacyMigrationCompletedAt: nowIso,
          updatedAt: nowIso
        });
        return { skipped: false };
      }

      // Step 2: Backup meta.json & history/ BEFORE any mutation
      const archiveDir = this.store.findArchiveDir(params.archiveId);
      const backupId = `pre-archive-${formatBackupTimestamp(nowMs)}`;
      const backupDir = path.join(archiveDir, 'backups', backupId);
      fs.mkdirSync(path.join(backupDir, 'history'), { recursive: true });

      const metaSrc = path.join(archiveDir, 'meta.json');
      if (fs.existsSync(metaSrc)) {
        fs.copyFileSync(metaSrc, path.join(backupDir, 'meta.json'));
      }
      const histSrcDir = path.join(archiveDir, 'history');
      if (fs.existsSync(histSrcDir)) {
        for (const entry of fs.readdirSync(histSrcDir)) {
          const srcFile = path.join(histSrcDir, entry);
          if (fs.statSync(srcFile).isFile()) {
            fs.copyFileSync(srcFile, path.join(backupDir, 'history', entry));
          }
        }
      }
      writeJsonAtomic(path.join(backupDir, 'migration-plan.json'), plan);

      // Step 3: Execute in strict order: Empty shells -> PM desks -> Old PM sessions
      const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
      const archivedEmptyShellIds: string[] = [];
      const archivedPmDeskIds: string[] = [];
      const archivedOldPmSessionIds: string[] = [];
      const archivedItems: ArchiveDigestItem[] = [];
      const suggestedItems: ArchiveDigestItem[] = [];
      const debtItems: ArchiveDigestItem[] = [];

      const viewById = new Map(
        params.provider.listWorkspaceSessions(params.archiveId).map((v) => [v.sessionId, v])
      );

      // 3a. Empty shells first
      for (const sid of plan.emptyShellIds) {
        const freshMeta = this.store.getMetaByArchiveId(params.archiveId);
        const freshView = params.provider.getSessionRuntimeView(params.archiveId, sid) ?? viewById.get(sid);
        if (!freshMeta || !freshView || freshView.archived) continue;
        if (computeSessionDebts(freshMeta, freshView, false).length > 0) continue;
        if (wsReg) {
          const ok = await this.archiveGovernor.softArchiveOne(
            params.archiveId,
            sid,
            'migration',
            nowIso,
            wsReg
          );
          if (ok) {
            archivedEmptyShellIds.push(sid);
            archivedItems.push({
              sessionId: sid,
              title: freshView.title || '空白会话 · 0 轮',
              reason: '空壳',
              kind: 'empty'
            });
          }
        }
      }

      // 3b. PM-dispatched old desks (never touches readyWorktrees or git worktree remove)
      for (const sid of plan.pmDeskIds) {
        const freshMeta = this.store.getMetaByArchiveId(params.archiveId);
        const freshView = params.provider.getSessionRuntimeView(params.archiveId, sid) ?? viewById.get(sid);
        if (!freshMeta || !freshView || freshView.archived) continue;
        if (computeSessionDebts(freshMeta, freshView, true).length > 0) continue;
        if (wsReg) {
          const ok = await this.archiveGovernor.softArchiveOne(
            params.archiveId,
            sid,
            'migration',
            nowIso,
            wsReg
          );
          if (ok) {
            archivedPmDeskIds.push(sid);
            archivedItems.push({
              sessionId: sid,
              title: freshView.title,
              reason: '存量迁移',
              kind: 'desk'
            });
          }
        }
      }

      // 3c. Old PM hidden sessions last (seal summary -> archivedPmSessions -> dispose live handle)
      if (plan.oldPmSessionIds.length > 0) {
        const oldPmTimestamps: Record<string, string> = {};
        for (const oldPmId of plan.oldPmSessionIds) {
          const view = viewById.get(oldPmId);
          if (typeof view?.createdAtMs === 'number' && Number.isFinite(view.createdAtMs) && view.createdAtMs > 0) {
            oldPmTimestamps[oldPmId] = new Date(view.createdAtMs).toISOString();
          }
        }
        this.store.archiveOldPmSessions(
          params.archiveId,
          params.workspaceName,
          plan.oldPmSessionIds,
          nowIso,
          oldPmTimestamps
        );
        for (const oldPmId of plan.oldPmSessionIds) {
          archivedOldPmSessionIds.push(oldPmId);
          archivedItems.push({
            sessionId: oldPmId,
            title: `历史 PM 分段 (${oldPmId.replace(/^session-/, '').slice(0, 8)})`,
            reason: '旧 PM 隐藏段',
            kind: 'pm'
          });
          if (params.disposeOldPmHandle) {
            await params.disposeOldPmHandle(oldPmId).catch(() => undefined);
          }
        }
      }

      // Manual sessions -> suggestion only
      for (const sid of plan.manualSuggestedIds) {
        const view = viewById.get(sid);
        suggestedItems.push({
          sessionId: sid,
          title: view?.title ?? formatFallbackSessionTitle(sid),
          reason: '你手开的旧会话 · 建议归档',
          kind: 'manual'
        });
      }

      for (const sid of plan.debtSessionIds) {
        const view = viewById.get(sid);
        debtItems.push({
          sessionId: sid,
          title: view?.title ?? formatFallbackSessionTitle(sid),
          reason: view?.error ? '报错待处理' : view?.hasUnmergedOrDirtyWorktree ? '未合并分支' : '待收悉',
          kind: 'desk'
        });
      }

      // Step 4: Write receipt & surface digest card
      const receipt: LegacyMigrationReceipt = {
        backupId,
        archiveId: params.archiveId,
        completedAt: nowIso,
        archivedEmptyShellIds,
        archivedPmDeskIds,
        archivedOldPmSessionIds,
        manualSuggestedIds: plan.manualSuggestedIds,
        debtSessionIds: plan.debtSessionIds
      };
      writeJsonAtomic(path.join(backupDir, 'migration-receipt.json'), receipt);

      if (archivedItems.length > 0) {
        this.store.recordRecentAutoArchivedItems(params.archiveId, archivedItems, nowIso);
      }

      const latestMeta = this.store.getMetaByArchiveId(params.archiveId);
      if (latestMeta) {
        const suppressAutoArchiveReceipt = this.store.isAutoArchiveDigestSuppressed(params.archiveId);
        const allArchivedWorkspaceIds = suppressAutoArchiveReceipt
          ? []
          : [...archivedEmptyShellIds, ...archivedPmDeskIds];
        const visibleArchivedItems = suppressAutoArchiveReceipt ? [] : archivedItems;
        const digest: ArchiveDigest | null =
          visibleArchivedItems.length > 0 || suggestedItems.length > 0 || debtItems.length > 0
            ? {
                roundId: latestMeta.workRound?.roundId ?? `migration-${nowMs}`,
                archivedSessionIds: allArchivedWorkspaceIds,
                suggestedSessionIds: [...plan.manualSuggestedIds],
                debtSessionIds: [...plan.debtSessionIds],
                archivedItems: visibleArchivedItems,
                suggestedItems,
                debtItems,
                backupId,
                createdAt: nowIso,
                dismissedAt: null
              }
            : latestMeta.archiveDigest ?? null;

        this.store.saveMeta({
          ...latestMeta,
          legacyMigrationCompletedAt: nowIso,
          legacyMigrationBackupId: backupId,
          ...(digest ? { archiveDigest: digest } : {}),
          updatedAt: nowIso
        });
      }

      params.provider.onDigestOrArchiveChanged?.();
      return { skipped: false, backupId, receipt };
    });
  }

  /**
   * One-click full rollback: unarchives every workspace session recorded in `migration-receipt.json`
   * and atomically restores `meta.json` + `history/` from the pre-migration backup.
   */
  public async rollbackMigration(archiveId: string, backupId?: string): Promise<LegacyRollbackResult> {
    return this.archiveGovernor.withArchiveLock(archiveId, async () => {
      const meta = this.store.getMetaByArchiveId(archiveId);
      if (!meta) throw new Error(`Archive not found: ${archiveId}`);
      const resolvedBackupId = backupId || meta.legacyMigrationBackupId;
      if (!resolvedBackupId) {
        throw new Error('没有可回滚的存量迁移备份');
      }
      const archiveDir = this.store.findArchiveDir(archiveId);
      const backupDir = path.join(archiveDir, 'backups', resolvedBackupId);
      const receiptPath = path.join(backupDir, 'migration-receipt.json');
      if (!fs.existsSync(backupDir) || !fs.existsSync(receiptPath)) {
        throw new Error(`找不到迁移备份或回执：${resolvedBackupId}`);
      }

      const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as LegacyMigrationReceipt;
      const wsReg = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
      const toUnarchive = [...receipt.archivedEmptyShellIds, ...receipt.archivedPmDeskIds];
      const unarchivedSessionIds: string[] = [];

      if (wsReg) {
        for (const sid of toUnarchive) {
          try {
            await wsReg.unarchiveSession(sid);
            unarchivedSessionIds.push(sid);
          } catch {
            // Continue unarchiving remaining sessions
          }
        }
      }

      const restoredMeta = this.store.restoreArchiveFilesFromBackup(archiveId, backupDir);
      return {
        ok: true,
        backupId: resolvedBackupId,
        unarchivedSessionIds,
        restoredMeta
      };
    });
  }
}
