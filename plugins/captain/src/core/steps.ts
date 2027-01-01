/**
 * Guided steps: a manual task given as an ordered list, which the banner walks
 * one step at a time. The shapes the CLI, the server and the app share, and
 * the rules that decide when a step is done. Pure, so the app bundle imports
 * it without the server.
 *
 * A step's action is the one control it needs:
 * - `link` opens a page (https only);
 * - `secret` fills a pending `bb secret request` for one variable, whose
 *   dotenv file is `env`; the value goes from the banner straight to that
 *   request and never reaches Captain. Captain records only that it was
 *   `sent`: the secrets plugin writes the file after, and the agent that ran
 *   the request reads that command's result;
 * - `confirm` is a Done button, for a step with nothing to click;
 * - `choice` picks one of 2–4 short options, and the pick is recorded.
 */
import { z } from "zod";
import { checkLinkUrl, type LinkCheck } from "./link.ts";
import type { QueueItem } from "./queue.ts";

export const STEPS_MAX = 12;
export const STEP_TITLE_MAX = 80;
export const STEP_BODY_MAX = 2_000;
/** A link label or a choice option is one short button. */
export const STEP_LABEL_MAX = 32;
export const STEP_CHOICES_MIN = 2;
export const STEP_CHOICES_MAX = 4;
/** A secret step's variable name; with the label cap, it keeps the longest answer line under the answer limit. */
export const SECRET_NAME_MAX = 128;
const ENV_PATH_MAX = 400;

const oneLine = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\r\n]+$/u, "must be one line");

/** A label the answer line quotes: one line, and no `"`, which the answer template wraps it in. */
const label = oneLine(STEP_LABEL_MAX).regex(/^[^"]+$/u, 'must not contain "');

/**
 * Whether a step may link to `raw`: a banner link (no whitespace, controls or
 * credentials) that is `https:`; loopback `http:` is refused too, since a step
 * opens a page on the user's machine. The one check the steps file is read
 * with and a link opens with.
 */
export function checkStepLink(raw: string): LinkCheck {
  const check = checkLinkUrl(raw);
  if (!check.ok) return check;
  return check.url.startsWith("https:")
    ? check
    : { ok: false, reason: "a step's link must be an https:// URL" };
}

const httpsUrl = z.string().superRefine((value, ctx) => {
  const check = checkStepLink(value);
  if (!check.ok) ctx.addIssue({ code: "custom", message: check.reason });
});

/** The variable-name rule `bb secret request` applies. */
export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export const stepActionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("link"),
      url: httpsUrl,
      label: label.optional(),
      bbBrowser: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("secret"),
      name: z
        .string()
        .max(SECRET_NAME_MAX)
        .regex(SECRET_NAME, "must be a variable name such as CONVEX_DEPLOY_KEY"),
      env: oneLine(ENV_PATH_MAX),
    })
    .strict(),
  z.object({ kind: z.literal("confirm"), label: label.optional() }).strict(),
  z
    .object({
      kind: z.literal("choice"),
      options: z
        .array(label)
        .min(STEP_CHOICES_MIN)
        .max(STEP_CHOICES_MAX)
        .refine(
          (options) => new Set(options.map((o) => o.toLowerCase())).size === options.length,
          "options must differ",
        ),
    })
    .strict(),
]);
export type StepAction = z.infer<typeof stepActionSchema>;
export type StepKind = StepAction["kind"];
export const STEP_KINDS = ["link", "secret", "confirm", "choice"] as const satisfies StepKind[];

export const stepSchema = z
  .object({
    title: oneLine(STEP_TITLE_MAX),
    body: z.string().trim().max(STEP_BODY_MAX).optional(),
    action: stepActionSchema,
  })
  .strict();
export type Step = z.infer<typeof stepSchema>;

export const stepsSchema = z.array(stepSchema).min(1).max(STEPS_MAX);

/**
 * What the user did on a step. `sent` says only that the secret request took
 * the value (bb resolved it as submitted); it never carries the value, and
 * the file write that follows is the secrets plugin's to report.
 */
export const stepOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("opened") }).strict(),
  z.object({ kind: z.literal("done") }).strict(),
  z.object({ kind: z.literal("sent") }).strict(),
  z.object({ kind: z.literal("chose"), option: label }).strict(),
]);
export type StepOutcome = z.infer<typeof stepOutcomeSchema>;

const ID_MAX = 200;
/**
 * The one `bb secret request` a secret step fills, bound on the server by
 * `bb captain ask bind`: its thread and interaction id, never a value. The
 * binding never changes; when bb shows the request cancelled it is kept as
 * `cancelled`, and only then may a new request be bound to the step.
 */
export const stepBindingSchema = z
  .object({
    threadId: z.string().min(1).max(ID_MAX),
    interaction: z.string().min(1).max(ID_MAX),
    /** Where the value goes, as bind verified it: the host's name and the file's whole path. */
    host: z.string().max(ID_MAX).optional(),
    path: z.string().max(4_000).optional(),
    cancelled: z.literal(true).optional(),
  })
  .strict();
export type StepBinding = z.infer<typeof stepBindingSchema>;

/**
 * Where the user is: the step shown, each step's outcome (null until done),
 * and each secret step's binding (null until a request is bound).
 */
export const stepProgressSchema = z
  .object({
    at: z.number().int().nonnegative(),
    outcomes: z.array(stepOutcomeSchema.nullable()),
    bindings: z.array(stepBindingSchema.nullable()).optional(),
  })
  .strict();
export type StepProgress = z.infer<typeof stepProgressSchema>;

export function startProgress(steps: readonly Step[]): StepProgress {
  return { at: 0, outcomes: steps.map(() => null) };
}

/** A step's binding, or null. */
export function stepBinding(progress: StepProgress | null, index: number): StepBinding | null {
  return progress?.bindings?.[index] ?? null;
}

/** Where a bound step's value goes, as the box and `bind` show it: "Dev PC · /home/…/.env.local". */
export function destination(binding: StepBinding): string {
  return [binding.host, binding.path].filter((part) => part !== undefined).join(" · ");
}

export const askIdSchema = z.string().regex(/^a\d+$/u);

/**
 * What the server read of a bound secret step's request, by its id:
 * `pending` takes a value, `checking` is not known yet (the read ran out of
 * time or is in flight), `sent` bb shows submitted, `cancelled` bb shows
 * cancelled or gone. Sent and cancelled are saved on the ask too.
 */
export const SECRET_STEP_STATUSES = ["pending", "checking", "sent", "cancelled"] as const;
export type SecretStepStatus = (typeof SECRET_STEP_STATUSES)[number];
export const secretStepStateSchema = z
  .object({
    askId: askIdSchema,
    step: z.number().int().nonnegative(),
    threadId: z.string(),
    interaction: z.string(),
    status: z.enum(SECRET_STEP_STATUSES),
  })
  .strict();
export type SecretStepState = z.infer<typeof secretStepStateSchema>;

/** Whether `outcome` is one the step's action can have, such as a listed option for a choice. */
export function outcomeFits(step: Step, outcome: StepOutcome): boolean {
  const { action } = step;
  switch (outcome.kind) {
    case "opened":
      return action.kind === "link";
    case "done":
      return action.kind === "link" || action.kind === "confirm";
    case "sent":
      return action.kind === "secret";
    case "chose":
      return action.kind === "choice" && action.options.includes(outcome.option);
  }
}

/** Every step has an outcome, so Finish completes the ask. */
export function stepsComplete(steps: readonly Step[], progress: StepProgress): boolean {
  return steps.every((_, index) => progress.outcomes[index] != null);
}

/** The label a link step's button shows: its own, or the page's host. */
export function linkLabel(action: Extract<StepAction, { kind: "link" }>): string {
  if (action.label !== undefined) return action.label;
  try {
    return `Open ${new URL(action.url).hostname}`;
  } catch {
    return "Open link";
  }
}

/**
 * The queue without the secret-request rows that open steps asks fill: the
 * step shows that form inline, so the banner and the Needs you count show it
 * once. A row stays when its ask is answered, gone from the read, or snoozed
 * at `now`, so a request never waits out of sight.
 */
export function foldClaimedSecrets<T extends QueueItem>(
  items: readonly T[],
  now: number,
): readonly T[] {
  const showing = new Set<string>();
  for (const item of items) {
    if (item.kind !== "ask" || item.answer !== null || item.steps === undefined) continue;
    if (item.snoozedUntil !== null && item.snoozedUntil > now) continue;
    showing.add(item.id);
  }
  if (showing.size === 0) return items;
  return items.filter(
    (item) => item.kind !== "blocked" || item.claim == null || !showing.has(item.claim.askId),
  );
}
