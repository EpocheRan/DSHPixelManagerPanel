import type {
  OfficeTask,
  WorkspaceSessionLifecycle
} from '../contracts/office-panel.schema.js';
import type { DispatchPriority, PendingDispatchRecord } from './resource-governor.js';

export interface QueuedTaskProjectionItem {
  readonly title: string;
}

function priorityBadgeText(priority: DispatchPriority): string {
  if (priority === 'p0_rescue') return 'P0 优先';
  if (priority === 'p2_background') return 'P2 后台';
  return 'P1 常规';
}

/**
 * Walks `handoffChildSessionId` links (cycle-safe, max 12 hops) so clicking "查看"
 * on any task always targets the latest active worker session in a handoff chain.
 */
export function resolveLatestHandoffSessionId(
  sessionId: string,
  lifecycles?: Readonly<Record<string, WorkspaceSessionLifecycle>>
): { readonly sessionId: string; readonly hops: number } {
  if (!sessionId || !lifecycles) {
    return { sessionId, hops: 0 };
  }
  let current = sessionId;
  let hops = 0;
  const visited = new Set<string>([current]);
  while (hops < 12) {
    const next = lifecycles[current]?.handoffChildSessionId;
    if (!next || visited.has(next)) break;
    visited.add(next);
    current = next;
    hops += 1;
  }
  return { sessionId: current, hops };
}

/**
 * Collapses superseded ancestor worker tasks into their active handoff child task
 * so a handed-off task stays a single high-level row pointing to the newest worker.
 */
export function collapseHandoffTaskChains(
  tasks: readonly OfficeTask[],
  lifecyclesByPm: ReadonlyMap<string, Readonly<Record<string, WorkspaceSessionLifecycle>>>
): OfficeTask[] {
  const presentByPmAndSid = new Map<string, OfficeTask>();
  for (const task of tasks) {
    const sid = task.sessionId ?? task.id;
    presentByPmAndSid.set(`${task.pmId}::${sid}`, task);
  }

  const supersededKeys = new Set<string>();
  const chainDepthByTargetKey = new Map<string, number>();
  const earliestSeatOrderByTargetKey = new Map<string, number>();

  for (const task of tasks) {
    if (task.status === 'queued') continue;
    const lifecycles = lifecyclesByPm.get(task.pmId);
    if (!lifecycles) continue;
    const sid = task.sessionId ?? task.id;
    const resolved = resolveLatestHandoffSessionId(sid, lifecycles);
    if (resolved.hops === 0) continue;
    const targetKey = `${task.pmId}::${resolved.sessionId}`;
    if (!presentByPmAndSid.has(targetKey)) continue;
    supersededKeys.add(`${task.pmId}::${sid}`);
    chainDepthByTargetKey.set(
      targetKey,
      Math.max(chainDepthByTargetKey.get(targetKey) ?? 0, resolved.hops)
    );
    if (typeof task.seatOrder === 'number') {
      const prevMin = earliestSeatOrderByTargetKey.get(targetKey);
      if (prevMin === undefined || task.seatOrder < prevMin) {
        earliestSeatOrderByTargetKey.set(targetKey, task.seatOrder);
      }
    }
  }

  const collapsed: OfficeTask[] = [];
  for (const task of tasks) {
    const sid = task.sessionId ?? task.id;
    const key = `${task.pmId}::${sid}`;
    if (supersededKeys.has(key)) continue;
    const extraHops = chainDepthByTargetKey.get(key) ?? 0;
    const inheritedSeatOrder = earliestSeatOrderByTargetKey.get(key);
    if (extraHops > 0 || (inheritedSeatOrder !== undefined && (task.seatOrder === undefined || inheritedSeatOrder < task.seatOrder))) {
      collapsed.push({
        ...task,
        ...(extraHops > 0 ? { handoffChainCount: extraHops } : {}),
        ...(inheritedSeatOrder !== undefined && (task.seatOrder === undefined || inheritedSeatOrder < task.seatOrder)
          ? { seatOrder: inheritedSeatOrder }
          : {})
      });
    } else {
      collapsed.push(task);
    }
  }
  return collapsed;
}

/**
 * Projects non-blocking overflow dispatch records from ResourceGovernor directly
 * into compact `status: 'queued'` OfficeTask entries for the existing TaskDrawer table.
 */
export function projectQueuedTasks(
  pmId: string,
  queuedItems: readonly PendingDispatchRecord<QueuedTaskProjectionItem>[]
): OfficeTask[] {
  return queuedItems.map((item, idx) => {
    const pos = idx + 1;
    const pLabel = priorityBadgeText(item.priority);
    return {
      id: `queued-${item.queueId}`,
      pmId,
      kind: 'desk',
      status: 'queued',
      queuePosition: pos,
      queuePriority: item.priority,
      subagents: 0,
      title: item.payload.title,
      progress: `排队中 · 第 ${pos} 位（${pLabel}，空席自动拉起）`,
      updatedAt: item.queuedAt,
      logs: []
    };
  });
}
