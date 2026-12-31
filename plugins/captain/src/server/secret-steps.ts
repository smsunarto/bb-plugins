/**
 * Secret steps on the server. A secret step fills exactly one pending
 * `bb secret request`, and the server alone decides which:
 *
 * - `bindSecretStep` (`bb captain ask bind`) stores the request's thread and
 *   interaction id on the step, after checking the request is pending, is in
 *   the Captain's thread or the task's crew thread, asks for the step's one
 *   variable, and writes the step's file. No other step may hold it. The
 *   binding never changes; only a cancelled one is replaced by a new bind.
 * - `secretStepStates` (the crew read) reads each bound request's status by
 *   its id and records `sent` or `cancelled` on the step. The banner shows
 *   and answers only that request, and says `sent` only once this read does.
 *
 * Neither touches a value: a pending form holds none, and a resolution is
 * read for its status and kind only.
 */
import {
  experimental_getHostPathComparisonKey as comparisonKey,
  experimental_normalizeHostPath as normalizeHostPath,
  experimental_resolveHostPath as resolveHostPath,
} from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { asksTag, crewTag } from "../contract/rpc.ts";
import type { BlockedItem, HealthItem } from "../core/queue.ts";
import {
  stepBinding,
  type SecretStepState,
  type StepBinding,
  type SecretStepStatus,
  type Step,
  type StepProgress,
} from "../core/steps.ts";
import { askOrRefuse } from "./asks.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { listCrewMetadata, secretRequestOf } from "./crew.ts";
import { isNotFound } from "./audience.ts";
import { call, deadlineIn, within, type Deadline } from "./effects.ts";
import { refuseWith } from "./output.ts";
import type { QueueDeps } from "./queue.ts";
import { bindProgress, settleProgress } from "./steps.ts";
import type { Ask } from "./store/asks.ts";

type SecretAction = Extract<Step["action"], { kind: "secret" }>;

/** How long the crew read waits on one bound request's status before it says `checking`. */
export const SECRET_STEP_READ_MS = 2_500;
/** Bound requests read at once. */
const STATUS_READS = 4;

/** The key two host paths compare by, or null for a relative or unusable one. */
const pathKey = (path: string): string | null => {
  const normal = normalizeHostPath(path);
  return normal === null ? null : comparisonKey(normal);
};

type Interaction = { id: string; status: string; resolution?: unknown };

function statusOf(record: Interaction): SecretStepStatus {
  if (record.status === "pending") return "pending";
  if (record.status === "resolving") return "checking";
  const kind = (record.resolution as { kind?: unknown } | null | undefined)?.kind;
  return record.status === "resolved" && kind === "plugin_submitted" ? "sent" : "cancelled";
}

/** What each bound request is now. Reads past `inTime` say `checking`. */
export const secretStepStates = Effect.fnUntraced(function* (
  deps: Pick<QueueDeps, "store" | "bb">,
  captainId: string,
  items: readonly (BlockedItem | HealthItem)[],
  inTime: Deadline,
): Effect.fn.Return<SecretStepState[]> {
  const bound = deps.store.openSecretStepAsks(captainId).flatMap((ask) =>
    (ask.steps ?? []).flatMap((step, index) => {
      const binding = stepBinding(ask.stepProgress, index);
      return step.action.kind === "secret" &&
        binding &&
        binding.cancelled !== true &&
        ask.stepProgress?.outcomes[index] == null
        ? [{ ask, index, binding }]
        : [];
    }),
  );
  if (bound.length === 0) return [];
  const listed = new Map(
    items
      .filter((item): item is BlockedItem => item.kind === "blocked")
      .map((item) => [item.key.slice("blocked:".length), item]),
  );
  const toState = (
    askId: string,
    step: number,
    { threadId, interaction }: { threadId: string; interaction: string },
    status: SecretStepStatus,
  ): SecretStepState => ({ askId, step, threadId, interaction, status });
  const readStatus = (binding: StepBinding): Effect.Effect<SecretStepStatus> =>
    call((signal) =>
      deps.bb.sdk.threads.interactions.get({
        threadId: binding.threadId,
        interactionId: binding.interaction,
        signal,
      }),
    ).pipe(
      within(SECRET_STEP_READ_MS),
      inTime,
      Effect.match({
        onSuccess: (record) => statusOf(record as Interaction),
        onFailure: (error) => (isNotFound(error) ? "cancelled" : "checking"),
      }),
    );
  return yield* Effect.forEach(
    bound,
    Effect.fnUntraced(function* ({ ask, index, binding }): Effect.fn.Return<SecretStepState> {
      const row = listed.get(binding.interaction);
      if (row && row.threadId === binding.threadId) {
        row.claim = { askId: ask.id, step: index };
        return toState(ask.id, index, binding, "pending");
      }
      const status = yield* readStatus(binding);
      if (status === "sent" || status === "cancelled") {
        const saved = deps.store.updateStepProgress(ask.id, (cur) =>
          cur.steps && cur.stepProgress
            ? settleProgress(cur.steps, cur.stepProgress, index, binding.interaction, status)
            : null,
        );
        if (saved?.changed) {
          const owner = deps.store.ask(ask.id)?.captainId;
          if (owner !== undefined) deps.bb.rpc.experimental_invalidate([asksTag(owner)]);
        }
      }
      return toState(ask.id, index, binding, status);
    }),
    { concurrency: STATUS_READS },
  );
});

/** Where a thread's files are: its checkout's path and its host's name, or null when bb does not say. */
async function checkoutOf(deps: Pick<CommandDeps, "bb">, threadId: string) {
  const thread = await deps.bb.sdk.threads.get({ threadId }).catch(() => null);
  const environmentId = (thread as { environmentId?: string | null } | null)?.environmentId;
  const environment = environmentId
    ? await deps.bb.sdk.environments.get({ environmentId }).catch(() => null)
    : null;
  if (!environment?.path) return null;
  // bb's name for the host, or its id when bb gives none: never a label bb did not give.
  const { hostId } = environment;
  const host = await deps.bb.sdk.hosts
    .get({ hostId })
    .then((each) => each.name || hostId)
    .catch(() => hostId);
  return { cwd: environment.path, host };
}

/** Why `threadId` may not hold `ask`'s secret request, or null: it is the ask's Captain or its task's crew. */
async function threadProblem(deps: Pick<CommandDeps, "bb" | "run">, ask: Ask, threadId: string) {
  if (threadId === ask.captainId) return null;
  if (ask.taskKey === null)
    return `${ask.id} has no task, so only its Captain (${ask.captainId}) holds its secret request`;
  const meta = (await deps.run(listCrewMetadata(deps.bb, ask.captainId, [threadId]))).get(threadId);
  const matches = ask.issueId
    ? meta?.issueId === ask.issueId
    : meta?.taskKey?.toUpperCase() === ask.taskKey.toUpperCase();
  return matches ? null : `${threadId} is neither ${ask.id}'s Captain nor crew on ${ask.taskKey}`;
}

/** Why a pending interaction cannot fill `action` from a checkout at `cwd`, or null. */
function requestProblem(interaction: unknown, action: SecretAction, cwd: string): string | null {
  const request = secretRequestOf(interaction);
  if (request === null) return "it is not a bb secret request";
  if (request.count !== 1 || request.names[0] !== action.name)
    return `it asks for ${request.names.join(", ")}; the step takes ${action.name} alone`;
  const want = resolveHostPath({ rootPath: cwd, path: action.env });
  const wantKey = want === null ? null : pathKey(want);
  return wantKey === null || request.path === undefined || pathKey(request.path) !== wantKey
    ? `it writes ${request.path ?? "no file"}; the step writes ${want ?? action.env}`
    : null;
}

export type BindInput = {
  address: string;
  /** The step's number, from 1. */
  step: number;
  /** The thread running bind, which holds the request unless `thread` names another. */
  caller: string | null;
  thread?: string | undefined;
  interaction?: string | undefined;
};

/**
 * An interaction in `threadId` by id, pending or already submitted through
 * bb's own form; or, with no id, the one pending secret request there `fits`
 * takes. Returns its id and whether bb shows it submitted.
 */
async function findRequest(
  deps: Pick<CommandDeps, "bb" | "run">,
  threadId: string,
  interaction: string | undefined,
  fits: (pending: unknown) => string | null,
): Promise<{ id: string; submitted: boolean }> {
  if (interaction !== undefined) {
    const record = (await deps.bb.sdk.threads.interactions
      .get({ threadId, interactionId: interaction })
      .catch(() => null)) as Interaction | null;
    if (record === null)
      refuseWith(`${threadId} has no interaction ${interaction}`, "check the id and the thread");
    const status = statusOf(record);
    if (status !== "pending" && status !== "sent")
      refuseWith(
        `${interaction} is ${record.status}, neither pending nor submitted`,
        "run a new bb secret request",
      );
    const problem = fits(record);
    if (problem !== null) refuseWith(`${interaction} does not fit: ${problem}`, FIT_FIX);
    return { id: interaction, submitted: status === "sent" };
  }
  const list = (await deps.bb.sdk.threads.interactions.list({
    threadId,
  })) as unknown as Interaction[];
  const pending = list.filter(
    (each) => each.status === "pending" && secretRequestOf(each) !== null,
  );
  const fitting = pending.filter((each) => fits(each) === null);
  if (fitting.length === 1) return { id: (fitting[0] as Interaction).id, submitted: false };
  if (fitting.length > 1) {
    refuseWith(
      `${threadId} has ${fitting.length} pending secret requests that fit: ${fitting.map((each) => each.id).join(", ")}`,
      "pass --interaction <id> to pick one",
    );
  }
  const why = pending.map((each) => `${each.id}: ${fits(each)}`).join("; ");
  // One the user already submitted in bb's own form binds by id: name it, since bb secret request prints none.
  const submitted = (await deps.run(submittedRequests(deps, threadId))).filter(
    (each) => fits(each) === null,
  );
  if (submitted.length > 0) {
    refuseWith(
      `${threadId} has no pending secret request that fits, but the user already submitted ${submitted.map((each) => each.id).join(", ")}`,
      `bind it with --interaction ${(submitted[0] as Interaction).id}; the step then reads sent`,
    );
  }
  refuseWith(
    `${threadId} has no pending secret request that fits${why === "" ? "" : ` (${why})`}`,
    "start bb secret request in the background first, then bind; a request just started may take a moment to show",
  );
}

/**
 * Secret requests the user already submitted in `threadId`, newest first.
 * `interactions.list` holds pending ones alone, and bb's lifecycle events
 * carry a trimmed payload, so the events give the ids of the newest few
 * submitted ones and `get` reads each in full. A failed read finds none.
 */
const submittedRequests = Effect.fnUntraced(function* (
  deps: Pick<CommandDeps, "bb">,
  threadId: string,
): Effect.fn.Return<Interaction[]> {
  const inTime = yield* deadlineIn(SECRET_STEP_READ_MS);
  const events = yield* call((signal) =>
    deps.bb.sdk.threads.events.list({
      threadId,
      types: ["system/interaction/lifecycle"],
      order: "desc",
      limit: "50",
      signal,
    }),
  ).pipe(
    inTime,
    Effect.orElseSucceed(() => []),
  );
  const ids = new Set<string>();
  for (const event of events) {
    const record = (event.data as { interaction?: Interaction } | null)?.interaction;
    if (record !== undefined && statusOf(record) === "sent") ids.add(record.id);
  }
  const records = yield* Effect.forEach(
    [...ids].slice(0, SUBMITTED_READ_MAX),
    (interactionId) =>
      call((signal) =>
        deps.bb.sdk.threads.interactions.get({ threadId, interactionId, signal }),
      ).pipe(
        inTime,
        Effect.map((record) => [record as unknown as Interaction]),
        Effect.orElseSucceed((): Interaction[] => []),
      ),
    { concurrency: 4 },
  );
  return records
    .flat()
    .filter((record) => statusOf(record) === "sent" && secretRequestOf(record) !== null);
});

/** How many of a thread's newest submitted requests a refused bind reads to name. */
const SUBMITTED_READ_MAX = 5;

const FIT_FIX =
  "run bb secret request for the step's one variable, with its --write-env, from the checkout root";

/**
 * Bind one secret step of an open steps ask to one pending `bb secret request`:
 * the one given by `interaction`, or the single one in the thread that fits.
 * Checks the thread, the request and that no other step holds it, then stores
 * the binding from the ask as it is after those reads.
 */
export async function bindSecretStep(
  deps: Pick<CommandDeps, "bb" | "run" | "store">,
  input: BindInput,
): Promise<{
  ask: Ask;
  step: number;
  binding: StepBinding;
  submitted: boolean;
}> {
  const ask = askOrRefuse(deps.store, input.address);
  const steps = ask.steps;
  if (steps === null) refuseWith(`${ask.id} has no steps`, "bind a steps ask's secret step");
  if (ask.answer !== null) refuseWith(`${ask.id} is already answered`, "nothing to bind");
  const index = input.step - 1;
  const action = steps[index]?.action;
  if (action?.kind !== "secret")
    refuseWith(`step ${input.step} of ${ask.id} is not a secret step`, "name a secret step");
  const threadId = input.thread ?? input.caller;
  if (threadId === null)
    refuseWith("not run from a bb thread", "run it from the thread that ran bb secret request");
  // Another thread's request is bound only by the ask's Captain; a thread binds its own.
  if (threadId !== input.caller && input.caller !== ask.captainId) {
    refuseWith(
      `only ${ask.id}'s Captain binds a request in another thread`,
      "run bind from the thread that ran bb secret request, without --thread",
    );
  }
  const notYours = await threadProblem(deps, ask, threadId);
  if (notYours !== null) refuseWith(notYours, FIT_FIX);
  const place = await checkoutOf(deps, threadId);
  if (place === null)
    refuseWith(`bb gave no checkout for ${threadId}`, "retry; bind needs the thread's checkout");
  const path = resolveHostPath({ rootPath: place.cwd, path: action.env }) ?? action.env;
  // A request any step ever held, of any ask, is no candidate for the pick.
  const found = await findRequest(deps, threadId, input.interaction, (each) => {
    const holder = deps.store.askHoldingInteraction((each as Interaction).id, ask.id, index);
    return holder === null ? requestProblem(each, action, place.cwd) : `it already fills ${holder}`;
  });
  const interaction = found.id;
  // The destination the user sees beside the box, and bind prints: the host and the whole path.
  const binding: StepBinding = { threadId, interaction, host: place.host, path };
  // After the reads: bind from the progress stored now, and only a request no other step holds.
  const saved = deps.store.updateStepProgress(ask.id, (current) => {
    // Any step that ever held it, sent ones included, so two binds of one submitted request cannot both land.
    const holder = deps.store.askHoldingInteraction(interaction, current.id, index);
    if (holder !== null)
      refuseWith(
        `${interaction} already fills ${holder}`,
        "run a new bb secret request for this step",
      );
    const progress: StepProgress = current.stepProgress ?? {
      at: 0,
      outcomes: steps.map(() => null),
    };
    const next = bindProgress(steps, progress, index, binding);
    if (typeof next === "string") refuseWith(next, "nothing to bind");
    // Already submitted through bb's own form: the step is sent as it binds.
    return found.submitted
      ? (settleProgress(steps, next, index, interaction, "sent") ?? next)
      : next;
  });
  if (saved === null) refuseWith(`${ask.id} is already answered`, "nothing to bind");
  // The step's progress, and the crew read that says what its request is now.
  deps.bb.rpc.experimental_invalidate([asksTag(ask.captainId), crewTag(ask.captainId)]);
  return { ask, step: input.step, binding, submitted: found.submitted };
}
