/**
 * The conversation's rules, pure: what a Linear `prompted` event says, and
 * the words the plugin posts. The inbox (inbox.ts) and the mirror (mirror.ts)
 * act on them.
 *
 * **Questions are answered in bb.** Any pending bb interaction gets one
 * `elicitation` in Linear that names only its kind (a question, a permission
 * request, a form, a request) and links the bb thread, or names it when bb
 * has no URL. The provider's text never reaches Linear: it cannot be proven
 * safe to show. Nothing from Linear answers it (a reply there is passed on as
 * a follow-up).
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Option, Schema } from "effect";
import { final } from "./activities.ts";
import type { FinalActivity } from "./session-store.ts";
import { publicUrl } from "./settings.ts";

const PromptedEvent = Schema.Struct({
  type: Schema.Literal("AgentSessionEvent"),
  action: Schema.Literal("prompted"),
  organizationId: Schema.String,
  webhookTimestamp: Schema.Number,
  agentSession: Schema.Struct({ id: Schema.String }),
  agentActivity: Schema.Struct({
    id: Schema.String,
    body: Schema.optional(Schema.NullOr(Schema.String)),
    content: Schema.optional(
      Schema.NullOr(Schema.Struct({ body: Schema.optional(Schema.NullOr(Schema.String)) })),
    ),
    signal: Schema.optional(Schema.NullOr(Schema.String)),
    createdAt: Schema.optional(Schema.NullOr(Schema.String)),
    user: Schema.optional(Schema.NullOr(Schema.Struct({ name: Schema.optional(Schema.String) }))),
  }),
});
const decodePromptedEvent = Schema.decodeUnknownOption(Schema.fromJsonString(PromptedEvent));

export interface Prompted {
  organizationId: string;
  sessionId: string;
  activityId: string;
  kind: "message" | "stop";
  body: string | null;
  author: string | null;
  /** When Linear created the prompt (its `createdAt`, else the webhook's time). */
  linearAt: number;
}

/**
 * A `prompted` event: a follow-up or a stop. Linear puts the
 * user's message in `agentActivity.body` (agent-interaction docs) and the stop
 * in `agentActivity.signal` (agent-signals docs); `content.body` is read too,
 * as the SDL types it.
 */
export function decodePrompted(payload: string): Prompted | null {
  const decoded = decodePromptedEvent(payload);
  if (Option.isNone(decoded)) return null;
  const event = decoded.value;
  const activity = event.agentActivity;
  const created = activity.createdAt ? Date.parse(activity.createdAt) : Number.NaN;
  const body = (activity.body ?? activity.content?.body ?? "").trim();
  const stop = activity.signal === "stop";
  if (!stop && body === "") return null;
  return {
    organizationId: event.organizationId,
    sessionId: event.agentSession.id,
    activityId: activity.id,
    kind: stop ? "stop" : "message",
    body: body === "" ? null : body,
    author: activity.user?.name ?? null,
    linearAt: Number.isFinite(created) ? created : event.webhookTimestamp,
  };
}

type Interactions = BbPluginApi["sdk"]["threads"]["interactions"];
/** A pending interaction as bb reports it (`interaction.pending`, `interactions.list`). */
export type PendingInteraction = Awaited<ReturnType<Interactions["list"]>>[number];

const KIND: Record<string, string> = {
  user_question: "a question",
  approval: "a permission request",
  plugin: "a form",
};

/**
 * The elicitation for a pending bb interaction: a fixed notice of its kind and
 * where to answer it. The provider's words never reach Linear.
 */
export function questionNotice(
  interaction: Pick<PendingInteraction, "id" | "payload" | "threadId">,
  threadUrl: string | null,
): FinalActivity {
  const kind = KIND[(interaction.payload as { kind?: string }).kind ?? ""] ?? "a request";
  // Without credentials: a thread URL recorded before base URLs were checked may hold some.
  const where = publicUrl(threadUrl) ?? `the bb thread ${interaction.threadId}`;
  return final(`ask:${interaction.id}`, {
    type: "elicitation",
    body: `bb's thread is waiting for an answer to ${kind}. Answer it in bb: ${where}. A reply here goes to the thread as a new message; it does not answer the ${kind.replace(/^an? /, "")}.`,
  });
}

/** The marker a follow-up carries in its bb message, found again after a restart. */
export const followUpMarker = (activityId: string) => `(Linear activity ${activityId})`;

/** The bb message a follow-up from Linear becomes. */
export function followUpText(prompt: {
  activityId: string;
  author: string | null;
  body: string | null;
}) {
  const who = prompt.author ? `${prompt.author} in Linear` : "Linear";
  return `Follow-up from ${who} ${followUpMarker(prompt.activityId)}:\n\n${prompt.body ?? ""}`;
}

/** The response that confirms a stop, by what there was to stop. */
export function stopReply(
  activityId: string,
  what: "running" | "stopping" | "before-start" | "nothing" | "stale",
  dropped: number,
): FinalActivity {
  const body = {
    running:
      "Stopped. bb stopped its thread and will do nothing more until you send a new message.",
    stopping:
      "Stopping. bb told its thread to stop and will do nothing more until you send a new message.",
    "before-start": "Stopped before bb started a thread. Mention bb again to start.",
    nothing: "Nothing is running in bb for this session, so there was nothing to stop.",
    stale: "Not stopped: bb already passed on a message written after this stop.",
  }[what];
  const also =
    dropped === 0
      ? ""
      : ` ${dropped === 1 ? "A message" : `${dropped} messages`} sent before the stop ${dropped === 1 ? "was" : "were"} not passed on; send ${dropped === 1 ? "it" : "them"} again to continue.`;
  return final(`stop:${activityId}`, { type: "response", body: `${body}${also}` });
}

/** Why a follow-up cannot reach a thread, by the session's state. */
export function undeliverable(activityId: string, state: string): FinalActivity {
  const why =
    state === "ended"
      ? "its bb thread was archived or deleted"
      : state === "stopped"
        ? "this session was stopped before bb started a thread"
        : "this session never started a bb thread";
  return final(`undeliverable:${activityId}`, {
    type: "response",
    body: `bb could not pass this on: ${why}. Mention bb again to start a new session.`,
  });
}

/** The thought that acknowledges a follow-up, by where it goes. */
export const ackBody = {
  sent: "Passing your message to the bb thread.",
  waiting: "bb will pass this on once its thread starts.",
} as const;
