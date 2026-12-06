/**
 * The conversation's rules, pure: what a Linear `prompted` event says, which
 * bb interactions Linear may see and answer, what an answer resolves to, and
 * the words the plugin posts. The inbox (inbox.ts) and the mirror (mirror.ts)
 * act on them.
 *
 * **Which interactions reach Linear.** A structural allowlist decides, and a
 * text screen backs it up:
 *
 * - Relayed: a `user_question` (a provider's ask-the-user tool or a form
 *   elicitation) that one reply can answer: a single question, or several that
 *   all take free text. Its prompts, labels and options must not mention a
 *   credential (`CREDENTIAL`): a question asking for a token or password stays
 *   in bb, since its answer would be typed into Linear.
 * - Never relayed, answered by a notice with the bb thread's link: every
 *   `approval` (a command, a file change, a permission grant, a tool use, and
 *   a plan: approving a plan moves the thread out of read-only plan mode into
 *   its permission mode, so it grants as much as a permission does), every
 *   plugin form (bb's secret and sudo requests are plugin forms), and every
 *   other kind, including ones bb adds later. The notice names only the kind,
 *   never the request's content.
 *
 * `resolutionFor` builds a resolution only from a relayed row's spec, so an
 * answer from Linear can never resolve anything else.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Option, Schema } from "effect";
import { type ActivitySignal, clip, final, LIMITS, redact } from "./activities.ts";
import type { FinalActivity } from "./session-store.ts";

/** Words that make a question one Linear must not see. A backstop: the allowlist above decides first. */
const CREDENTIAL =
  /\b(pass(?:word|phrase|code)s?|secrets?|tokens?|api[ _-]?keys?|credentials?|sudo|otp|2fa|mfa|totp|one[- ]time[- ]code|verification[- ]code|private[ _-]?keys?|ssh[ _-]?keys?|log ?in|sign[ -]?in|auth(?:entication|orization)?[ _-]?codes?|cookies?|session[ _-]?ids?)\b/i;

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
 * A `prompted` event: a follow-up, an answer, or a stop. Linear puts the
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

/** What `resolutionFor` needs from a relayed question. */
export interface AnswerSpec {
  questions: Array<{
    id: string;
    multiSelect: boolean;
    allowFreeText: boolean;
    options: Array<{ value: string; label: string }>;
  }>;
}

export type Classified =
  | { relay: true; reason: "question"; spec: AnswerSpec; ask: FinalActivity }
  | { relay: false; reason: BbOnlyReason; notice: FinalActivity };

export type BbOnlyReason =
  | "credential"
  | "approval"
  | "plan"
  | "form"
  | "several-questions"
  | "unsupported";

type Interactions = BbPluginApi["sdk"]["threads"]["interactions"];
/** A pending interaction as bb reports it (`interaction.pending`, `interactions.list`). */
export type PendingInteraction = Awaited<ReturnType<Interactions["list"]>>[number];
export type PendingInteractionResolution = Parameters<Interactions["resolve"]>[0]["resolution"];

const BB_ONLY: Record<BbOnlyReason, string> = {
  credential: "a question that may ask for a credential or secret",
  approval: "a permission request",
  plan: "a plan to approve",
  form: "a form from a bb plugin (such as a secret or sudo request)",
  "several-questions": "several questions that need separate answers",
  unsupported: "a request Linear cannot show",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface Question {
  id: string;
  prompt: string;
  shortLabel?: string;
  multiSelect: boolean;
  allowFreeText: boolean;
  options?: Array<{ value: string; label: string; description?: string }>;
}

/** The notice for an interaction Linear must not see: its kind and where to answer, nothing else. */
export function bbOnlyNotice(
  interactionId: string,
  reason: BbOnlyReason,
  threadUrl: string | null,
): FinalActivity {
  const where = threadUrl ? `Answer it in the bb thread: ${threadUrl}` : "Answer it in bb.";
  return final(`bb-only:${interactionId}`, {
    type: "response",
    body: `bb is waiting for an answer in bb: ${BB_ONLY[reason]}. bb never relays this kind of request to Linear, so it cannot be answered here. ${where}`,
  });
}

const optionLines = (options: AnswerSpec["questions"][number]["options"]) =>
  options.map((option, index) => `${index + 1}. ${option.label}`).join("\n");

/** The elicitation that asks `questions` in Linear, with `select` when one reply picks one of its options. */
function askContent(key: string, questions: readonly Question[], known: readonly string[]) {
  const [first] = questions;
  const single = questions.length === 1 && first !== undefined;
  const options = single ? (first.options ?? []) : [];
  const select = single && !first.multiSelect && options.length > 0 && options.length <= 100;
  const text = single
    ? [
        first.prompt,
        options.length > 0 && !select ? optionLines(options) : null,
        first.multiSelect ? "Reply with one or more of the options, separated by commas." : null,
      ]
    : [
        "bb has some questions. Answer them all in one reply.",
        ...questions.map((question, index) => `${index + 1}. ${question.prompt}`),
      ];
  const body = clip(
    redact(text.filter((line): line is string => line !== null).join("\n\n"), known),
    LIMITS.elicitation,
  );
  const signal: ActivitySignal | undefined = select
    ? {
        signal: "select",
        signalMetadata: {
          options: options.map((option) => {
            const label = clip(redact(option.label, known), LIMITS.option);
            return { label, value: label };
          }),
        },
      }
    : undefined;
  return final(key, { type: "elicitation", body }, signal);
}

/** Every text a question shows, for the credential screen. */
const questionText = (questions: readonly Question[]) =>
  questions
    .flatMap((question) => [
      question.prompt,
      question.shortLabel ?? "",
      ...(question.options ?? []).flatMap((option) => [
        option.label,
        option.value,
        option.description ?? "",
      ]),
    ])
    .join("\n");

/** Decides whether `interaction` reaches Linear (see the module comment), and what goes out. */
export function classifyInteraction(
  interaction: PendingInteraction,
  threadUrl: string | null,
  known: readonly string[],
): Classified {
  const payload = interaction.payload as Record<string, unknown>;
  const bbOnly = (reason: BbOnlyReason): Classified => ({
    relay: false,
    reason,
    notice: bbOnlyNotice(interaction.id, reason, threadUrl),
  });
  if (payload.kind === "approval") {
    return bbOnly(
      isRecord(payload.subject) && payload.subject.kind === "plan" ? "plan" : "approval",
    );
  }
  if (payload.kind === "plugin") return bbOnly("form");
  if (payload.kind !== "user_question" || !Array.isArray(payload.questions)) {
    return bbOnly("unsupported");
  }
  const questions = payload.questions as Question[];
  if (questions.length === 0) return bbOnly("unsupported");
  if (questions.length > 1 && questions.some((question) => !question.allowFreeText)) {
    return bbOnly("several-questions");
  }
  if (CREDENTIAL.test(questionText(questions))) return bbOnly("credential");
  return {
    relay: true,
    reason: "question",
    spec: {
      questions: questions.map((question) => ({
        id: question.id,
        multiSelect: question.multiSelect,
        allowFreeText: question.allowFreeText,
        options: (question.options ?? []).map(({ value, label }) => ({ value, label })),
      })),
    },
    ask: askContent(`ask:${interaction.id}`, questions, known),
  };
}

const norm = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

/** The option a piece of a reply names: its number, label or value. */
function matchOption(part: string, options: AnswerSpec["questions"][number]["options"]) {
  const wanted = norm(part).replace(/^(\d+)[.)]$/, "$1");
  const index = /^\d+$/.test(wanted) ? Number(wanted) - 1 : -1;
  return (
    options[index] ??
    options.find((option) => norm(option.label) === wanted || norm(option.value) === wanted) ??
    null
  );
}

export type AnswerOutcome =
  | { kind: "resolve"; resolution: PendingInteractionResolution }
  | { kind: "unmatched"; options: string[] };

/**
 * What a reply from Linear resolves a relayed question to. A reply that names
 * an option (its number, label or value; several, comma-separated, for a
 * multi-select) selects it; otherwise it is the free-text answer where free
 * text is allowed. A reply that does neither is `unmatched`, and the question
 * is asked again.
 */
export function resolutionFor(
  interaction: { relay: boolean; spec: string | null },
  reply: string,
): AnswerOutcome {
  if (!interaction.relay || interaction.spec === null) {
    throw new Error("only a relayed question takes an answer from Linear");
  }
  const spec = JSON.parse(interaction.spec) as AnswerSpec;
  const answers: Record<string, { selected: string[]; freeText?: string }> = {};
  for (const question of spec.questions) {
    const parts = question.multiSelect ? reply.split(/[,\n]/).filter((p) => p.trim()) : [reply];
    const matched = parts.map((part) => matchOption(part, question.options));
    if (question.options.length > 0 && matched.every((option) => option !== null)) {
      answers[question.id] = { selected: [...new Set(matched.map((option) => option!.value))] };
    } else if (question.allowFreeText) {
      answers[question.id] = { selected: [], freeText: reply.trim() };
    } else {
      return { kind: "unmatched", options: question.options.map((option) => option.label) };
    }
  }
  return { kind: "resolve", resolution: { kind: "user_answer", answers } };
}

/** Asks again after a reply that matched no option. */
export function askAgain(activityId: string, options: readonly string[], known: readonly string[]) {
  const labels = options.map((label) => clip(redact(label, known), LIMITS.option));
  return final(
    `reask:${activityId}`,
    {
      type: "elicitation",
      body: clip(
        `bb needs one of these options:\n${labels.map((label, index) => `${index + 1}. ${label}`).join("\n")}`,
        LIMITS.elicitation,
      ),
    },
    labels.length > 0 && labels.length <= 100
      ? {
          signal: "select",
          signalMetadata: { options: labels.map((label) => ({ label, value: label })) },
        }
      : undefined,
  );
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

const superseded = (count: number) =>
  count === 0
    ? ""
    : ` ${count === 1 ? "A follow-up" : `${count} follow-ups`} sent before the stop ${count === 1 ? "was" : "were"} not passed on; send ${count === 1 ? "it" : "them"} again to continue.`;

/** The response that confirms a stop, by what there was to stop. */
export function stopReply(
  activityId: string,
  what: "running" | "stopping" | "before-start" | "nothing",
  supersededCount: number,
): FinalActivity {
  const body = {
    running:
      "Stopped. bb stopped its thread and will do nothing more until you send a new message.",
    stopping:
      "Stopping. bb told its thread to stop and will do nothing more until you send a new message.",
    "before-start": "Stopped before bb started a thread. Mention bb again to start.",
    nothing: "Nothing is running in bb for this session, so there was nothing to stop.",
  }[what];
  return final(`stop:${activityId}`, {
    type: "response",
    body: `${body}${superseded(supersededCount)}`,
  });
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

/** The answer could not be used (bb kept refusing it). */
export function answerRefused(activityId: string, threadUrl: string | null, error: string) {
  const where = threadUrl ? `Answer in the bb thread: ${threadUrl}` : "Answer in bb.";
  return final(`refused:${activityId}`, {
    type: "response",
    body: clip(`bb could not use this answer (${error}). ${where}`, LIMITS.error),
  });
}

/** The thought that acknowledges a prompt, by where it goes. */
export const ackBody = {
  sent: "Passing your message to the bb thread.",
  answer: "Passing your answer to bb.",
  waiting: "bb will pass this on once its thread starts.",
} as const;
