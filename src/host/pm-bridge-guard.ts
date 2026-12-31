import { createHash, randomUUID } from 'node:crypto';
import type { PmToolPolicy } from '../contracts/office-panel.schema.js';
import { loadManagedPrompt } from '../prompts/loader.js';
import type { HostSession, HostSessionEvent } from './dsh-types.js';

export const PM_BRIDGE_CONTEXT_SOURCE_KIND = 'pixel-pm-bridge-context';
export const PM_BRIDGE_CONTEXT_TEXT_RE = /^\s*\[PM\s+(?:调度身份与红线|在岗状态更新)\]/;

export interface PmBridgeNoticeMessage {
  readonly id: string;
  readonly role: 'user';
  readonly content: readonly Readonly<{ readonly type: 'text'; readonly text: string }>[];
  readonly source: Readonly<{
    readonly kind: typeof PM_BRIDGE_CONTEXT_SOURCE_KIND;
    readonly form: 'notice';
    readonly summary: string;
  }>;
}

export interface PmBridgeGuardInput {
  readonly sessionId: string;
  readonly provider: string;
  readonly workspaceName: string;
  readonly pmId: string;
  readonly toolPolicy: PmToolPolicy;
  readonly activeDesks: readonly string[];
  readonly awaitingDispatches: readonly string[];
  readonly handoffBrief?: string;
  readonly unconsumedDigest?: string;
  readonly contractRev?: number;
  readonly contractDelta?: string;
  readonly session?: HostSession | null;
  readonly trigger?: 'user' | 'auto_return' | 'unknown';
}

export interface PmBridgeGuardResult {
  readonly kind: 'full' | 'state_update' | 'none';
  readonly message?: PmBridgeNoticeMessage;
}

interface BridgeGuardSessionRecord {
  readonly provider: string;
  readonly identityHash: string;
  readonly stateHash: string;
  readonly identityMsgId: string;
  readonly surfaceReplaceGen?: number;
}

function sha256Short(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function extractEventText(ev: HostSessionEvent): string {
  const data = ev.data;
  if (!data || typeof data !== 'object') return '';
  const content = data['content'];
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || typeof part !== 'object') return '';
        const rec = part as { readonly type?: unknown; readonly text?: unknown };
        return rec.type === 'text' && typeof rec.text === 'string' ? rec.text : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function readSurfaceInfo(session: HostSession | null | undefined): {
  readonly replaceGeneration?: number;
  readonly retainedSeqs?: ReadonlySet<number>;
} {
  if (!session || typeof session !== 'object') return {};
  const surface = (session as unknown as {
    readonly surface?: {
      readonly replaceGeneration?: unknown;
      readonly nodes?: readonly unknown[];
    };
  }).surface;
  if (!surface || typeof surface !== 'object') return {};
  const replaceGeneration =
    typeof surface.replaceGeneration === 'number' ? surface.replaceGeneration : undefined;
  const retainedSeqs = Array.isArray(surface.nodes)
    ? new Set(surface.nodes.filter((n): n is number => typeof n === 'number'))
    : undefined;
  return {
    ...(replaceGeneration !== undefined ? { replaceGeneration } : {}),
    ...(retainedSeqs ? { retainedSeqs } : {})
  };
}

function isIdentityRetainedOnSurface(
  session: HostSession | null | undefined,
  opts: {
    readonly expectedMsgId?: string;
    readonly pmId: string;
    readonly provider: string;
  }
): boolean {
  if (!session || typeof session.snapshotEvents !== 'function') {
    return false;
  }
  let events: readonly HostSessionEvent[];
  try {
    events = session.snapshotEvents();
  } catch {
    return false;
  }
  if (!Array.isArray(events) || events.length === 0) return false;
  const { retainedSeqs } = readSurfaceInfo(session);

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || ev.type !== 'user/message') continue;
    if (retainedSeqs && typeof ev.seq === 'number' && !retainedSeqs.has(ev.seq)) {
      continue;
    }
    const data = ev.data;
    if (!data || typeof data !== 'object') continue;
    const src = data['source'] as { readonly kind?: unknown } | undefined;
    if (src?.kind !== PM_BRIDGE_CONTEXT_SOURCE_KIND) continue;
    const msgId = typeof data['id'] === 'string' ? data['id'] : '';
    if (opts.expectedMsgId && msgId === opts.expectedMsgId) {
      return true;
    }
    const text = extractEventText(ev);
    if (
      text.includes('[PM 调度身份与红线]') &&
      text.includes(`pmId：${opts.pmId}`) &&
      text.includes(`桥接路由：${opts.provider}`)
    ) {
      return true;
    }
  }
  return false;
}

export function isPmBridgeContextText(text: string): boolean {
  return PM_BRIDGE_CONTEXT_TEXT_RE.test(text);
}

/**
 * Lightweight, deduplicated, cache-friendly anti-amnesia injector for PM sessions
 * running on external Agent / CLI bridge providers whose `forwardSystemPrompt` is off
 * by default (swallowing `systemPrompt.section('pixel-pm-leader')` and `runtime-context`).
 *
 * Delivers a frozen `role: 'user'` notice (`source.kind = 'pixel-pm-bridge-context'`,
 * `form = 'notice'`) placed before the step's user prompt on `step === 1`:
 * - First bridge turn / provider switch / post-compaction / cold resume without retained guard:
 *   emits the managed `prompts/system/pm-bridge-guard.md` prompt + compact workspace/desk state.
 * - Subsequent turns on the same bridge provider with unchanged state: emits NOTHING (zero repeat).
 * - Subsequent user turns where desk/awaiting/policy state changed while identity is still retained:
 *   emits only a 2-4 line `[PM 在岗状态更新]` digest without repeating the full rules.
 */
export class PmBridgeGuardTracker {
  private readonly records = new Map<string, BridgeGuardSessionRecord>();

  public prepareStepMessage(input: PmBridgeGuardInput): PmBridgeGuardResult {
    const provider = input.provider.trim();
    if (!provider) return { kind: 'none' };

    const basePrompt = loadManagedPrompt('pm-bridge-guard');
    const policyLabel =
      input.toolPolicy === 'dispatcher_only'
        ? '仅调度（dispatcher_only）'
        : '完全权限（full_access，仍须严守上方红线）';
    const identityHash = sha256Short(`${provider}\0${input.pmId}\0${input.toolPolicy}\0${basePrompt}`);

    const desksLine =
      input.activeDesks.length > 0 ? input.activeDesks.slice(0, 8).join('；') : '暂无';
    const stateLines = [
      `工作区：${input.workspaceName} | pmId：${input.pmId} | 桥接路由：${provider} | 工具权限：${policyLabel}`,
      `活跃工位：${desksLine}`
    ];
    if (input.awaitingDispatches.length > 0) {
      stateLines.push(`等待自动回传（禁轮询）：${input.awaitingDispatches.slice(0, 8).join('；')}`);
    }
    const cleanBrief = input.handoffBrief?.trim();
    if (cleanBrief) {
      stateLines.push(`交接摘要：${cleanBrief.slice(0, 260)}`);
    }
    const cleanDigest = input.unconsumedDigest?.trim();
    if (cleanDigest) {
      stateLines.push(cleanDigest.slice(0, 320));
    }
    if (typeof input.contractRev === 'number' && input.contractRev > 0) {
      stateLines.push(`契约版本：v${input.contractRev}`);
    }
    const stableStateBlock = stateLines.join('\n');
    const stateHash = sha256Short(stableStateBlock);
    const cleanContractDelta = input.contractDelta?.trim();
    const stateBlock = cleanContractDelta
      ? `${stableStateBlock}\n${cleanContractDelta.slice(0, 420)}`
      : stableStateBlock;

    const { replaceGeneration } = readSurfaceInfo(input.session);
    const prev = this.records.get(input.sessionId);

    let identityRetained = false;
    if (prev && prev.provider === provider && prev.identityHash === identityHash) {
      if (replaceGeneration !== undefined && prev.surfaceReplaceGen !== replaceGeneration) {
        identityRetained = isIdentityRetainedOnSurface(input.session, {
          expectedMsgId: prev.identityMsgId,
          pmId: input.pmId,
          provider
        });
      } else {
        identityRetained = true;
      }
    } else if (!prev) {
      identityRetained = isIdentityRetainedOnSurface(input.session, {
        pmId: input.pmId,
        provider
      });
    }

    if (!identityRetained) {
      const id = randomUUID();
      const text = `${basePrompt}\n${stateBlock}`;
      this.records.set(input.sessionId, {
        provider,
        identityHash,
        stateHash,
        identityMsgId: id,
        ...(replaceGeneration !== undefined ? { surfaceReplaceGen: replaceGeneration } : {})
      });
      return {
        kind: 'full',
        message: Object.freeze({
          id,
          role: 'user' as const,
          content: Object.freeze([Object.freeze({ type: 'text' as const, text })]),
          source: Object.freeze({
            kind: PM_BRIDGE_CONTEXT_SOURCE_KIND,
            form: 'notice' as const,
            summary: 'PM 调度身份与在岗状态同步'
          })
        })
      };
    }

    if (prev && prev.stateHash === stateHash) {
      return { kind: 'none' };
    }

    // On auto-return turns where identity is already retained, the auto-feedback notice
    // itself already describes the newly settled desk; defer state-only updates to the next
    // user turn to avoid redundant prefix chatter.
    if (input.trigger === 'auto_return') {
      return { kind: 'none' };
    }

    const id = randomUUID();
    const text = `[PM 在岗状态更新]\n${stateBlock}`;
    this.records.set(input.sessionId, {
      provider,
      identityHash,
      stateHash,
      identityMsgId: prev?.identityMsgId ?? id,
      ...(replaceGeneration !== undefined ? { surfaceReplaceGen: replaceGeneration } : {})
    });
    return {
      kind: 'state_update',
      message: Object.freeze({
        id,
        role: 'user' as const,
        content: Object.freeze([Object.freeze({ type: 'text' as const, text })]),
        source: Object.freeze({
          kind: PM_BRIDGE_CONTEXT_SOURCE_KIND,
          form: 'notice' as const,
          summary: 'PM 在岗状态更新'
        })
      })
    };
  }

  public clearSession(sessionId: string): void {
    this.records.delete(sessionId);
  }
}
