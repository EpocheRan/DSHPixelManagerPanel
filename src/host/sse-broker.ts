import type { IncomingMessage, ServerResponse } from 'node:http';
import type { StudioSnapshot } from '../contracts/office-panel.schema.js';
import { computeStudioSnapshotDelta, stripColdLeaderFields } from '../contracts/snapshot-delta.js';

const DEFAULT_SSE_HEARTBEAT_INTERVAL_MS = 20_000;

interface SseClientEntry {
  readonly delta: boolean;
  lastRevision: number;
  hostInstanceId?: string;
  readonly heartbeatTimer: ReturnType<typeof setInterval>;
  readonly detachListeners: () => void;
}

interface SseBrokerOptions {
  readonly heartbeatIntervalMs?: number;
}

/**
 * Manages Host `/events` SSE connections, per-connection keep-alive heartbeats,
 * incremental snapshot delta fan-out, and leak-free teardown on disconnect/dispose.
 */
export class SseBroker {
  private readonly clients = new Map<ServerResponse, SseClientEntry>();
  private readonly heartbeatIntervalMs: number;
  private lastBroadcastSnapshot: StudioSnapshot | null = null;

  constructor(options?: SseBrokerOptions) {
    this.heartbeatIntervalMs = Math.max(25, options?.heartbeatIntervalMs ?? DEFAULT_SSE_HEARTBEAT_INTERVAL_MS);
  }

  get clientCount(): number {
    return this.clients.size;
  }

  connect(
    req: IncomingMessage,
    res: ServerResponse,
    initialSnapshot: StudioSnapshot,
    options?: { readonly delta?: boolean }
  ): void {
    const wantsDelta = Boolean(options?.delta);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders?.();

    const removeClient = () => {
      this.remove(res);
    };

    const onReqClose = () => {
      // On Node 18+/24+, req 'close' can fire when a bodyless GET finishes reading if
      // upstream middleware consumed req. Only treat req 'close' as disconnect when the
      // underlying response/socket is closed/destroyed, req was aborted, or in non-socket mocks.
      if (!res.socket || res.destroyed || res.writableEnded || req.aborted || req.destroyed) {
        removeClient();
      }
    };

    res.on('close', removeClient);
    res.on('error', removeClient);
    req.on('aborted', removeClient);
    req.on('close', onReqClose);

    const detachListeners = () => {
      res.off('close', removeClient);
      res.off('error', removeClient);
      req.off('aborted', removeClient);
      req.off('close', onReqClose);
    };

    const heartbeatTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        removeClient();
        return;
      }
      try {
        res.write(': ping\n\n');
      } catch {
        removeClient();
      }
    }, this.heartbeatIntervalMs);
    heartbeatTimer.unref?.();

    this.clients.set(res, {
      delta: wantsDelta,
      lastRevision: initialSnapshot.revision,
      hostInstanceId: initialSnapshot.hostInstanceId,
      heartbeatTimer,
      detachListeners
    });

    const wireSnapshot = wantsDelta ? stripColdLeaderFields(initialSnapshot) : initialSnapshot;

    if (
      !this.lastBroadcastSnapshot ||
      this.lastBroadcastSnapshot.hostInstanceId !== initialSnapshot.hostInstanceId ||
      initialSnapshot.revision >= this.lastBroadcastSnapshot.revision
    ) {
      this.lastBroadcastSnapshot = initialSnapshot;
    }

    try {
      res.write(`retry: 800\n\nevent: snapshot\ndata: ${JSON.stringify(wireSnapshot)}\n\n`);
    } catch {
      removeClient();
    }
  }

  broadcast(snapshot: StudioSnapshot): void {
    if (this.clients.size === 0) return;
    const prevSnapshot = this.lastBroadcastSnapshot;
    let hasDeltaCandidate = false;
    if (prevSnapshot) {
      for (const state of this.clients.values()) {
        if (
          state.delta &&
          state.lastRevision === prevSnapshot.revision &&
          state.hostInstanceId === prevSnapshot.hostInstanceId
        ) {
          hasDeltaCandidate = true;
          break;
        }
      }
    }
    const delta =
      hasDeltaCandidate && prevSnapshot
        ? computeStudioSnapshotDelta(
            stripColdLeaderFields(prevSnapshot),
            stripColdLeaderFields(snapshot)
          )
        : null;
    const deltaFrame = delta ? `event: snapshot_delta\ndata: ${JSON.stringify(delta)}\n\n` : null;
    let fullFrame: string | null = null;
    const getFullFrame = (forDeltaClient: boolean) => {
      if (forDeltaClient) {
        return `event: snapshot\ndata: ${JSON.stringify(stripColdLeaderFields(snapshot))}\n\n`;
      }
      if (fullFrame === null) {
        fullFrame = `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
      }
      return fullFrame;
    };

    for (const [client, state] of Array.from(this.clients.entries())) {
      if (client.writableEnded || client.destroyed) {
        this.remove(client);
        continue;
      }
      const useDelta =
        state.delta &&
        deltaFrame !== null &&
        prevSnapshot !== null &&
        state.lastRevision === prevSnapshot.revision &&
        state.hostInstanceId === prevSnapshot.hostInstanceId;
      try {
        client.write(useDelta ? deltaFrame : getFullFrame(state.delta));
        state.lastRevision = snapshot.revision;
        state.hostInstanceId = snapshot.hostInstanceId;
      } catch {
        this.remove(client);
      }
    }
    this.lastBroadcastSnapshot = snapshot;
  }

  dispose(): void {
    for (const client of Array.from(this.clients.keys())) {
      this.remove(client);
      try {
        if (!client.writableEnded && !client.destroyed) {
          client.end();
        }
      } catch {
        // ignore close errors during shutdown
      }
    }
    this.clients.clear();
    this.lastBroadcastSnapshot = null;
  }

  private remove(client: ServerResponse): void {
    const entry = this.clients.get(client);
    if (!entry) return;
    clearInterval(entry.heartbeatTimer);
    entry.detachListeners();
    this.clients.delete(client);
  }
}
