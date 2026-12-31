import crypto from 'node:crypto';
import type { ProjectContractState } from '../contracts/office-panel.schema.js';
import type { PmStore } from '../storage/pm-store.js';
import { ResourceGovernor, TOKEN_BUDGET_DEFAULTS } from './resource-governor.js';

interface ConsumerSeenSnapshot {
  readonly rev: number;
  readonly whiteboardHash: string;
  readonly conventionsHash: string;
  readonly memoryHash: string;
  readonly acceptanceHash: string;
}

export interface IncrementalContractPromptResult {
  readonly rev: number;
  readonly changed: boolean;
  readonly text: string;
}

export interface ContractSnapshotView {
  readonly rev: number;
  readonly updatedAt: string;
  readonly whiteboard: string;
  readonly projectMd: string;
  readonly memoryMd: string;
  readonly acceptanceByTask: Readonly<Record<string, string>>;
}

function sha256Short(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

function hashAcceptanceMap(map: Readonly<Record<string, string>> | undefined): string {
  if (!map) return sha256Short('');
  const entries = Object.keys(map)
    .sort()
    .map((k) => `${k}=${map[k] ?? ''}`);
  return sha256Short(entries.join('\n'));
}

/**
 * Versioned Contract Registry unifying Whiteboard, Conventions (`project.md`),
 * Long-term Memory (`memory.md`), and Task Acceptance Criteria under a single
 * monotonic `contractRev`.
 *
 * Eliminates repeated 2,100-char prompt dumping on unchanged turns while ensuring
 * updates propagate incrementally to PM and compactly to workers.
 */
export class ContractRegistry {
  private readonly seenByConsumer = new Map<string, ConsumerSeenSnapshot>();

  constructor(
    private readonly store: PmStore,
    private readonly resourceGovernor: ResourceGovernor
  ) {}

  public syncAndGetSnapshot(archiveId: string): ContractSnapshotView {
    const meta = this.store.getMetaByArchiveId(archiveId);
    const projectMd = this.store.readManagedFile(archiveId, 'project.md');
    const memoryMd = this.store.readManagedFile(archiveId, 'memory.md');
    const existing = meta?.contractState;
    const whiteboard = existing?.whiteboard ?? '';
    const acceptanceByTask = existing?.acceptanceByTask ?? {};

    const whiteboardHash = sha256Short(whiteboard);
    const conventionsHash = sha256Short(projectMd);
    const memoryHash = sha256Short(memoryMd);
    const acceptanceHash = hashAcceptanceMap(acceptanceByTask);

    const hasHashChanged =
      !existing ||
      existing.whiteboardHash !== whiteboardHash ||
      existing.conventionsHash !== conventionsHash ||
      existing.memoryHash !== memoryHash ||
      (existing.acceptanceHash ?? sha256Short('')) !== acceptanceHash;

    let effective: ProjectContractState;
    if (hasHashChanged) {
      effective = {
        rev: (existing?.rev ?? 0) + 1,
        updatedAt: new Date().toISOString(),
        whiteboard,
        whiteboardHash,
        conventionsHash,
        memoryHash,
        ...(Object.keys(acceptanceByTask).length > 0 ? { acceptanceByTask } : {}),
        acceptanceHash
      };
      this.store.updateContractState(archiveId, effective);
    } else {
      effective = existing;
    }

    return {
      rev: effective.rev,
      updatedAt: effective.updatedAt,
      whiteboard,
      projectMd,
      memoryMd,
      acceptanceByTask
    };
  }

  public async updateWhiteboard(archiveId: string, content: string): Promise<ContractSnapshotView> {
    return this.resourceGovernor.withContractWriteLock(archiveId, async () => {
      const normalized = content.trim().slice(0, 4000);
      const current = this.syncAndGetSnapshot(archiveId);
      const meta = this.store.getMetaByArchiveId(archiveId);
      const nextState: ProjectContractState = {
        rev: current.rev + (normalized === current.whiteboard ? 0 : 1),
        updatedAt: new Date().toISOString(),
        whiteboard: normalized,
        whiteboardHash: sha256Short(normalized),
        conventionsHash: sha256Short(current.projectMd),
        memoryHash: sha256Short(current.memoryMd),
        ...(meta?.contractState?.acceptanceByTask ? { acceptanceByTask: meta.contractState.acceptanceByTask } : {}),
        acceptanceHash: hashAcceptanceMap(meta?.contractState?.acceptanceByTask)
      };
      this.store.updateContractState(archiveId, nextState);
      return this.syncAndGetSnapshot(archiveId);
    });
  }

  public async setTaskAcceptance(
    archiveId: string,
    taskKey: string,
    criteria: string
  ): Promise<ContractSnapshotView> {
    return this.resourceGovernor.withContractWriteLock(archiveId, async () => {
      const cleanKey = taskKey.trim().slice(0, 80);
      const cleanCriteria = criteria.trim().slice(0, 600);
      const current = this.syncAndGetSnapshot(archiveId);
      if (!cleanKey) return current;
      const nextMap: Record<string, string> = { ...current.acceptanceByTask };
      if (!cleanCriteria) {
        delete nextMap[cleanKey];
      } else {
        nextMap[cleanKey] = cleanCriteria;
      }
      const nextHash = hashAcceptanceMap(nextMap);
      const prevHash = hashAcceptanceMap(current.acceptanceByTask);
      const nextState: ProjectContractState = {
        rev: current.rev + (nextHash === prevHash ? 0 : 1),
        updatedAt: new Date().toISOString(),
        whiteboard: current.whiteboard,
        whiteboardHash: sha256Short(current.whiteboard),
        conventionsHash: sha256Short(current.projectMd),
        memoryHash: sha256Short(current.memoryMd),
        ...(Object.keys(nextMap).length > 0 ? { acceptanceByTask: nextMap } : {}),
        acceptanceHash: nextHash
      };
      this.store.updateContractState(archiveId, nextState);
      return this.syncAndGetSnapshot(archiveId);
    });
  }

  public getContractRev(archiveId: string): number {
    return this.store.getMetaByArchiveId(archiveId)?.contractState?.rev ?? 0;
  }

  /**
   * Builds an incremental contract prompt block for a PM or bridge session:
   * - Unchanged rev: returns a 1-line pointer (0 repeated chars of project.md/memory.md)
   * - First turn of session: returns compact initial snapshot
   * - Bumped rev: returns ONLY changed sections clipped to `maxContractDiffChars`
   */
  public buildIncrementalPromptBlock(
    archiveId: string,
    consumerKey: string
  ): IncrementalContractPromptResult {
    const snap = this.syncAndGetSnapshot(archiveId);
    const meta = this.store.getMetaByArchiveId(archiveId);
    const state = meta?.contractState;
    const currentHashes: ConsumerSeenSnapshot = {
      rev: snap.rev,
      whiteboardHash: state?.whiteboardHash ?? sha256Short(snap.whiteboard),
      conventionsHash: state?.conventionsHash ?? sha256Short(snap.projectMd),
      memoryHash: state?.memoryHash ?? sha256Short(snap.memoryMd),
      acceptanceHash: state?.acceptanceHash ?? hashAcceptanceMap(snap.acceptanceByTask)
    };

    const prev = this.seenByConsumer.get(consumerKey);
    const fullByteCost = snap.projectMd.slice(0, 1200).length + snap.memoryMd.slice(0, 900).length;

    if (prev && prev.rev === currentHashes.rev) {
      this.resourceGovernor.recordTokenSavings(archiveId, fullByteCost);
      return {
        rev: snap.rev,
        changed: false,
        text: `项目契约未变更（contractRev=v${snap.rev}；需查阅全文时调 pixel_pm_studio(action="read_contract")）`
      };
    }

    this.seenByConsumer.set(consumerKey, currentHashes);
    this.resourceGovernor.pruneMapLru(this.seenByConsumer, 128);

    if (!prev) {
      const blocks: string[] = [`--- 项目契约基线 (contractRev=v${snap.rev}) ---`];
      if (snap.whiteboard) {
        blocks.push(`【活白板】\n${snap.whiteboard.slice(0, 500)}`);
      }
      if (snap.projectMd.trim()) {
        blocks.push(`--- project.md ---\n${snap.projectMd.slice(0, 1200)}`);
      }
      if (snap.memoryMd.trim()) {
        blocks.push(`--- memory.md ---\n${snap.memoryMd.slice(0, 900)}`);
      }
      const acceptanceEntries = Object.entries(snap.acceptanceByTask);
      if (acceptanceEntries.length > 0) {
        blocks.push(
          `【任务验收口径】\n${acceptanceEntries
            .slice(-4)
            .map(([k, v]) => `- ${k}: ${v}`)
            .join('\n')}`
        );
      }
      return {
        rev: snap.rev,
        changed: true,
        text: blocks.join('\n\n')
      };
    }

    // Incremental diff-only sync
    const diffParts: string[] = [`--- 项目契约增量更新 (v${prev.rev} -> v${snap.rev}) ---`];
    let savedChars = 0;
    if (prev.whiteboardHash !== currentHashes.whiteboardHash) {
      diffParts.push(`【活白板已更新】\n${snap.whiteboard.slice(0, 320) || '（已清空）'}`);
    }
    if (prev.conventionsHash !== currentHashes.conventionsHash) {
      diffParts.push(`【project.md 已更新】\n${snap.projectMd.slice(0, 420)}`);
    } else {
      savedChars += snap.projectMd.slice(0, 1200).length;
    }
    if (prev.memoryHash !== currentHashes.memoryHash) {
      diffParts.push(`【memory.md 已更新】\n${snap.memoryMd.slice(0, 320)}`);
    } else {
      savedChars += snap.memoryMd.slice(0, 900).length;
    }
    if (prev.acceptanceHash !== currentHashes.acceptanceHash) {
      const entries = Object.entries(snap.acceptanceByTask).slice(-4);
      diffParts.push(
        `【任务验收口径已更新】\n${entries.map(([k, v]) => `- ${k}: ${v}`).join('\n') || '（无）'}`
      );
    }
    if (savedChars > 0) {
      this.resourceGovernor.recordTokenSavings(archiveId, savedChars);
    }

    const clipped = this.resourceGovernor.clipWithSavings(
      archiveId,
      diffParts.join('\n\n'),
      TOKEN_BUDGET_DEFAULTS.maxContractDiffChars
    );
    return {
      rev: snap.rev,
      changed: true,
      text: clipped
    };
  }

  public buildWorkerContractPack(archiveId: string, taskKey?: string): string {
    const snap = this.syncAndGetSnapshot(archiveId);
    const parts: string[] = [`[项目契约 v${snap.rev}]`];
    if (snap.whiteboard) {
      parts.push(`目标白板：${snap.whiteboard.slice(0, 220)}`);
    }
    if (taskKey && snap.acceptanceByTask[taskKey]) {
      parts.push(`验收口径：${snap.acceptanceByTask[taskKey]}`);
    }
    if (snap.projectMd.trim()) {
      parts.push(`约定摘要：${snap.projectMd.trim().slice(0, 220)}`);
    }
    return this.resourceGovernor.clipWithSavings(
      archiveId,
      parts.join('\n'),
      TOKEN_BUDGET_DEFAULTS.maxWorkerContractPackChars
    );
  }

  public invalidateConsumer(consumerKey: string): void {
    this.seenByConsumer.delete(consumerKey);
  }
}
