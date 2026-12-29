import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  ContextGovernanceDecisionSchema,
  HandoffPacketSchema,
  type ContextGovernanceDecision,
  type HandoffPacket,
  type PmPreferences
} from '../contracts/office-panel.schema.js';
import { assertValidContract } from '../contracts/validator.js';
import type { PmStore } from '../storage/pm-store.js';
import type {
  HostAgentsService,
  HostCompactionService,
  HostContext,
  HostSession,
  HostSessionControllerService,
  HostSessionsService,
  HostTokenMeterService,
  WorkspaceRegistryService
} from './dsh-types.js';

export interface ContextSignalInput {
  readonly pressureTokens: number;
  readonly contextWindow: number;
  readonly consecutiveCompactions: number;
  readonly noiseRatio: number;
  readonly milestoneConverged: boolean;
  readonly recentUserInteraction: boolean;
}

export function evaluateContextGovernance(input: ContextSignalInput): ContextGovernanceDecision {
  const ratio = input.contextWindow > 0 ? input.pressureTokens / input.contextWindow : 0;

  if (ratio < 0.75) {
    return assertValidContract(
      ContextGovernanceDecisionSchema,
      { action: 'none', ratio, reason: '水位正常' },
      'ContextGovernanceDecision'
    );
  }

  if (ratio < 0.8) {
    return assertValidContract(
      ContextGovernanceDecisionSchema,
      { action: 'warn', ratio, reason: '进入 75% 预警区，等待自然断点' },
      'ContextGovernanceDecision'
    );
  }

  // Hard rule 1: >= 2 consecutive compactions always forces Handoff
  if (input.consecutiveCompactions >= 2) {
    return assertValidContract(
      ContextGovernanceDecisionSchema,
      {
        action: 'handoff',
        ratio,
        reason: '同一会话已连续 Compact 2 次，按规则强制转摘要交接开新会话'
      },
      'ContextGovernanceDecision'
    );
  }

  // Hard fuse >= 90%: handoff unless user is actively typing in tight edit loop
  if (ratio >= 0.9) {
    const action = input.recentUserInteraction && input.noiseRatio < 0.35 ? 'compact' : 'handoff';
    return assertValidContract(
      ContextGovernanceDecisionSchema,
      {
        action,
        ratio,
        reason:
          action === 'handoff'
            ? '达到 90% 硬熔断水位，执行摘要交接并归档旧会话'
            : '达到 90% 水位但人工紧耦合追问中，先原地 Compact'
      },
      'ContextGovernanceDecision'
    );
  }

  // 80%~90% 4-dimension evaluation
  if (input.noiseRatio >= 0.35 || (input.milestoneConverged && !input.recentUserInteraction)) {
    return assertValidContract(
      ContextGovernanceDecisionSchema,
      {
        action: 'handoff',
        ratio,
        reason:
          input.noiseRatio >= 0.35
            ? '排障噪音密度高于 35%，执行摘要交接清洗上下文'
            : '阶段目标已收敛，执行摘要交接开启轻量新会话'
      },
      'ContextGovernanceDecision'
    );
  }

  return assertValidContract(
    ContextGovernanceDecisionSchema,
    {
      action: 'compact',
      ratio,
      reason: '处于紧耦合改码链路中，原地 Compact 续跑'
    },
    'ContextGovernanceDecision'
  );
}

function runGitAnchorCmdAsync(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        encoding: 'utf8',
        timeout: 2000,
        windowsHide: true
      },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const trimmed = String(stdout ?? '').trim();
        resolve(trimmed || null);
      }
    );
  });
}

async function readGitRefAnchor(cwd: string): Promise<string> {
  const [branch, shortSha] = await Promise.all([
    runGitAnchorCmdAsync(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGitAnchorCmdAsync(cwd, ['rev-parse', '--short', 'HEAD'])
  ]);
  if (!branch || !shortSha) {
    return 'workspace-untracked';
  }
  return `${branch}@${shortSha}`;
}

export function formatHandoffPacketMarkdown(packet: HandoffPacket): string {
  const valid = assertValidContract(HandoffPacketSchema, packet, 'HandoffPacket');
  const raw = [
    `[PM 后台衔接交接单 · 来源会话 ${valid.sourceSessionId}]`,
    `目标：${valid.goal}`,
    `Git 锚点：${valid.gitRef}`,
    `已完成：${valid.completed.join('；')}`,
    `关键决定：${valid.decisions.join('；')}`,
    `下一步：${valid.nextSteps.join('；')}`
  ].join('\n');
  return raw.length > 1200 ? `${raw.slice(0, 1197)}...` : raw;
}

export class ContextGovernor {
  private readonly compactionCounts = new Map<string, number>();
  private readonly inFlight = new Set<string>();
  private readonly lastUserTouch = new Map<string, number>();

  constructor(
    private readonly ctx: HostContext,
    private readonly store: PmStore
  ) {}

  public recordUserTouch(sessionId: string): void {
    this.lastUserTouch.set(sessionId, Date.now());
  }

  public async inspectSessionSilently(
    sessionId: string,
    archiveId: string,
    workspaceId: string,
    workspaceName: string,
    workspacePath: string,
    title: string,
    prefs: PmPreferences
  ): Promise<void> {
    if (this.inFlight.has(sessionId)) return;

    const sessions = this.ctx.get<HostSessionsService>('sessions');
    const tokenMeter = this.ctx.get<HostTokenMeterService>('tokenMeter');
    if (!sessions || !tokenMeter) return;

    const session: HostSession | undefined = sessions.get(sessionId);
    if (!session) return;

    const pressure = tokenMeter.contextPressure(session);
    if (!pressure.pressureTokens || !pressure.contextWindow) return;

    const lastTouch = this.lastUserTouch.get(sessionId) ?? 0;
    const decision = evaluateContextGovernance({
      pressureTokens: pressure.pressureTokens,
      contextWindow: pressure.contextWindow,
      consecutiveCompactions: this.compactionCounts.get(sessionId) ?? 0,
      noiseRatio: 0.15,
      milestoneConverged: false,
      recentUserInteraction: Date.now() - lastTouch < 5 * 60_000
    });

    if (decision.action === 'none' || decision.action === 'warn') return;

    if (prefs.contextPolicy === 'notify') {
      this.store.appendPmMessage(
        archiveId,
        workspaceName,
        {
          role: 'sys',
          text: `会话「${title}」上下文已达 ${Math.round(decision.ratio * 100)}%，建议整理上下文或开新会话衔接。`
        },
        prefs.pmRollover
      );
      return;
    }

    this.inFlight.add(sessionId);
    try {
      const controller = new AbortController();
      if (decision.action === 'compact') {
        const compaction = this.ctx.get<HostCompactionService>('compaction');
        const agents = this.ctx.get<HostAgentsService>('agents');
        const agent = agents?.get(sessionId);
        if (compaction && agent) {
          await compaction.compactNow(agent, controller.signal);
          this.compactionCounts.set(sessionId, (this.compactionCounts.get(sessionId) ?? 0) + 1);
          this.store.appendPmMessage(
            archiveId,
            workspaceName,
            {
              role: 'sys',
              text: `已为「${title}」后台完成轻量化整理，任务继续推进中。`
            },
            prefs.pmRollover
          );
        }
      } else if (decision.action === 'handoff') {
        const sessionController = this.ctx.get<HostSessionControllerService>('sessionController');
        const workspaceRegistry = this.ctx.get<WorkspaceRegistryService>('workspaceRegistry');
        if (sessionController) {
          const packet: HandoffPacket = {
            goal: title,
            gitRef: await readGitRefAnchor(session.header?.cwd ?? workspacePath),
            completed: ['已完成前期上下文推进，旧会话已只读归档留痕'],
            decisions: ['遵循工作区既有规范与最近对话拍板'],
            nextSteps: ['基于当前 Git 变更现状继续推进未完结目标'],
            sourceSessionId: sessionId
          };
          const created = await sessionController.create(
            workspaceId ? { workspaceId } : { cwd: session.header?.cwd ?? workspacePath }
          );
          await sessionController.rename({
            sessionId: created.sessionId,
            title: `${title}（续）`.slice(0, 60)
          });
          await sessionController.prompt(
            {
              requestId: randomUUID(),
              sessionId: created.sessionId,
              content: [{ type: 'text', text: formatHandoffPacketMarkdown(packet) }],
              mode: 'queue'
            },
            controller.signal
          );
          if (workspaceRegistry) {
            await workspaceRegistry.archiveSession(sessionId, { stopActivity: false }).catch(() => undefined);
          }
          this.compactionCounts.delete(sessionId);
          this.store.appendPmMessage(
            archiveId,
            workspaceName,
            {
              role: 'sys',
              text: `「${title}」上下文较长，已在后台生成交接摘要开启新工位续跑，旧会话保留为只读归档。`
            },
            prefs.pmRollover
          );
        }
      }
    } catch {
      // Never crash host on background governance failure
    } finally {
      this.inFlight.delete(sessionId);
    }
  }
}
