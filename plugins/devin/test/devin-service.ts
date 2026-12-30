import { createServer } from "node:http";
import { once } from "node:events";
import { type AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import type { Session } from "../src/server/cloud/metadata.ts";
import { Acp } from "../src/server/cloud/connection.ts";
import { Api, type Message } from "../src/server/cloud/api.ts";
import type { Network } from "../src/server/cloud/types.ts";

export const who = { user: "me", org: "org-test" };
export const text = (value: string) => ({ type: "text" as const, text: value });
export const created = 1750000000000;
export const chat = (
  event_id: string,
  source: "user" | "devin",
  message: string,
  created_at = created,
): Message => ({
  event_id,
  source,
  message,
  created_at,
  ...(source === "user" ? { user_id: "me", username: "User" } : {}),
});
export function session(suffix: string, patch: Partial<Session> = {}): Session {
  return {
    fromRest: false,
    id: "devin-" + suffix,
    title: "Remote task",
    org: who.org,
    updatedAt: created + 10000,
    createdAt: created,
    creator: who.user,
    assignees: [],
    automation: null,
    isAutomation: false,
    archived: false,
    archivedAt: null,
    state: "finished",
    lifecycle: "running",
    lastTurn: "end-1",
    childCount: 0,
    repos: [],
    locked: false,
    ownerOnly: false,
    ...patch,
  };
}
function toAcp(s: Session) {
  const iso = (n: number) => new Date(n).toISOString();
  return {
    sessionId: s.id,
    title: s.title,
    updatedAt: iso(s.updatedAt),
    _meta: {
      "cognition.ai/orgId": s.org,
      "cognition.ai/statusEnum": s.state,
      "cognition.ai/creatorUserId": s.creator,
      "cognition.ai/sessionAssignees": s.assignees?.map((userId) => ({ userId })) ?? null,
      "cognition.ai/automationId": s.automation,
      "cognition.ai/isAutomation": s.isAutomation,
      "cognition.ai/sessionLifecycle": s.lifecycle,
      "cognition.ai/createdAt": iso(s.createdAt),
      "cognition.ai/isArchived": s.archived,
      "cognition.ai/archivedAt": s.archivedAt ? iso(s.archivedAt) : null,
      "cognition.ai/latestTurnEndEventId": s.lastTurn,
      "cognition.ai/sessionRepos": s.repos.map((name) => ({ name })),
      "cognition.ai/directChildrenCount": s.childCount,
      "cognition.ai/readonly": s.locked,
      "cognition.ai/ownerOnlyWrite": s.ownerOnly,
    },
  };
}
export async function eventually(test: () => boolean, what = "condition") {
  const until = Date.now() + 4000;
  while (!test()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what);
    await sleep(5);
  }
}
type Params = Record<string, unknown>;
type Packet = {
  id?: number | string;
  method?: string;
  params?: Params;
  result?: unknown;
  error?: unknown;
};
const details = (children: Map<string, string[]>, s: Session) => ({
  session_id: /^devin-[a-f0-9]{32}$/.test(s.id) ? s.id.slice(6) : s.id,
  org_id: s.org,
  title: s.title,
  is_archived: s.archived,
  status: s.lifecycle ?? "running",
  user_id: s.creator,
  automation_id: s.automation,
  child_session_ids: children.get(s.id) ?? [],
  updated_at: Math.floor(s.updatedAt / 1000),
  created_at: Math.floor(s.createdAt / 1000),
  pull_requests: [{ pr_url: "https://example.com/pull/1" }, { pr_url: "javascript:noop()" }],
});
export class DevinService {
  readonly jobs = new Map<string, Session>();
  readonly history = new Map<string, Message[]>();
  readonly children = new Map<string, string[]>();
  readonly methods: { method: string; params: Params }[] = [];
  readonly requests: string[] = [];
  readonly responses: Packet[] = [];
  readonly errors = new Map<string, number>();
  readonly httpOnly = new Set<string>();
  readonly noDetail = new Set<string>();
  sleepPending = false;
  readonly replay = new Map<string, Packet[]>();
  readonly clients = new Map<string, WebSocket>();
  readonly server = createServer();
  readonly ws = new WebSocketServer({ server: this.server });
  readonly availableRepos = ["owner/repo", "other/project"];
  private nonce = 0;
  private base = "";
  pageSize = 20;
  noMarker = false;
  taggedReceipt = false;
  loseReceipt = false;
  loseArchive = false;
  failList = false;
  repeatPage = false;
  onPrompt: (id: string) => void = () => {};
  get endpoint() {
    return this.base;
  }
  private mutate(id: string, action: string | undefined) {
    if (action !== "archive" && action !== "unarchive") throw Error("Unexpected action");
    this.archive(id, action === "archive");
    if (action === "archive" && this.sleepPending) this.change(id, { lifecycle: "running" });
    if (!this.loseArchive) return true;
    this.loseArchive = false;
    return false;
  }
  async listen() {
    this.server.on("request", (req, res) => {
      const url = new URL(req.url ?? "", this.base);
      const call = req.method + " " + url.pathname;
      this.requests.push(call);
      const send = (data: unknown, code = 200) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      const page = (rows: unknown[]) => {
        const start = Number(url.searchParams.get("after") ?? 0);
        const end =
          start + Math.min(this.pageSize, Number(url.searchParams.get("first")) || this.pageSize);
        send({
          items: rows.slice(start, end),
          has_next_page: rows.length > end,
          end_cursor: String(end),
        });
      };
      if (req.headers.authorization !== "Bearer cog_fixture") return send({}, 401);
      const err = this.errors.get(call);
      if (err) return send({}, err);
      if (url.pathname === "/v3/self")
        return send({
          principal_type: "pat_user",
          user_id: who.user,
          devin_sessions_org_id: who.org,
        });
      const prefix = "/v3/organizations/" + who.org + "/";
      if (!url.pathname.startsWith(prefix)) return send({}, 403);
      const [resource, id, action] = url.pathname.slice(prefix.length).split("/");
      if (resource === "automations")
        return page([
          { automation_id: "mine", created_by: { type: "user", id: "me" } },
          { automation_id: "theirs", created_by: { type: "user", id: "someone" } },
        ]);
      if (resource !== "sessions") return send({}, 404);
      if (!id)
        return page(
          [...this.jobs.values()]
            .filter((job) => !this.noDetail.has(job.id))
            .map((s) => details(this.children, s)),
        );
      const job = this.jobs.get(id);
      if (!job) return send({}, 404);
      if (action === "messages") return page(this.history.get(id) ?? []);
      if (req.method === "POST") {
        if (!this.mutate(id, action)) {
          res.destroy();
          return;
        }
      }
      send(details(this.children, job));
    });
    this.ws.on("connection", (socket) => {
      socket.on("message", (data) => this.receive(socket, JSON.parse(data.toString())));
      socket.on("close", () => {
        for (const [id, client] of this.clients) if (client === socket) this.clients.delete(id);
      });
    });
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    this.base = "http://127.0.0.1:" + (this.server.address() as AddressInfo).port;
    return this;
  }
  close() {
    for (const client of this.ws.clients) client.terminate();
    this.ws.close();
    this.server.close();
    this.server.closeAllConnections();
  }
  network(signal: AbortSignal): Network {
    const api = new Api("cog_fixture", signal, (url, init) =>
      fetch(this.base + new URL(url).pathname + new URL(url).search, init),
    );
    return {
      api,
      open: (handler, closed) =>
        Acp.open(
          "cog_fixture",
          signal,
          handler,
          closed,
          () => new WebSocket(this.base.replace("http", "ws")),
        ),
    };
  }
  add(suffix: string, patch: Partial<Session> = {}) {
    const job = session(suffix, patch);
    this.jobs.set(job.id, job);
    this.history.set(job.id, [
      chat("Q-" + job.id, "user", "question"),
      chat("A-" + job.id, "devin", "reply", created + 8000),
    ]);
    return job;
  }
  change(id: string, patch: Partial<Session>) {
    const job = this.jobs.get(id);
    if (!job) throw new Error("Missing job");
    Object.assign(job, { updatedAt: job.updatedAt + 1000 }, patch);
  }
  archive(id: string, archived = true) {
    const job = this.jobs.get(id);
    if (!job) return;
    this.change(id, {
      archived,
      archivedAt: archived ? job.updatedAt + 1000 : null,
      lifecycle: "suspended",
      state: "finished",
    });
    if (archived) for (const child of this.children.get(id) ?? []) this.archive(child);
  }
  count(method: string) {
    return this.methods.filter((r) => r.method === method).length;
  }
  get writes() {
    return this.requests.filter((r) => r.startsWith("POST "));
  }
  push(id: string, packet: Packet) {
    const ws = this.clients.get(id);
    if (!ws) throw new Error("No client for " + id);
    ws.send(JSON.stringify({ jsonrpc: "2.0", ...packet }));
  }
  update(id: string, sessionUpdate: string, payload: Params = {}) {
    this.push(id, {
      method: "session/update",
      params: { sessionId: id, update: { sessionUpdate, ...payload } },
    });
  }
  ask(id: string, requestId: number) {
    this.push(id, {
      method: "session/request_permission",
      id: requestId,
      params: {
        sessionId: id,
        toolCall: {
          title: "Run a check",
          toolCallId: "tool",
          rawInput: { command: "printf hello" },
        },
        options: [
          { kind: "allow_once", name: "Run once", optionId: "yes" },
          { kind: "reject_once", name: "Skip", optionId: "no" },
        ],
      },
    });
  }
  private prompt(ws: WebSocket, sid: string, p: Params, reply: (result: unknown) => void) {
    if (!this.jobs.has(sid)) this.add(sid.slice(6), { lastTurn: null });
    this.change(sid, { state: "working", lifecycle: "running" });
    const messageId = "echo-" + ++this.nonce;
    if (this.taggedReceipt) {
      reply({ _meta: { "cognition.ai/session": {} } });
      this.update(sid, "user_message", { messageId: "different", content: p.prompt });
      this.update(sid, "user_message", { messageId, content: p.prompt, _meta: p._meta });
      this.update(sid, "state_update", { state: "running" });
      return;
    }
    this.update(sid, "user_message", { messageId, content: p.prompt });
    this.update(sid, "state_update", { state: "running" });
    this.onPrompt(sid);
    if (this.loseReceipt) {
      this.loseReceipt = false;
      ws.close();
      return;
    }
    return reply({ messageId });
  }
  private resume(sid: string, ws: WebSocket) {
    const row = this.jobs.get(sid);
    if (!row) return;
    this.clients.set(sid, ws);
    for (const event of this.replay.get(sid) ?? []) this.push(sid, event);
    if (!this.noMarker) this.update(sid, "replay_complete");
    this.update(sid, "state_update", { state: row.state === "working" ? "running" : "idle" });
  }
  private listPage(cursor: unknown) {
    const start = Number(cursor ?? 0),
      end = start + this.pageSize;
    const rows = [...this.jobs.values()].filter((j) => !this.httpOnly.has(j.id)).map(toAcp);
    return {
      sessions: rows.slice(start, end),
      nextCursor: end >= rows.length ? null : String(this.repeatPage ? 0 : end),
    };
  }
  private receive(ws: WebSocket, packet: Packet) {
    const { id, method, params: p = {} } = packet;
    if (!method) {
      this.responses.push(packet);
      return;
    }
    this.methods.push({ method, params: p });
    const reply = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    const fail = () =>
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "fixture" } }));
    const sid = String(p.sessionId);
    if (method === "initialize") return reply({ protocolVersion: 2 });
    if (method === "session/list") {
      if (this.failList) return fail();
      return reply(this.listPage(p.cursor));
    }
    if (method === "session/new") {
      const name = "devin-from-bb-" + ++this.nonce;
      this.clients.set(name, ws);
      return reply({
        sessionId: name,
        configOptions: [
          { configId: "org_id", currentValue: who.org },
          {
            configId: "repos",
            currentValue: "",
            options: this.availableRepos.map((value) => ({ value })),
          },
        ],
      });
    }
    if (method === "session/set_config_option")
      return reply({ configOptions: [{ configId: "repos", currentValue: p.value }] });
    if (method === "session/resume") {
      if (!this.jobs.has(sid)) return fail();
      this.resume(sid, ws);
      return reply({ sessionId: sid });
    }
    if (method === "session/prompt") {
      if (this.clients.get(sid) !== ws) return fail();
      return this.prompt(ws, sid, p, reply);
    }
    if (method === "session/cancel") {
      this.change(sid, { state: "finished", lastTurn: "cancelled" });
      return this.update(sid, "state_update", {
        state: "idle",
        stopReason: "cancelled",
        background: [{ type: "tool_call", toolCallId: "bg" }],
      });
    }
    fail();
  }
}
