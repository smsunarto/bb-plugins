import { z } from "zod";
import type { Notification } from "./connection.ts";

const sourceId = z
  .string()
  .min(1)
  .max(512)
  .refine((v) => !v.includes("\u001f"));
const field = z.record(z.string(), z.unknown());
const block = z.object({
  type: z.string(),
  text: z.string().optional(),
  content: field.optional(),
  uri: z.string().optional(),
});
function textOf(input: unknown) {
  const values = Array.isArray(input) ? input : [input];
  return values
    .map((value) => {
      const result = block.safeParse(value);
      if (!result.success) return "";
      const b = result.data;
      if (b.type === "text") return b.text ?? "";
      if (b.type === "content" && b.content?.type === "text" && typeof b.content.text === "string")
        return b.content.text;
      if (b.type === "image" || b.type === "audio" || b.type === "resource")
        return "[Attachment in Devin]";
      return "";
    })
    .join("");
}
const rawEvent = z.object({ sessionUpdate: z.string(), _meta: field.optional() }).passthrough();
const state = z.object({
  state: z.enum(["idle", "running", "requires_action", "unknown"]),
  stopReason: z.string().nullish(),
  background: z.array(z.unknown()).nullish(),
});
const message = z.object({ messageId: sourceId, content: z.unknown().optional() });
const tool = z.object({
  toolCallId: sourceId,
  title: z.string().nullish(),
  kind: z.string().nullish(),
  status: z.string().nullish(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
  content: z.unknown().optional(),
});
type Source = { id: string; at: number };
export type Chat = Source & {
  type: "user" | "agent";
  text: string;
  author?: string;
  clientId?: string;
};
export type Tool = Source & {
  type: "tool";
  name: string;
  kind: string;
  state: "working" | "completed" | "failed" | "cancelled";
  output: string;
  command?: string;
};
export type Entry = Chat | Tool;
export type Activity = {
  type: "state";
  state: "idle" | "running" | "requires_action";
  reason: string | null;
  background: number;
};
export type Update = Entry | Activity | { type: "replay" };
function timestamp(meta: Record<string, unknown> | undefined, now: number) {
  const value =
    meta?.["cognition.ai/createdAtMs"] ??
    meta?.["cognition.ai/createdAt"] ??
    meta?.["cognition.ai/timestamp"];
  const n = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : now;
}
type Raw = z.infer<typeof rawEvent>;
function toolOutput(op: string, t: z.infer<typeof tool>, prior?: Tool) {
  if (op === "tool_call_content_chunk") return (prior?.output ?? "") + textOf(t.content);
  if (t.content !== undefined) return textOf(t.content);
  return typeof t.rawOutput === "string" ? t.rawOutput : (prior?.output ?? "");
}
function toolState(status: string | null | undefined) {
  return status === "completed" || status === "failed" || status === "cancelled"
    ? status
    : "working";
}
export class Timeline {
  readonly items = new Map<string, Entry>();
  latest: Activity | null = null;
  readonly backgroundTools = new Set<string>();
  private state(raw: Raw) {
    const s = state.parse(raw);
    if (s.background) {
      this.backgroundTools.clear();
      for (const entry of s.background) {
        const job = field.safeParse(entry).data;
        if (job?.type === "tool_call" && typeof job.toolCallId === "string")
          this.backgroundTools.add(job.toolCallId);
      }
    }
    if (s.state === "unknown") return null;
    const latest: Activity = {
      type: "state",
      state: s.state,
      reason: s.stopReason ?? null,
      background: s.background?.length ?? this.latest?.background ?? 0,
    };
    this.latest = latest;
    return latest;
  }
  private message(raw: Raw, at: number) {
    const op = raw.sessionUpdate;
    const m = message.parse(raw),
      id = m.messageId;
    const type = op.startsWith("user") ? "user" : "agent";
    const key = type + ":" + id;
    const previous = this.items.get(key);
    if (previous && previous.type !== type) return null;
    const append = op.endsWith("_chunk");
    const text =
      (append || m.content === undefined ? (previous?.text ?? "") : "") + textOf(m.content);
    if (previous?.text === text) return null;
    const sender = field.safeParse(raw._meta?.["cognition.ai/sender"]).data;
    const author = typeof sender?.name === "string" ? sender.name.trim().slice(0, 512) : undefined;
    const client = raw._meta?.["cognition.ai/clientMessageId"];
    const item: Chat = {
      type,
      id,
      text,
      at: previous?.at ?? at,
      author: author ?? previous?.author,
      clientId: typeof client === "string" ? client : previous?.clientId,
    };
    this.items.set(key, item);
    return item;
  }
  private tool(raw: Raw, at: number) {
    const op = raw.sessionUpdate;
    const eventType = raw._meta?.["cognition.ai/eventType"];
    if (
      eventType === "acu_consumption_at_last_user_interaction" ||
      eventType === "session_analysis" ||
      eventType === "devin_suspended"
    )
      return null;
    const t = tool.parse(raw),
      id = t.toolCallId;
    const key = "tool:" + id;
    const prior = this.items.get(key);
    if (prior && prior.type !== "tool") return null;
    const args = field.safeParse(t.rawInput).data;
    const reportedCommand = args?.command ?? raw._meta?.["cognition.ai/command"];
    const command = typeof reportedCommand === "string" ? reportedCommand : prior?.command;
    const output = toolOutput(op, t, prior);
    const status = t.status === undefined ? prior?.state : t.status;
    const item: Tool = {
      type: "tool",
      id,
      at: prior?.at ?? at,
      name: (t.title?.trim() || prior?.name || t.kind || "Devin tool").slice(0, 512),
      kind: t.kind ?? prior?.kind ?? "other",
      state: toolState(status),
      output: output.slice(-32768),
      ...(command ? { command: command.slice(0, 4096) } : {}),
    };
    this.items.set(key, item);
    return item;
  }
  discardClosed() {
    for (const [key, item] of this.items)
      if (item.type !== "tool" || item.state !== "working") this.items.delete(key);
  }
  update(event: Notification, now = Date.now()): Update | null {
    if (event.method !== "session/update") return null;
    const raw = rawEvent.parse(event.params.update);
    const at = timestamp(raw._meta ?? field.safeParse(event.params._meta).data, now);
    switch (raw.sessionUpdate) {
      case "replay_complete":
        return { type: "replay" };
      case "state_update":
        return this.state(raw);
      case "user_message":
      case "user_message_chunk":
      case "agent_message":
      case "agent_message_chunk":
        return this.message(raw, at);
      case "tool_call":
      case "tool_call_update":
      case "tool_call_content_chunk":
        return this.tool(raw, at);
      default:
        return null;
    }
  }
}
