import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { z } from "zod";
import { listPage, metadata, orgId, sessionId, type Principal, type Session } from "./metadata.ts";

export class CloudError extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.code = code;
  }
}

const id = z.union([z.string(), z.number()]);
export type RpcId = z.infer<typeof id>;
const packet = z.object({
  jsonrpc: z.literal("2.0"),
  id: id.optional(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number() }).optional(),
});
export type Notification = { method: string; params: Record<string, unknown>; id?: RpcId };
const init = z.object({ protocolVersion: z.literal(2) });
const config = z.object({
  configId: z.string(),
  currentValue: z.unknown(),
  options: z.array(z.object({ value: z.string() })).optional(),
});
const optionResult = z.object({ configOptions: z.array(config).default([]) });
const allocated = optionResult.extend({ sessionId });
const accepted = z.object({ messageId: z.string().min(1).optional() });
const echo = z.object({
  sessionId,
  update: z.object({
    sessionUpdate: z.enum(["user_message", "user_message_chunk"]),
    messageId: z.string().min(1),
    _meta: z.object({ "cognition.ai/clientMessageId": z.string() }),
  }),
});
const defaults = { cwd: "/", mcpServers: [] };
type Request = { name: string; resolve: (v: unknown) => void; reject: (error: Error) => void };
type Socket = Pick<WebSocket, "readyState" | "send" | "on" | "ping" | "terminate" | "close">;
type Listener = (message: Notification) => void;

export class Acp {
  private readonly pending = new Map<RpcId, Request>();
  private readonly echoes = new Map<
    string,
    { target: string; resolve: (value: string | null) => void }
  >();
  private ended = false;
  private ping: ReturnType<typeof setInterval> | undefined;
  private alive = true;
  private readonly ws: Socket;
  private readonly onPacket: Listener;
  private readonly onDisconnect: () => void;
  private constructor(ws: Socket, onPacket: Listener, onDisconnect: () => void) {
    this.ws = ws;
    this.onPacket = onPacket;
    this.onDisconnect = onDisconnect;
  }
  static async open(
    token: string,
    signal: AbortSignal,
    onPacket: Listener,
    onDisconnect: () => void,
    connect = (secret: string): Socket =>
      new WebSocket("wss://api.devin.ai/acp/live", {
        headers: { Authorization: "Bearer " + secret },
        handshakeTimeout: 15000,
        maxPayload: 16 * 1024 * 1024,
        followRedirects: false,
      }),
  ) {
    signal.throwIfAborted();
    const ws = connect(token);
    const peer = new Acp(ws, onPacket, onDisconnect);
    const abort = () => peer.dispose();
    signal.addEventListener("abort", abort, { once: true });
    ws.on("close", () => {
      signal.removeEventListener("abort", abort);
      peer.finish();
    });
    ws.on("message", (data) => peer.receive(data.toString()));
    ws.on("pong", () => {
      peer.alive = true;
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new CloudError("Devin connection timed out.")),
          16000,
        );
        const fail = () => {
          clearTimeout(timer);
          reject(new CloudError("Couldn’t connect to Devin Cloud. Check your token and network."));
        };
        ws.on("error", () => {
          fail();
          peer.finish();
        });
        ws.on("close", fail);
        ws.on("open", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      init.parse(
        await peer.call("initialize", {
          protocolVersion: 2,
          info: { name: "bb-devin", version: "1" },
          capabilities: { elicitation: { form: {} } },
        }),
      );
      if (peer.ended) throw new CloudError("Devin disconnected.");
      peer.ping = setInterval(() => {
        if (!peer.alive) {
          peer.ws.terminate();
          return;
        }
        peer.alive = false;
        peer.ws.ping();
      }, 25000);
      peer.ping.unref?.();
      return peer;
    } catch (error) {
      peer.dispose();
      throw error;
    }
  }
  get connected() {
    return !this.ended && this.ws.readyState === 1;
  }
  private finish() {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.ping);
    for (const r of this.pending.values())
      r.reject(new CloudError("Devin disconnected before confirming " + r.name + "."));
    this.pending.clear();
    for (const echo of this.echoes.values()) echo.resolve(null);
    this.echoes.clear();
    this.onDisconnect();
  }
  dispose() {
    if (this.ended) return;
    this.finish();
    if (this.ws.readyState === 0) this.ws.terminate();
    else this.ws.close();
  }
  private receive(text: string) {
    if (this.ended) return;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      this.dispose();
      return;
    }
    const parsed = packet.safeParse(value);
    if (!parsed.success) {
      this.dispose();
      return;
    }
    const p = parsed.data;
    if (p.method === "session/update" && this.echoes.size) {
      const result = echo.safeParse(p.params);
      if (result.success) {
        const { sessionId, update } = result.data;
        const waiter = this.echoes.get(update._meta["cognition.ai/clientMessageId"]);
        if (waiter?.target === sessionId) waiter.resolve(update.messageId);
      }
    }
    if (p.method !== undefined) {
      try {
        this.onPacket({ method: p.method, params: p.params ?? {}, id: p.id });
      } catch {
        this.dispose();
      }
      return;
    }
    if (p.id === undefined) return;
    const waiting = this.pending.get(p.id);
    if (!waiting) return;
    this.pending.delete(p.id);
    if (p.error)
      waiting.reject(
        new CloudError(
          "Devin could not complete " + waiting.name + " (" + p.error.code + ").",
          p.error.code,
        ),
      );
    else waiting.resolve(p.result);
  }
  private write(data: object) {
    if (!this.connected) throw new CloudError("Devin Cloud is disconnected.");
    this.ws.send(JSON.stringify({ jsonrpc: "2.0", ...data }));
  }
  private call(method: string, params: object): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new CloudError(
            "Devin did not confirm " + method + " in time. Check the session before retrying.",
          ),
        );
        this.dispose();
      }, 30000);
      this.pending.set(id, {
        name: method,
        resolve: (data) => {
          clearTimeout(timer);
          resolve(data);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        this.write({ method, id, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  respond(id: RpcId, result: object) {
    this.write({ id, result });
  }
  unsupported(id: RpcId) {
    this.write({ id, error: { code: -32601, message: "Unsupported request" } });
  }
  async *list(org: string, updatedAfter?: number) {
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = listPage.parse(
        await this.call("session/list", {
          cursor,
          _meta: {
            "cognition.ai/orgIds": [orgId.parse(org)],
            "cognition.ai/archivedStatus": "ALL",
            ...(updatedAfter === undefined
              ? {}
              : { "cognition.ai/updatedAfter": new Date(updatedAfter).toISOString() }),
          },
        }),
      );
      const sessions: Session[] = [];
      let skipped = 0;
      for (const row of page.sessions) {
        const parsed = metadata.safeParse(row);
        if (!parsed.success || parsed.data.org !== org) {
          skipped++;
          continue;
        }
        sessions.push(parsed.data);
      }
      yield { sessions, skipped };
      cursor = page.nextCursor ?? undefined;
      if (!cursor) return;
      if (seen.has(cursor)) throw new CloudError("Devin returned a repeated sessions cursor.");
      seen.add(cursor);
    } while (cursor);
  }
  async draft(who: Principal, repo: string | null) {
    const session = allocated.parse(
      await this.call("session/new", {
        ...defaults,
        _meta: { "cognition.ai/orgId": orgId.parse(who.org) },
      }),
    );
    const org = session.configOptions.find((c) => c.configId === "org_id");
    if (org?.currentValue !== who.org)
      throw new CloudError("Devin couldn’t confirm the selected workspace.");
    if (repo !== null) {
      const options = session.configOptions.find((c) => c.configId === "repos")?.options ?? [];
      const matches = options.filter((o) => o.value.toLowerCase() === repo.toLowerCase());
      const value = matches[0]?.value;
      if (matches.length !== 1 || !value)
        throw new CloudError(
          "Devin could not match this project to one available repository. Check the workspace and Git remote.",
        );
      const result = optionResult.parse(
        await this.call("session/set_config_option", {
          sessionId: session.sessionId,
          configId: "repos",
          type: "value",
          value,
        }),
      );
      if (!result.configOptions.some((o) => o.configId === "repos" && o.currentValue === value))
        throw new CloudError("Devin didn’t confirm the requested repository.");
    }
    return session.sessionId;
  }
  async resume(target: string) {
    const result = z.object({ sessionId: sessionId.optional() }).parse(
      await this.call("session/resume", {
        ...defaults,
        sessionId: sessionId.parse(target),
        replayFrom: { type: "start" },
      }),
    );
    if (result.sessionId && result.sessionId !== target) {
      this.dispose();
      throw new CloudError("Devin returned another session.");
    }
  }
  async prompt(target: string, text: string, key: string) {
    if (this.echoes.has(key)) throw new CloudError("This message is already being delivered.");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const received = new Promise<string | null>((resolve) =>
      this.echoes.set(key, { target, resolve }),
    );
    try {
      const result = accepted.parse(
        await this.call("session/prompt", {
          sessionId: sessionId.parse(target),
          idempotencyKey: key,
          prompt: [{ type: "text", text }],
          _meta: { "cognition.ai/clientMessageId": key },
        }),
      );
      if (result.messageId) return result.messageId;
      timer = setTimeout(() => this.echoes.get(key)?.resolve(null), 12000);
      const id = await received;
      if (!id)
        throw new CloudError(
          "Devin didn’t confirm this message. Check the session before retrying.",
        );
      return id;
    } finally {
      clearTimeout(timer);
      this.echoes.delete(key);
    }
  }
  interrupt(target: string) {
    this.write({ method: "session/cancel", params: { sessionId: sessionId.parse(target) } });
  }
}
