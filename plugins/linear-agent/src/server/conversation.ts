/**
 * The conversation's rules, pure: what a Linear `prompted` event says, and
 * the words the plugin posts. The inbox (inbox.ts) and the mirror (mirror.ts)
 * act on them.
 *
 * **Questions are answered in bb.** Any pending bb interaction gets one
 * `elicitation` in Linear that links the bb thread; nothing from Linear
 * answers it (a reply there is passed on as a follow-up). It shows the
 * question's own words only for a plain question (`user_question`) none of
 * whose ids, labels or options names a credential, a secret, an approval or
 * a permission (`SENSITIVE`), redacted. Any other interaction (a permission
 * request, a plugin form such as a secret or sudo request, a kind bb adds
 * later) names only its kind.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Option, Schema } from "effect";
import { clip, final, LIMITS, redact } from "./activities.ts";
import type { FinalActivity } from "./session-store.ts";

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

/** Words that keep a question's text out of Linear. Conservative: a false match only hides the text. */
const SENSITIVE =
  /\b(pass(?:word|phrase|code)s?|passwd|pwd|pins?|secrets?|tokens?|keys?|credentials?|sudo|otp|2fa|mfa|totp|one[- ]time|verification[- ]code|ssh|log ?in|sign[ -]?in|auth\w*|cookies?|session[ _-]?ids?|approv\w*|permi\w*|allow\w*|deny|denied|accept|decline|grant\w*|consent)\b/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (record: Record<string, unknown>, keys: readonly string[]) =>
  keys.map((key) => record[key]).filter((value): value is string => typeof value === "string");

/** A plain question's prompts, when none of its words is `SENSITIVE`; else null. */
function safeQuestionText(payload: unknown): string | null {
  if (!isRecord(payload) || payload.kind !== "user_question") return null;
  const questions = Array.isArray(payload.questions) ? payload.questions.filter(isRecord) : [];
  if (questions.length === 0) return null;
  const words = questions.flatMap((question) => [
    ...strings(question, ["id", "prompt", "shortLabel"]),
    ...(Array.isArray(question.options) ? question.options.filter(isRecord) : []).flatMap(
      (option) => strings(option, ["value", "label", "description"]),
    ),
  ]);
  // Identifiers count word by word: `npm_token`, `apiKey`.
  const plain = (word: string) =>
    word.replace(/([a-z\d])([A-Z])|([A-Z])([A-Z][a-z])/g, "$1$3 $2$4").replace(/[_.-]+/g, " ");
  if (words.some((word) => SENSITIVE.test(plain(word)))) return null;
  return questions.flatMap((question) => strings(question, ["prompt"])).join("\n\n");
}

/** The elicitation for a pending bb interaction (see the module comment), with where to answer it. */
export function questionNotice(
  interaction: Pick<PendingInteraction, "id" | "payload" | "threadId">,
  threadUrl: string | null,
  known: readonly string[],
): FinalActivity {
  const kind = KIND[(interaction.payload as { kind?: string }).kind ?? ""] ?? "a request";
  const where = `Answer it in bb: ${threadUrl ?? `the bb thread ${interaction.threadId}`}.`;
  const text = safeQuestionText(interaction.payload);
  const asked =
    text === null
      ? `bb's thread is waiting for an answer to ${kind}.`
      : `bb's thread asks:\n\n${clip(redact(text, known), LIMITS.elicitation - 400)}`;
  return final(`ask:${interaction.id}`, {
    type: "elicitation",
    body: `${asked}\n\n${where} A reply here goes to the thread as a new message; it does not answer the ${text === null ? kind.replace(/^an? /, "") : "question"}.`,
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
