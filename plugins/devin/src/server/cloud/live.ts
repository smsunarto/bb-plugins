import { CloudError, type Notification, type RpcId } from "./connection.ts";
import { decisionFor } from "./decisions.ts";
import {
  Timeline,
  type Update,
  type Activity,
  type Entry,
  type Chat,
  type Tool,
} from "./events.ts";
import { identity, sourceKey, type Binding, type Journal } from "./store.ts";
import type {
  CloudHost,
  Connection,
  Delta,
  Interaction,
  Network,
  Transcript,
  Turn,
} from "./types.ts";

export type Peer = {
  host: CloudHost;
  store: Journal;
  network: Network;
  row: Binding;
  current: () => boolean;
  validate: () => Promise<void>;
  changed: () => void;
  lost: () => void;
  finished: (state: Activity) => void;
  warn: (reason: string) => void;
};
export function historical(item: Entry): Transcript | null {
  const createdAt = item.at;
  const id = sourceKey(item.type, item.id);
  if (item.type === "tool")
    return item.state === "working"
      ? null
      : {
          role: "tool",
          id,
          name: item.name,
          result: item.output,
          status: item.state === "cancelled" ? "interrupted" : item.state,
          createdAt,
        };
  if (!item.text) return null;
  return item.type === "agent"
    ? { role: "assistant", id, text: item.text, createdAt }
    : { role: "user", id, text: item.text, createdAt, author: item.author };
}

export function promptText(input: Turn["input"]) {
  const parts = input.filter((i) => i.visibility !== "agent-only");
  if (parts.some((i) => i.type !== "text"))
    throw new CloudError("Devin Cloud accepts text in BB. Add attachments in Devin.");
  const text = parts.map((i) => (i.type === "text" ? i.text : "")).join("\n");
  if (!text.trim()) throw new CloudError("Enter a message for Devin.");
  return text;
}

type Stop = { resolve: () => void; reject: (error: Error) => void };
type Request = { controller: AbortController; cancel: object };

function isReplayComplete({ method, params }: Notification) {
  const update = params.update;
  return (
    method === "session/update" &&
    typeof update === "object" &&
    update !== null &&
    "sessionUpdate" in update &&
    update.sessionUpdate === "replay_complete"
  );
}
export class Live {
  private readonly peer: Peer;
  private socket: Connection | undefined;
  private timeline = new Timeline();
  private buffer: Notification[] | null = [];
  private readonly requests = new Map<RpcId, Request>();
  private readonly openText = new Map<string, string>();
  private readonly openTools = new Map<string, Tool>();
  private readonly seen = new Set<string>();
  private readonly backgroundTools = new Set<string>();
  private readonly users = new Map<string, Chat>();
  private ended = false;
  private turn = false;
  private stopping: Stop | null = null;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private release: ReturnType<typeof setTimeout> | undefined;
  private initialized = false;
  constructor(peer: Peer) {
    this.peer = peer;
  }

  get ready() {
    return Boolean(this.initialized && !this.ended && this.socket?.connected);
  }
  get working() {
    return this.turn;
  }
  get busy() {
    return this.buffer !== null || this.stopping !== null || this.requests.size > 0;
  }
  get background() {
    return Math.max(this.backgroundTools.size, this.timeline.latest?.background ?? 0);
  }
  private emit(...deltas: Delta[]) {
    if (!this.ended && this.peer.current()) this.peer.host.emit(this.peer.row.threadId, deltas);
  }

  async connect(draft?: Connection) {
    const { network, row } = this.peer;
    const socket = draft ?? (await network.open(this.receive, this.closed));
    if (!this.peer.current() || this.ended) {
      socket.dispose();
      throw new CloudError("Stale connection.");
    }
    this.socket = socket;
    try {
      if (!draft) await socket.resume(row.id);
      if (!socket.connected || !this.peer.current() || this.ended)
        throw new CloudError("Connection superseded.");
      const buffered = this.buffer ?? [];
      if (!draft) await this.restore(buffered);
      if (!this.peer.current() || this.ended || !socket.connected)
        throw new CloudError("Stale connection.");
      this.buffer = null;
      this.initialized = true;
      for (const event of buffered) this.consume(event);
      this.peer.changed();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private resumeTool(item: Tool, foreground: Activity["state"], open: Tool[]) {
    if (
      this.timeline.backgroundTools.has(item.id) ||
      (foreground === "idle" && item.kind === "execute")
    )
      this.backgroundTools.add(item.id);
    else if (foreground !== "idle") open.push(item);
  }
  private async replay(past: Notification[]) {
    const open: Tool[] = [];
    const { row, host } = this.peer;
    for (const p of past) {
      if (p.params.sessionId !== row.id || p.id !== undefined) continue;
      this.timeline.update(p, row.updatedAt);
    }
    const entries: Transcript[] = [];
    const foreground =
      this.timeline.latest?.state ?? (row.state === "working" ? "running" : "idle");
    for (const item of this.timeline.items.values()) {
      if (item.type === "tool" && item.state === "working") {
        this.resumeTool(item, foreground, open);
        continue;
      }
      const value = historical(item);
      if (!value) continue;
      this.seen.add(value.id);
      if (item.type === "user" && this.echo(item)) continue;
      entries.push(value);
    }
    entries.sort((a, b) => a.createdAt - b.createdAt);
    // Native replay stores synchronously. The compatibility adapter queues
    // pages per thread until BB confirms each preceding turn.
    const pages = [];
    for (let n = 0; n < entries.length; n += 200)
      pages.push(
        Promise.resolve(
          host.externalSessions.replay({ ...identity(row), entries: entries.slice(n, n + 200) }),
        ),
      );
    await Promise.all(pages);
    this.timeline.discardClosed();
    return open;
  }
  private async restore(buffer: Notification[]) {
    const packets = buffer.splice(0);
    const marker = packets.findIndex(isReplayComplete);
    const past = marker === -1 ? packets : packets.slice(0, marker);
    const { row } = this.peer;
    const open = await this.replay(past);
    if (!this.peer.current() || this.ended) return;
    this.initialized = true;
    const live =
      marker < 0
        ? packets.filter((p) => p.id !== undefined || p.method === "$/cancel_request")
        : packets.slice(marker + 1);
    const snapshot = this.timeline.latest;
    if (snapshot && snapshot.state !== "idle") this.activity(snapshot);
    for (const t of open) this.tool(t);
    for (const p of live) this.consume(p);
    if (!this.timeline.latest && row.state === "working") this.start();
    if (
      this.timeline.latest &&
      this.timeline.latest.state !== "running" &&
      !this.requests.size &&
      this.turn
    )
      this.activity(this.timeline.latest);
    if (!this.working && !this.requests.size) this.closeLater();
  }

  readonly receive = (packet: Notification) => {
    if (this.ended || !this.peer.current()) return;
    if (packet.method !== "$/cancel_request" && packet.params.sessionId !== this.peer.row.id) {
      if (packet.id !== undefined) this.socket?.unsupported(packet.id);
      return;
    }
    if (this.buffer) {
      if (this.buffer.length >= 40000) {
        this.socket?.dispose();
        return;
      }
      this.buffer.push(packet);
    } else this.consume(packet);
  };
  private consume(packet: Notification) {
    if (packet.method === "$/cancel_request") {
      const id = packet.params.requestId ?? packet.params.id;
      if (typeof id === "string" || typeof id === "number") this.withdraw(id, true);
      return;
    }
    if (packet.id !== undefined) {
      this.ask(packet, packet.id);
      return;
    }
    const next = this.timeline.update(packet);
    if (next) this.apply(next);
  }
  private echo(user: Chat) {
    const { store, row } = this.peer;
    if (user.clientId) store.delivered(row.threadId, user.clientId, user.id);
    return store.isEcho(row.threadId, user.id);
  }
  private apply(item: Update) {
    if (item.type === "replay") return;
    if (item.type === "state") {
      this.activity(item);
      return;
    }
    if (item.type === "tool") {
      this.tool(item);
      return;
    }
    const source = sourceKey(item.type, item.id);
    if (item.type === "user") {
      if (this.seen.has(source) || this.echo(item)) return;
      this.users.set(item.id, item);
      return;
    }
    if (this.seen.has(source) || !item.text) return;
    this.start();
    this.flushUsers();
    const previous = this.openText.get(source);
    const key = { providerItemId: source };
    if (previous === undefined)
      this.emit({ kind: "item.open", key, item: { type: "agentMessage", text: "" } });
    const prefix = previous ?? "";
    if (item.text.startsWith(prefix) && item.text.length > prefix.length)
      this.emit({
        kind: "item.textDelta",
        key,
        channel: "agentMessage",
        text: item.text.slice(prefix.length),
      });
    this.openText.set(source, item.text);
  }
  private start() {
    clearTimeout(this.release);
    if (this.turn) return;
    this.turn = true;
    this.emit({ kind: "turn.open" });
  }
  private flushUsers() {
    for (const user of this.users.values()) {
      const key = sourceKey("user", user.id);
      if (this.seen.has(key) || this.echo(user) || !user.text) continue;
      const delta = {
        kind: "input.provider" as const,
        providerItemId: key,
        text: user.author ? user.author + " · " + user.text : user.text,
      };
      this.emit(delta);
      this.seen.add(key);
    }
    this.users.clear();
  }
  private tool(t: Tool) {
    const key = { providerItemId: sourceKey("tool", t.id) };
    if (this.seen.has(key.providerItemId)) return;
    if (!this.turn && this.backgroundTools.has(t.id)) {
      if (t.state !== "working") {
        this.backgroundTools.delete(t.id);
        this.peer.changed();
        this.closeLater();
      }
      return;
    }
    this.start();
    this.flushUsers();
    const previous = this.openTools.get(t.id);
    const item = t.command
      ? { type: "command" as const, command: t.command, cwd: "/", description: t.name }
      : { type: "tool" as const, tool: t.name };
    if (!previous) this.emit({ kind: "item.open", key, item });
    if (t.state === "working") {
      if (t.command && t.output !== previous?.output && t.output)
        this.emit({ kind: "command.outputSnapshot", key, text: t.output });
      else if (!t.command && t.output && t.output !== previous?.output)
        this.emit({ kind: "item.progress", key, message: t.output.slice(-1000) });
      this.openTools.set(t.id, t);
    } else {
      this.emit({
        kind: "item.close",
        key,
        item,
        status: t.state === "cancelled" ? "interrupted" : t.state,
        ...(t.command ? { aggregatedOutput: t.output } : { resultText: t.output }),
      });
      this.openTools.delete(t.id);
      this.seen.add(key.providerItemId);
    }
  }
  private activity(state: Activity, grace = 400) {
    clearTimeout(this.idle);
    if (state.state === "running") {
      this.start();
      this.flushUsers();
      return;
    }
    if (this.requests.size && !this.stopping) return;
    if (!this.turn && !this.stopping) {
      this.peer.changed();
      this.closeLater();
      return;
    }
    this.idle = setTimeout(() => this.finish(state), state.reason === "cancelled" ? 0 : grace);
  }
  private endTools(state: Activity) {
    for (const t of this.openTools.values()) {
      const background =
        this.timeline.backgroundTools.has(t.id) ||
        (state.reason === "cancelled" && t.kind === "execute");
      if (background) this.backgroundTools.add(t.id);
      this.tool({
        ...t,
        state: state.reason === "error" ? "failed" : "cancelled",
        output: background
          ? [t.output, "Continuing in Devin."].filter(Boolean).join("\n")
          : t.output,
      });
      if (background) this.seen.delete(sourceKey("tool", t.id));
    }
    this.openTools.clear();
  }
  private finish(state: Activity) {
    if (this.ended || !this.peer.current()) return;
    this.withdraw();
    if (this.turn) {
      this.flushUsers();
      for (const [id, text] of this.openText) {
        this.emit({
          kind: "item.textClose",
          channel: "agentMessage",
          key: { providerItemId: id },
          text,
        });
        this.seen.add(id);
      }
      this.openText.clear();
      this.endTools(state);
      const status =
        state.reason === "cancelled"
          ? "interrupted"
          : state.reason === "error"
            ? "failed"
            : "completed";
      this.emit({ kind: "turn.boundary", status });
      this.turn = false;
    }
    this.stopping?.resolve();
    this.stopping = null;
    this.peer.finished(state);
    this.closeLater();
  }
  private closeLater() {
    clearTimeout(this.release);
    if (this.background || this.requests.size) return;
    this.release = setTimeout(() => {
      if (!this.turn && !this.busy && !this.background) this.socket?.dispose();
    }, 30000);
    this.release.unref?.();
  }
  private ask(request: Notification, id: RpcId) {
    const decision = decisionFor(request);
    if (!decision) {
      this.socket?.unsupported(id);
      this.peer.warn("This request must be answered in Devin.");
      return;
    }
    if (this.requests.has(id)) return;
    clearTimeout(this.idle);
    this.start();
    this.flushUsers();
    const controller = new AbortController();
    const { signal } = controller;
    const args: Interaction & { signal: AbortSignal } = {
      threadId: this.peer.row.threadId,
      providerTurnId: null,
      payload: decision.payload,
      signal,
    };
    this.requests.set(id, { controller, cancel: decision.cancel });
    void this.peer.host
      .requestInteraction(args)
      .then(async (answer) => {
        if (signal.aborted || !this.ready) return undefined;
        await this.peer.validate();
        if (
          this.peer.current() &&
          !signal.aborted &&
          this.ready &&
          this.requests.get(id)?.controller === controller
        )
          this.socket?.respond(id, decision.answer(answer));
        return undefined;
      })
      .catch(() => {
        if (!signal.aborted && !this.ended)
          this.peer.warn("Couldn’t confirm this decision. Check Devin before responding again.");
      })
      .finally(() => {
        if (this.requests.get(id)?.controller === controller) this.requests.delete(id);
        if (
          this.ready &&
          !this.requests.size &&
          this.timeline.latest &&
          this.timeline.latest.state !== "running"
        )
          this.activity(this.timeline.latest, 2500);
      });
  }
  private withdraw(target?: RpcId, reply = false) {
    for (const [id, req] of this.requests) {
      if (target !== undefined && id !== target) continue;
      this.requests.delete(id);
      req.controller.abort();
      if (reply && this.socket?.connected) this.socket.respond(id, req.cancel);
      if (
        reply &&
        !this.requests.size &&
        this.timeline.latest &&
        this.timeline.latest.state !== "running"
      )
        this.activity(this.timeline.latest, 2500);
    }
  }
  async send(params: Turn) {
    if (!this.socket?.connected || !this.ready || this.buffer || this.stopping)
      throw new CloudError("Wait for Devin to reconnect before sending.");
    const { store, row } = this.peer;
    const text = promptText(params.input);
    if (!store.begin(row.threadId, params.clientRequestId))
      throw new CloudError("This message was already submitted.");
    clearTimeout(this.release);
    clearTimeout(this.idle);
    this.buffer = [];
    try {
      const messageId = await this.socket.prompt(row.id, text, params.clientRequestId);
      store.delivered(row.threadId, params.clientRequestId, messageId);
      if (!this.peer.current() || this.ended)
        throw new CloudError("Connection changed after delivery.");
      this.emit({ kind: "input.accepted", clientRequestId: params.clientRequestId });
      this.start();
      this.flushUsers();
    } catch (error) {
      if (error instanceof CloudError && error.code !== undefined) store.abandon(row.threadId);
      else if (store.uncertain(row.threadId)) {
        this.peer.changed();
        throw new CloudError(
          "Devin didn’t confirm delivery. Check the session before sending again.",
        );
      }
      throw error;
    } finally {
      const queue = this.buffer;
      this.buffer = null;
      if (!this.ended && this.peer.current()) for (const packet of queue) this.consume(packet);
    }
  }
  async interrupt() {
    if (!this.turn || !this.socket?.connected || this.buffer || this.stopping)
      throw new CloudError("No confirmed foreground work to interrupt.");
    const socket = this.socket;
    let pending!: Stop;
    const result = new Promise<void>((resolve, reject) => {
      pending = { resolve, reject };
    });
    this.stopping = pending;
    const timeout = setTimeout(
      () => pending.reject(new CloudError("Devin hasn’t confirmed Stop. Check the session.")),
      15000,
    );
    try {
      socket.interrupt(this.peer.row.id);
      await result;
    } finally {
      clearTimeout(timeout);
      this.stopping = null;
    }
  }
  readonly closed = () => {
    if (this.ended) return;
    this.dispose();
    this.peer.lost();
  };
  dispose(finish = false) {
    if (this.ended) return;
    if (finish && this.turn) {
      this.withdraw();
      this.emit({ kind: "turn.boundary", status: "interrupted" });
      this.turn = false;
    }
    this.ended = true;
    this.initialized = false;
    clearTimeout(this.release);
    clearTimeout(this.idle);
    this.withdraw();
    this.stopping?.reject(new CloudError("Devin disconnected before confirming Stop."));
    this.stopping = null;
    this.socket?.dispose();
  }
}
