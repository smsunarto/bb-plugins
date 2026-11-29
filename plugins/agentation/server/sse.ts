import type { BbPluginApi } from "@get-bb/plugin-sdk";

import { STREAM_HEARTBEAT_MS, STREAM_RETRY_MS } from "../lib/event-stream.ts";
import { countByStatus, currentSeq } from "../lib/store.ts";

export type AgentationDb = ReturnType<BbPluginApi["storage"]["database"]>;

export interface ChangeEvent {
  type: string;
  sessionId: string | null;
}

/**
 * Change bus connecting writes to three consumers: the review panel (bb
 * realtime), every open toolbar (server-sent events), and any agent parked in
 * `agentation_watch_annotations`.
 */
export class ChangeBus {
  private readonly bb: BbPluginApi;
  private readonly db: AgentationDb;
  private readonly streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private readonly heartbeats = new Map<
    ReadableStreamDefaultController<Uint8Array>,
    ReturnType<typeof setInterval>
  >();
  private readonly watchers = new Set<() => void>();
  private readonly encoder = new TextEncoder();
  private disposed = false;

  constructor(bb: BbPluginApi, db: AgentationDb) {
    this.bb = bb;
    this.db = db;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  broadcast(event: ChangeEvent): void {
    const payload = {
      ...event,
      cursor: currentSeq(this.db),
      at: new Date().toISOString(),
    };

    this.bb.realtime.publish("annotations", payload);

    const frame = this.encoder.encode(`event: change\ndata: ${JSON.stringify(payload)}\n\n`);
    // Both loops may delete the entry they are standing on — well defined for
    // a Set, and nothing here removes any other entry.
    for (const controller of this.streams) {
      try {
        controller.enqueue(frame);
      } catch {
        this.dropStream(controller);
      }
    }

    for (const wake of this.watchers) wake();
  }

  /** Resolve true as soon as `test()` passes, false on timeout or abort. */
  waitForChange(
    timeoutMs: number,
    signal: AbortSignal | undefined,
    test: () => boolean,
  ): Promise<boolean> {
    if (test()) return Promise.resolve(true);

    let resolveChange!: (changed: boolean) => void;
    const change = new Promise<boolean>((resolve) => {
      resolveChange = resolve;
    });
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.watchers.delete(wake);
      signal?.removeEventListener("abort", onAbort);
      resolveChange(value);
    };
    const wake = () => {
      if (test()) finish(true);
    };
    const onAbort = () => finish(false);

    const timer = setTimeout(() => finish(false), timeoutMs);
    this.watchers.add(wake);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (this.disposed) finish(false);
    return change;
  }

  openEventStream(): Response {
    let self: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        self = controller;
        this.attachStream(controller);
      },
      cancel: () => {
        if (self) this.dropStream(self);
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.heartbeats.values()) clearInterval(timer);
    this.heartbeats.clear();
    for (const controller of this.streams) {
      try {
        controller.close();
      } catch {
        // The client may already be gone; nothing to clean up.
      }
    }
    this.streams.clear();
    for (const wake of this.watchers) wake();
    this.watchers.clear();
  }

  private attachStream(controller: ReadableStreamDefaultController<Uint8Array>): void {
    this.streams.add(controller);
    // `retry` sets how soon EventSource reconnects after a dropped stream.
    controller.enqueue(
      this.encoder.encode(
        `retry: ${STREAM_RETRY_MS}\nevent: hello\ndata: ${JSON.stringify({ cursor: currentSeq(this.db) })}\n\n`,
      ),
    );
    // An idle stream gets dropped by proxies and by the tunnel used for
    // remote bb access, and a relay can also hold a dead one open. The
    // heartbeat is a named event, not a comment, because EventSource hides
    // comments from the page: the toolbar reads its silence as a dead
    // stream and reopens it (lib/toolbar.ts).
    this.heartbeats.set(
      controller,
      setInterval(() => {
        try {
          controller.enqueue(this.encoder.encode(`event: ping\ndata: {}\n\n`));
        } catch {
          this.dropStream(controller);
        }
      }, STREAM_HEARTBEAT_MS),
    );
  }

  private dropStream(controller: ReadableStreamDefaultController<Uint8Array>): void {
    const heartbeat = this.heartbeats.get(controller);
    if (heartbeat) clearInterval(heartbeat);
    this.heartbeats.delete(controller);
    this.streams.delete(controller);
  }
}

export function registerSseRoutes(bb: BbPluginApi, db: AgentationDb, bus: ChangeBus): void {
  bb.http.route("GET", "/events", () => bus.openEventStream());

  bb.http.route("GET", "/health", (c) =>
    c.json({
      ok: true,
      pluginId: bb.pluginId,
      cursor: currentSeq(db),
      counts: countByStatus(db),
    }),
  );
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  let resolveSleep!: () => void;
  const sleeping = new Promise<void>((resolve) => {
    resolveSleep = resolve;
  });
  let settled = false;
  const done = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", done);
    resolveSleep();
  };
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", done, { once: true });
  return sleeping;
}
