/**
 * Guided steps on the server: reading a steps file into steps, moving a steps
 * ask's progress, and the one answer line Finish sends the Captain. Pure; the
 * store keeps the steps and progress, `asks.ts` opens and answers the ask.
 */
import {
  outcomeFits,
  STEP_KINDS,
  STEPS_MAX,
  stepBinding,
  stepsSchema,
  type Step,
  type StepBinding,
  type StepOutcome,
  type StepProgress,
} from "../contract/steps.ts";
import { Refusal, type Blocker } from "./output.ts";

const FILE_FIX = "fix the steps file; see bb captain ask --help for its shape";

/**
 * Read a steps file: `{"steps": [...]}` or a bare array of steps. Throws a
 * Refusal naming each problem by step number.
 */
export function parseSteps(text: string): Step[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Refusal([
      { reason: `the steps file is not JSON: ${(error as Error).message}`, fix: FILE_FIX },
    ]);
  }
  const list =
    raw !== null && typeof raw === "object" && !Array.isArray(raw) && "steps" in raw
      ? raw.steps
      : raw;
  if (!Array.isArray(list)) {
    throw new Refusal([
      { reason: "the steps file holds no list of steps", fix: 'write {"steps": [ … ]}' },
    ]);
  }
  if (list.length === 0) {
    throw new Refusal([{ reason: "the steps file has no steps", fix: "give one step or more" }]);
  }
  if (list.length > STEPS_MAX) {
    throw new Refusal([
      {
        reason: `the steps file has ${list.length} steps; a steps ask takes at most ${STEPS_MAX}`,
        fix: "merge small steps, or split the task into two asks",
      },
    ]);
  }
  const parsed = stepsSchema.safeParse(list);
  if (parsed.success) return parsed.data;
  const blockers: Blocker[] = parsed.error.issues.slice(0, 8).map((issue) => {
    const [index, ...rest] = issue.path;
    const where = typeof index === "number" ? `step ${index + 1}` : "the steps file";
    const field = rest.join(".");
    const reason =
      field === "action" || field === "action.kind"
        ? `${where}'s action kind is not one of ${STEP_KINDS.join(", ")}`
        : `${where}${field === "" ? "" : ` ${field}`}: ${issue.message}`;
    return { reason, fix: FILE_FIX };
  });
  throw new Refusal(blockers);
}

export type StepMove = {
  /** The step to show next. */
  at: number;
  /** An outcome for one step; a later outcome replaces an earlier one. */
  mark?: { index: number; outcome: StepOutcome } | undefined;
};

/** Why `index` cannot take `mark`, or null. `sent` is never the user's to mark: the server reads it. */
function markProblem(steps: readonly Step[], mark: NonNullable<StepMove["mark"]>): string | null {
  const step = steps[mark.index];
  if (step === undefined) return `there is no step ${mark.index + 1}`;
  if (mark.outcome.kind === "sent") {
    return `step ${mark.index + 1} is marked sent once bb shows its secret request submitted`;
  }
  if (!outcomeFits(step, mark.outcome)) {
    return `step ${mark.index + 1} is a ${step.action.kind} step; it cannot be ${mark.outcome.kind}`;
  }
  return null;
}

/** `progress` with `outcomes` and `bindings` sized to the steps; `bindings` left out when none is set. */
function withSlots(
  at: number,
  outcomes: (StepOutcome | null)[],
  bindings: (StepBinding | null)[],
): StepProgress {
  return bindings.some((binding) => binding !== null)
    ? { at, outcomes, bindings }
    : { at, outcomes };
}

function slots(steps: readonly Step[], progress: StepProgress) {
  return {
    outcomes: steps.map((_, index) => progress.outcomes[index] ?? null),
    bindings: steps.map((_, index) => stepBinding(progress, index)),
  };
}

/**
 * Progress after the user's move, or the reason it is refused: a step out of
 * range, an outcome the step's action cannot have, or `sent`. Moving past a
 * step needs its outcome, so no step is skipped. Bindings are kept as stored.
 */
export function moveProgress(
  steps: readonly Step[],
  progress: StepProgress,
  move: StepMove,
): StepProgress | string {
  const { outcomes, bindings } = slots(steps, progress);
  if (move.mark !== undefined) {
    const problem = markProblem(steps, move.mark);
    if (problem !== null) return problem;
    outcomes[move.mark.index] = move.mark.outcome;
  }
  if (move.at >= steps.length) return `there is no step ${move.at + 1}`;
  const firstOpen = outcomes.findIndex((outcome) => outcome === null);
  if (firstOpen !== -1 && move.at > firstOpen) {
    return `step ${firstOpen + 1} is not done yet`;
  }
  return withSlots(move.at, outcomes, bindings);
}

/**
 * Progress with `binding` set on a secret step, or why not: the step is not
 * a secret step, is done, or already has a live binding. Only a step with
 * none, or one bb showed cancelled, takes a new one.
 */
export function bindProgress(
  steps: readonly Step[],
  progress: StepProgress,
  index: number,
  binding: StepBinding,
): StepProgress | string {
  const step = steps[index];
  if (step === undefined) return `there is no step ${index + 1}`;
  if (step.action.kind !== "secret") return `step ${index + 1} is not a secret step`;
  const { outcomes, bindings } = slots(steps, progress);
  if (outcomes[index] !== null) return `step ${index + 1} is already done`;
  const current = bindings[index];
  if (current != null && current.cancelled !== true) {
    return current.interaction === binding.interaction
      ? `step ${index + 1} is already bound to ${binding.interaction}`
      : `step ${index + 1} is already bound to ${current.interaction}`;
  }
  bindings[index] = binding;
  return withSlots(progress.at, outcomes, bindings);
}

/**
 * Progress once bb shows a bound request `sent` (its step gets that outcome)
 * or `cancelled` (its binding is kept, marked cancelled). Null when the step
 * is no longer bound to `interaction`, or is already settled, so a late read
 * never changes a step that moved on.
 */
export function settleProgress(
  steps: readonly Step[],
  progress: StepProgress,
  index: number,
  interaction: string,
  status: "sent" | "cancelled",
): StepProgress | null {
  const { outcomes, bindings } = slots(steps, progress);
  const current = bindings[index];
  if (current == null || current.interaction !== interaction || current.cancelled === true) {
    return null;
  }
  if (outcomes[index] !== null) return null;
  if (status === "sent") outcomes[index] = { kind: "sent" };
  else bindings[index] = { ...current, cancelled: true };
  return withSlots(progress.at, outcomes, bindings);
}

function outcomeWords(step: Step, outcome: StepOutcome): string {
  switch (outcome.kind) {
    case "chose":
      return `chose ${outcome.option}`;
    case "sent":
      return step.action.kind === "secret" ? `${step.action.name} sent` : "sent";
    case "opened":
    case "done":
      return "done";
  }
}

/**
 * The answer Finish sends the Captain: each step's number and outcome, such
 * as `Finished 3 steps: 1 done · 2 chose Studio · 3 CONVEX_DEPLOY_KEY sent`.
 * A secret step says only that its variable was sent to its request. The
 * step caps keep the longest line under the answer limit, so every outcome is
 * whole; one-line surfaces preview it and `ask show` prints it in full.
 */
export function stepsAnswer(steps: readonly Step[], progress: StepProgress): string {
  const parts = steps.map((step, index) => {
    const outcome = progress.outcomes[index];
    return `${index + 1} ${outcome == null ? "not done" : outcomeWords(step, outcome)}`;
  });
  return `Finished ${steps.length} step${steps.length === 1 ? "" : "s"}: ${parts.join(" · ")}`;
}

/** Each step's outcome as `ask show` lists it, one line per step. */
export function stepsReport(steps: readonly Step[], progress: StepProgress | null): string[] {
  return steps.map((step, index) => {
    const outcome = progress?.outcomes[index] ?? null;
    const words = outcome === null ? "not done" : outcomeWords(step, outcome);
    return `${index + 1}. ${step.title} (${step.action.kind}): ${words}`;
  });
}
