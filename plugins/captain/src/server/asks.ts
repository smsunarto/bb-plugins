import {
  answerLine,
  answerProblem,
  describeAnswerProblem,
  normalizeAnswer,
  trimAnswer,
  isPlanAnswer,
  PLAN_ANSWERS,
  PLAN_MAX_BYTES,
  planFeedbackProblem,
} from "../contract/ask-answer.ts";
import type { BrowserSessionRef, ItemLink } from "../contract/link.ts";
import { activeTasksTag, asksTag, crewTag } from "../contract/rpc.ts";
import {
  HOLD_ANSWER,
  isShipApproval,
  SHIP_ANSWER,
  SUPERSEDED_ANSWER,
  type ShipPath,
} from "../contract/ship.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { steer } from "./crew.ts";
import { moveProgress, stepsAnswer, stepsReport, type StepMove } from "./steps.ts";
import { startProgress, stepsComplete, type Step, type StepProgress } from "../contract/steps.ts";
import { Refusal, type Blocker, type Item } from "./output.ts";
import { sendPush } from "./push.ts";
import type { Captain } from "./registry.ts";
import { isShipVerdict, SHIP_READY_REVIEWS, type ShipVerdict } from "./roles.ts";
import { actionFields, mergeAction, sameAction } from "./store/action.ts";
import { NOTICE, visibleMessageSeq, type Answerer, type Ask, type AskKind } from "./store.ts";
import { TasksError, type TasksTask } from "./tasks-client.ts";
import { clip, displayWidth } from "./width.ts";

/** Asks: open decisions waiting on the user, shared by `ask` and `verdict --ship`. */

export const ASK_TEXT_MAX = 80;
export const ASK_OPTION_COLUMNS = 12;
const ASK_OPTION_UNITS = ASK_TEXT_MAX;
const ECHO_UNITS = 64;
const ECHO_COLUMNS = 24;
export const SHIP_OPTIONS = [SHIP_ANSWER, HOLD_ANSWER] as const;
const OPTIONS_MAX = 9;
export const ASK_OPTION_DETAIL_MAX = 120;

export function splitOptions(raw: readonly string[]): {
  options: string[];
  optionDetails: (string | null)[];
} {
  const options: string[] = [];
  const optionDetails: (string | null)[] = [];
  for (const option of raw) {
    const bar = option.indexOf("|");
    options.push((bar === -1 ? option : option.slice(0, bar)).trim());
    const detail = bar === -1 ? "" : option.slice(bar + 1).trim();
    optionDetails.push(detail === "" ? null : detail);
  }
  return { options, optionDetails };
}

function refuse(reason: string, fix: string): never {
  throw new Refusal([{ reason, fix }]);
}

function optionDetailBlockers(details: readonly (string | null)[]): Blocker[] {
  return details.flatMap((detail, index): Blocker[] =>
    detail !== null && (/[\r\n]/u.test(detail) || detail.length > ASK_OPTION_DETAIL_MAX)
      ? [
          {
            reason: `option ${index + 1}'s detail is not one line of at most ${ASK_OPTION_DETAIL_MAX} characters`,
            fix: "shorten the text after |; put the rest in --detail",
          },
        ]
      : [],
  );
}

export type AskDraft = {
  kind: AskKind;
  task: TasksTask | Blocker | null;
  head?: string | null;
  verdict?: ShipVerdict | null;
  shipPath?: ShipPath | null;
  shipData?: string | null;
  text: string;
  detail: string | Refusal;
  options: string[];
  link?: ItemLink | null;
  browser?: BrowserSessionRef | null;
  optionDetails?: (string | null)[];
  steps?: Step[] | null;
};

export function askBlockers(
  draft: Omit<AskDraft, "task"> & { hasTask: boolean },
  storedOptions?: readonly string[],
): Blocker[] {
  const blockers: Blocker[] = [];
  const add = (reason: string, fix: string) => blockers.push({ reason, fix });
  const text = draft.text.trim();
  if (text === "" || text.length > ASK_TEXT_MAX || /[\r\n]/u.test(text)) {
    add(
      `an ask is one imperative line of 1 to ${ASK_TEXT_MAX} characters (this is ${text.length})`,
      'shorten it, such as "Pick the Unity account for cloud crew"; put the rest in --detail',
    );
  }
  if (draft.detail instanceof Refusal) blockers.push(...draft.detail.blockers);
  else if (draft.kind === "plan") blockers.push(...planBlockers(draft.detail));
  else if (draft.detail.trim() === "") {
    add(
      "an ask needs detail: what is blocked and why you recommend the first option",
      "pass --detail <text> or --detail-file <path>",
    );
  }
  if (
    (draft.kind === "decision" || draft.kind === "ship" || draft.kind === "plan") &&
    !draft.hasTask
  ) {
    add(`a ${draft.kind} ask needs its task`, "pass --task <key>");
  }
  const options = draft.options.map((option) => option.trim());
  blockers.push(
    ...(draft.steps != null
      ? stepsDraftBlockers(draft)
      : optionListBlockers(draft.kind, options, storedOptions)),
  );
  return blockers;
}

function planBlockers(plan: string): Blocker[] {
  if (plan.trim() === "") {
    return [
      {
        reason: "a plan ask needs its plan",
        fix: "pass --plan-file <path> to a Markdown file that is not empty",
      },
    ];
  }
  const bytes = Buffer.byteLength(plan);
  return bytes > PLAN_MAX_BYTES
    ? [
        {
          reason: `the plan is ${bytes} bytes; a plan ask's plan is at most ${PLAN_MAX_BYTES}`,
          fix: "shorten the plan; link longer notes from a Drive file",
        },
      ]
    : [];
}

const FIXED_ANSWERS_REASON: Partial<Record<AskKind, string>> = {
  ship: "a ship ask's options are always Ship and Hold",
  plan: `a plan ask's answers are always ${PLAN_ANSWERS.join(", ")}`,
};

function stepsDraftBlockers(draft: Omit<AskDraft, "task">): Blocker[] {
  const blockers: Blocker[] = [];
  if (draft.kind !== "access") {
    blockers.push({
      reason: "a steps ask is an access ask: a manual task the user walks through",
      fix: "pass --kind access with --steps-file",
    });
  }
  if (draft.options.length > 0) {
    blockers.push({
      reason: "a steps ask takes no --option; its steps carry the buttons",
      fix: "drop --option, or give the choice as a choice step",
    });
  }
  if (draft.link != null || draft.browser != null) {
    blockers.push({
      reason: "a steps ask takes no --url or --browser-session; each step carries its own link",
      fix: "put the URL in a link step",
    });
  }
  return blockers;
}

function optionListBlockers(
  kind: AskKind,
  options: readonly string[],
  storedOptions: readonly string[] | undefined,
): Blocker[] {
  const fixed = FIXED_ANSWERS_REASON[kind];
  if (fixed !== undefined) {
    return options.length === 0 ? [] : [{ reason: fixed, fix: "drop --option" }];
  }
  const blockers: Blocker[] = [];
  const add = (reason: string, fix: string) => blockers.push({ reason, fix });
  if (kind === "decision" && options.length < 2) {
    add(
      "a decision ask needs two or more options, the recommended one first",
      "pass --option <recommended> --option <other>",
    );
  }
  if (options.length === 1 && kind !== "decision") {
    add("one option is no choice", "pass two or more --option values, or none");
  }
  if (options.length > OPTIONS_MAX) {
    add(`an ask takes at most ${OPTIONS_MAX} options`, "keep the options that matter");
  }
  if (options.some((o) => o === "")) add("an option is empty", "drop the empty --option");
  const checkLabels = storedOptions === undefined || !sameOptions(storedOptions, options);
  for (const option of checkLabels ? options.slice(0, OPTIONS_MAX) : []) {
    if (/[\r\n]/u.test(option)) {
      add(
        `option ${echo(option)} spans lines; an option is one line`,
        "put it on one line; move the detail into --detail-file",
      );
    } else if (option.length > ASK_OPTION_UNITS) {
      add(
        `option ${echo(option)} is ${option.length} UTF-16 units; an option is at most ${ASK_OPTION_UNITS}`,
        "shorten it; move the detail into --detail-file",
      );
    }
  }
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) {
    add("two options are the same", "drop the duplicate --option");
  }
  return blockers;
}

/**
 * The column rule for a new ask's trimmed options: each fits a banner button.
 * `openAsk` runs it only when no open ask matches, so a rerun of an older ask
 * still retries its push.
 */
export function optionLabelBlockers(options: readonly string[]): Blocker[] {
  return options.slice(0, OPTIONS_MAX).flatMap((option): Blocker[] => {
    const columns = displayWidth(option);
    if (columns <= ASK_OPTION_COLUMNS) return [];
    return [
      {
        reason: `option ${echo(option)} is ${columns} columns; an option is ≤${ASK_OPTION_COLUMNS} columns (wide characters count 2), so the buttons fit on one row`,
        fix: 'shorten it to a label, such as "Redis", with no ⭐ or other marker; move the detail into --detail-file',
      },
    ];
  });
}

/** An option quoted for a blocker, bounded in size however long it is. */
function echo(option: string): string {
  const cutsPair = /[\u{10000}-\u{10ffff}]/u.test(option.slice(ECHO_UNITS - 1, ECHO_UNITS + 1));
  const head = option.slice(0, cutsPair ? ECHO_UNITS - 1 : ECHO_UNITS);
  const candidate = head.length < option.length && !head.endsWith("…") ? head + "…" : head;
  const clipped = clip(candidate, ECHO_COLUMNS);
  const label = clipped !== candidate && clipped.endsWith("……") ? clipped.slice(0, -1) : clipped;
  return JSON.stringify(label).replace(
    /[\u007f-\u009f\u2028\u2029\p{Bidi_Control}]/gu,
    (value) => "\\u" + value.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

/** The ship gate: a ship ask needs a `review` verdict of passed or skipped. */
export function shipBlockers(taskKey: string, review: string | null): Blocker[] {
  if (review !== null && SHIP_READY_REVIEWS.has(review)) return [];
  return [
    {
      reason:
        review === null ? `${taskKey} has no review verdict` : `${taskKey}'s review is ${review}`,
      fix:
        review === null
          ? `bb captain dispatch ${taskKey} --role Review, then bb captain verdict ${taskKey} review passed`
          : `bb captain verdict ${taskKey} review passed after the fix`,
    },
  ];
}

async function supersedeOneShipAsk(
  deps: CommandDeps,
  captain: Captain,
  taskId: string,
  ask: Ask,
  recorded: string,
): Promise<{ superseded: boolean; notes: string[] }> {
  const own = ask.captainId === captain.threadId;
  if (!deps.store.answerAsk(ask.id, SUPERSEDED_ANSWER, "captain", deps.now(), { delivered: own })) {
    return { superseded: false, notes: [] };
  }
  deps.ship.evict(ask.id);
  const notes: string[] = [`${ask.id} superseded: it does not match the recorded ${recorded}`];
  const owner = own
    ? null
    : (deps.registry.get(ask.captainId) ?? deps.store.captain(ask.captainId));
  const whose = owner === null ? "" : `, the ${owner.name} Captain's ship ask,`;
  const warning = await captainComment(
    deps,
    captain,
    taskId,
    `${SUPERSEDED_ANSWER}: ${ask.id}${whose} does not match the recorded ${recorded}; a Ship on it grants nothing.`,
  );
  if (warning !== null) notes.push(`warning: ${warning}`);
  if (!own) {
    const answered = deps.store.ask(ask.id);
    if (answered !== null && answered.answer !== null && answered.answerDeliveredAt === null) {
      const failed = await deliverAnswer(deps, { ...answered, answer: answered.answer });
      if (failed !== null) {
        notes.push(`warning: ${ask.id}: ${failed}; the background check retries it`);
      }
    }
  }
  return { superseded: true, notes };
}

async function supersedeMatchingShipAsks(
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  recorded: string,
  keep?: (ask: Ask) => boolean,
): Promise<string[]> {
  const notes: string[] = [];
  const owners = new Set<string>();
  for (const ask of deps.store.openAsksOnTask(task.key)) {
    if (ask.kind !== "ship" || keep?.(ask) === true) continue;
    const result = await supersedeOneShipAsk(deps, captain, task.id, ask, recorded);
    if (!result.superseded) continue;
    owners.add(ask.captainId);
    notes.push(...result.notes);
  }
  if (owners.size > 0) deps.bb.rpc.experimental_invalidate([...owners].map(asksTag));
  return notes;
}

export function supersedeShipAsks(
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  verdict: { value: string; head: string | null },
): Promise<string[]> {
  const head = verdict.head?.toLowerCase() ?? null;
  const keepVerdict = isShipVerdict(verdict.value) && head !== null ? verdict.value : null;
  return supersedeMatchingShipAsks(
    deps,
    captain,
    task,
    `review ${verdict.value}${head === null ? "" : ` at ${head}`}`,
    (ask) => keepVerdict !== null && ask.head === head && ask.verdict === keepVerdict,
  );
}

/** Supersede every open ship ask on a task closed as `status`: there is nothing left to ship. */
export function supersedeShipAsksOnClose(
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  status: string,
): Promise<string[]> {
  return supersedeMatchingShipAsks(deps, captain, task, `status ${status}`);
}

function fixedOptionsFor(kind: AskKind): string[] | null {
  if (kind === "ship") return [...SHIP_OPTIONS];
  if (kind === "plan") return [...PLAN_ANSWERS];
  return null;
}

function findExistingAsk(
  store: CommandDeps["store"],
  captainId: string,
  draft: AskDraft,
  taskKey: string | null,
  text: string,
): Ask | null {
  if (draft.kind === "ship" && taskKey !== null && draft.head != null && draft.verdict != null) {
    return store.findShipAskForHead(captainId, taskKey, draft.head, draft.verdict);
  }
  return store.findOpenAsk(captainId, draft.kind, taskKey, text);
}

function createOpenAskRow(
  deps: CommandDeps,
  captainId: string,
  draft: AskDraft & { detail: string },
  taskKey: string | null,
  text: string,
  options: string[],
  optionDetails: (string | null)[],
): Ask {
  return deps.store.openAsk({
    captainId,
    kind: draft.kind,
    head: draft.head ?? null,
    verdict: draft.verdict ?? null,
    shipPath: draft.shipPath ?? null,
    shipData: draft.shipData ?? null,
    detail: draft.kind === "plan" ? draft.detail : draft.detail.trim(),
    askedAt: deps.now(),
    link: draft.link ?? null,
    browser: draft.browser ?? null,
    steps: draft.steps ?? null,
    taskKey,
    text,
    options,
    optionDetails,
  });
}

function recordAsk(deps: CommandDeps, captain: Captain, draft: AskDraft) {
  const text = draft.text.trim();
  const target = draft.task;
  const resolved = target === null || "key" in target;
  const task = resolved ? target : null;
  const taskKey = task?.key ?? null;
  const fixed = fixedOptionsFor(draft.kind);
  const options = fixed ?? draft.options.map((o) => o.trim());
  const optionDetails = fixed === null ? (draft.optionDetails ?? []) : [];
  const existing = resolved
    ? findExistingAsk(deps.store, captain.threadId, draft, taskKey, text)
    : null;
  const blockers = askBlockers({ ...draft, hasTask: target !== null }, existing?.options);
  if (existing === null) blockers.push(...optionDetailBlockers(optionDetails));
  if (!resolved) blockers.push(target);
  if (existing === null && fixed === null) blockers.push(...optionLabelBlockers(options));
  if (blockers.length > 0 || draft.detail instanceof Refusal) throw new Refusal(blockers);
  const ask =
    existing ??
    createOpenAskRow(
      deps,
      captain.threadId,
      { ...draft, detail: draft.detail },
      taskKey,
      text,
      options,
      optionDetails,
    );
  return { ask, existing, task, options };
}

function rerunNotes(existing: Ask, draft: AskDraft, options: readonly string[]): string[] {
  const notes: string[] = [];
  if (options.length > 0 && existing.kind !== "plan" && !sameOptions(existing.options, options)) {
    notes.push(
      `note: ${existing.id} is already open, so it keeps its options; the new --option values were ignored`,
    );
  }
  if (draft.steps != null && JSON.stringify(existing.steps) !== JSON.stringify(draft.steps)) {
    notes.push(
      `note: ${existing.id} is already open, so it keeps its steps; open a new ask to change them`,
    );
  }
  if (
    existing.kind === "plan" &&
    typeof draft.detail === "string" &&
    draft.detail !== existing.detail
  ) {
    notes.push(
      `note: ${existing.id} is already open, so it keeps its plan; the new plan file was ignored`,
    );
  }
  return notes;
}

/** Open an ask, or return the matching open ask (retrying push if unsent). */
export async function openAsk(
  deps: CommandDeps,
  captain: Captain,
  draft: AskDraft,
): Promise<{ item: Item; notes: string[] }> {
  const { ask: recordedAsk, existing, task, options } = recordAsk(deps, captain, draft);
  const ask = refreshAction(deps, recordedAsk, existing, draft);
  const notes: string[] = [];
  if (existing === null) {
    if (task !== null) {
      const warning = await captainComment(deps, captain, task.id, askedComment(ask, options));
      if (warning !== null) notes.push(`warning: ${warning}`);
    }
    deps.bb.rpc.experimental_invalidate(newAskTags(captain.threadId, ask));
  }
  const pushKey = NOTICE.askPush(ask.id);
  if (deps.store.noticeSentAt(pushKey) === null) {
    const warning = await sendPush(deps.bb, {
      title: ask.text,
      body: `${captain.name} Captain${ask.taskKey === null ? "" : ` · ${ask.taskKey}`} · ${ask.kind}`,
      threadId: captain.threadId,
    });
    if (warning === null) deps.store.markNoticeSent(pushKey, deps.now());
    else notes.push(`warning: ${warning}`);
  }
  notes.push(
    ...(existing === null
      ? [...secretStepNotes(ask), ...dismissedBefore(deps, ask)]
      : rerunNotes(existing, draft, options)),
  );
  return { item: askItem(ask, existing === null ? "open" : "exists"), notes };
}

function dismissedBefore(deps: Pick<CommandDeps, "store">, ask: Ask): string[] {
  const match = ask.kind === "ship" && ask.head !== null ? { head: ask.head } : { text: ask.text };
  const dismissed = deps.store.findDismissedAsk(ask.captainId, ask.kind, ask.taskKey, match);
  if (dismissed === null || dismissed.id === ask.id) return [];
  return [
    `note: the user dismissed ${dismissed.id}, the same ask, which means not now; ask again only when something changed`,
  ];
}

function askedComment(ask: Ask, options: readonly string[]): string {
  return [
    `Asked: ${ask.text} (${ask.id})`,
    options.length === 0
      ? null
      : options
          .map((option, i) => {
            const detail = ask.optionDetails[i];
            const marker = i === 0 && ask.kind !== "plan" ? " (recommended)" : "";
            return `${i + 1}. ${option}${marker}${detail ? ` — ${detail}` : ""}`;
          })
          .join("\n"),
    ask.steps === null ? null : stepsComment(ask.steps),
    ask.detail,
  ]
    .filter((part) => part !== null)
    .join("\n\n");
}

function stepsComment(steps: readonly Step[]): string {
  return steps
    .map(({ title, action }, i) => {
      const what =
        action.kind === "link"
          ? action.url
          : action.kind === "secret"
            ? `secret ${action.name} into ${action.env}`
            : action.kind === "choice"
              ? `choose ${action.options.join(" / ")}`
              : "done";
      return `${i + 1}. ${title} — ${what}`;
    })
    .join("\n");
}

function newAskTags(captainId: string, ask: Ask): string[] {
  const tags = [asksTag(captainId)];
  if (ask.kind === "ship") tags.push(activeTasksTag(captainId));
  if (ask.kind === "access" && ask.taskKey !== null) tags.push(crewTag(captainId));
  return tags;
}

function refreshAction(deps: CommandDeps, ask: Ask, existing: Ask | null, draft: AskDraft): Ask {
  if (existing === null) return ask;
  const action = mergeAction(ask, draft);
  if (sameAction(ask, action)) return ask;
  deps.store.setAskAction(ask.id, action);
  deps.bb.rpc.experimental_invalidate([asksTag(ask.captainId)]);
  return { ...ask, ...action };
}

function sameOptions(stored: readonly string[], supplied: readonly string[]): boolean {
  return stored.length === supplied.length && stored.every((option, i) => option === supplied[i]);
}

export function shellWord(text: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

function secretStepNotes(ask: Ask): string[] {
  return (ask.steps ?? []).flatMap((step, index) =>
    step.action.kind === "secret"
      ? [
          `next: step ${index + 1} fills a secret request. From the checkout root of this thread or the task's crew thread, run \`bb secret request ${step.action.name} --write-env ${shellWord(step.action.env)} --purpose "<why>"\` in the background (one variable per request), then from that same thread run \`bb captain ask bind ${ask.id} --step ${index + 1}\`; the step stays waiting until it is bound. Check the request's exit status and summary before using ${step.action.name}`,
        ]
      : [],
  );
}

/** An ask's state as the CLI prints it: `open`, `dismissed` or `answered`. */
export function askState(ask: Ask): "open" | "dismissed" | "answered" {
  if (ask.answer === null) return "open";
  return ask.dismissedAt === null ? "answered" : "dismissed";
}

export function askItem(ask: Ask, state: string): Item {
  return {
    id: ask.id,
    ok: true,
    state,
    detail: [
      ask.kind,
      ask.taskKey ?? "-",
      ask.head === null ? null : `@${ask.head}`,
      ask.answer === null ? ask.text : answerLine(ask.answer).text,
    ]
      .filter((part) => part !== null)
      .join("  "),
    data: {
      kind: ask.kind,
      task: ask.taskKey,
      head: ask.head,
      verdict: ask.verdict,
      shipPath: ask.shipPath,
      messageSeq: visibleMessageSeq(ask.messageSeq),
      text: ask.text,
      options: ask.options,
      answer: ask.answer,
      feedback: ask.feedback,
      answeredBy: ask.answeredBy,
      dismissed: ask.dismissedAt !== null,
      dismissedAt: ask.dismissedAt,
      delivered: ask.answerDeliveredAt !== null,
      ...actionFields(ask),
      ...(ask.steps === null
        ? {}
        : {
            steps: ask.steps.length,
            stepsDone: (ask.stepProgress?.outcomes ?? []).filter((each) => each != null).length,
          }),
    },
  };
}

/** A task comment that reads as the Captain's: an agent comment from its thread. */
export async function captainComment(
  deps: CommandDeps,
  captain: Captain,
  taskId: string,
  body: string,
): Promise<string | null> {
  try {
    await deps.tasks.createComment({
      taskId,
      body,
      author: `${captain.name} Captain`,
      threadId: captain.threadId,
    });
    return null;
  } catch (error) {
    if (!(error instanceof TasksError)) throw error;
    return `comment not posted: ${error.message}`;
  }
}

/**
 * Post a Captain comment unless the task already has the same one from this
 * Captain, so a rerun posts no duplicate. Returns a `warning:` note, or null.
 */
export async function captainCommentOnce(
  deps: CommandDeps,
  captain: Captain,
  taskId: string,
  body: string,
): Promise<string | null> {
  const author = `${captain.name} Captain`;
  const posted = await deps.tasks
    .listComments(taskId)
    .then((comments) => comments.some((c) => c.body === body && c.authorName === author))
    .catch(() => false);
  if (posted) return null;
  const warning = await captainComment(deps, captain, taskId, body);
  return warning === null ? null : `warning: ${warning}`;
}

export const ANSWER_MAX_ATTEMPTS = 6;
export const ANSWER_BACKOFF_MS = [1, 2, 5, 15].map((minutes) => minutes * 60_000);

const retryDelayMs = (attempt: number) =>
  ANSWER_BACKOFF_MS[Math.min(attempt, ANSWER_BACKOFF_MS.length) - 1] ?? 60_000;

const sending = new WeakMap<object, Set<string>>();

/** Claim an attempt and send the Captain one wake line for an answer or dismissal. */
export async function deliverAnswer(
  deps: Pick<CommandDeps, "bb" | "store" | "files" | "now" | "wakeCheck">,
  ask: Ask & { answer: string },
): Promise<string | null> {
  const inFlight = sending.get(deps.store) ?? new Set<string>();
  sending.set(deps.store, inFlight);
  const attempt = ask.deliveryAttempts + 1;
  if (
    inFlight.has(ask.id) ||
    !deps.store.claimAnswerAttempt(ask.id, ask.deliveryAttempts, deps.now() + retryDelayMs(attempt))
  ) {
    return "answer not delivered to the Captain: another send of it is in flight";
  }
  inFlight.add(ask.id);
  try {
    return await sendAnswer(deps, ask);
  } finally {
    inFlight.delete(ask.id);
  }
}

async function sendAnswer(
  deps: Pick<CommandDeps, "bb" | "store" | "files" | "now" | "wakeCheck">,
  ask: Ask & { answer: string },
): Promise<string | null> {
  const changed = () => deps.bb.rpc.experimental_invalidate([asksTag(ask.captainId)]);
  const base = ask.taskKey === null ? ask.text : `${ask.taskKey} ${ask.text}`;
  const subject = ask.head === null ? base : `${base} @${ask.head}`;
  try {
    const message =
      ask.dismissedAt !== null
        ? deps.files.read("dismissed", { id: ask.id, subject })
        : ask.feedback === null
          ? answerWake(deps.files, ask.id, ask.answer, subject)
          : deps.files.read("answer-feedback", {
              id: ask.id,
              answer: ask.answer,
              subject,
              feedback: ask.feedback,
            });
    await steer(deps.bb, ask.captainId, message, null);
    deps.store.markAnswerDelivered(ask.id, deps.now());
    changed();
    return null;
  } catch (error) {
    changed();
    deps.wakeCheck();
    return `answer not delivered to the Captain: ${(error as Error).message}`;
  }
}

/** The Captain's one-line wake for an answer; `more` points a preview at the whole answer. */
export function answerWake(
  files: CommandDeps["files"],
  id: string,
  answer: string,
  subject: string,
): string {
  const line = answerLine(answer);
  const more = line.full ? "" : ` (full answer: bb captain ask show ${id})`;
  return files.read("answer", { id, answer: line.text, more, subject });
}

/** The ask an id such as `A7` names, or a refusal. */
export function askOrRefuse(store: Pick<CommandDeps["store"], "ask">, address: string): Ask {
  const id = address.trim().toLowerCase();
  const ask = store.ask(id);
  if (ask === null) refuse(`no ask ${id}`, "bb captain status");
  return ask;
}

function answerer(ask: Ask, fromThread: string | null): Answerer {
  if (fromThread === null) return "user";
  if (fromThread !== ask.captainId) {
    refuse(
      `${ask.id} is the user's to answer; ${fromThread} is not its Captain`,
      `report the answer you need to its Captain (${ask.captainId})`,
    );
  }
  if (ask.answer === null && (ask.kind === "ship" || ask.kind === "plan")) {
    const why =
      ask.kind === "ship"
        ? "only the user answers Ship or Hold"
        : "only the user approves a plan or asks for changes";
    refuse(`${ask.id} is a ${ask.kind} ask; ${why}`, "leave it in the user's banner");
  }
  return "captain";
}

function requireAnsweredAsk(
  store: Pick<CommandDeps["store"], "ask">,
  askId: string,
): Ask & { answer: string } {
  const found = store.ask(askId);
  if (found === null || found.answer === null) throw new Error(`${askId} lost its answer`);
  return { ...found, answer: found.answer };
}

export type Resolved = { ask: Ask; state: "answered" | "undelivered"; notes: string[] };

/** The refusal blocker when an ask already holds a different answer. */
function alreadyAnsweredBlocker(ask: Ask & { answer: string }): Blocker {
  if (ask.dismissedAt !== null) {
    return {
      reason: `${ask.id} was dismissed by the user: not now`,
      fix:
        ask.kind === "ship"
          ? "ask again only when something changed: a new head, or the user asks to ship"
          : "ask again only when something changed, with bb captain ask",
    };
  }
  return {
    reason: `${ask.id} was already answered ${JSON.stringify(answerLine(ask.answer).text)}`,
    fix:
      ask.kind === "ship"
        ? `once Review has passed: bb captain verdict ${ask.taskKey ?? "<task>"} review passed --head <sha> --ship`
        : "open a new ask with bb captain ask",
  };
}

function feedbackBlockers(ask: Ask, answer: string | null, feedback: string | null): Blocker[] {
  if (answer === null || ask.answer !== null) return [];
  if (ask.kind !== "plan") {
    return feedback === null
      ? []
      : [
          {
            reason: `${ask.id} is a ${ask.kind} ask; only a plan ask takes feedback`,
            fix: "drop --feedback",
          },
        ];
  }
  if (!isPlanAnswer(answer)) {
    return [
      {
        reason: `${ask.id} is a plan ask; its answers are ${PLAN_ANSWERS.join(", ")}`,
        fix: '--answer "Approve"',
      },
    ];
  }
  const problem = planFeedbackProblem(answer, feedback);
  return problem === null
    ? []
    : [
        {
          reason: problem,
          fix:
            feedback === null || feedback.trim() === ""
              ? '--answer "Request changes" --feedback "<what to change>"'
              : "drop --feedback, or shorten it",
        },
      ];
}

function resolveBlockers(ask: Ask, captain: Captain | null, answer: string | null): Blocker[] {
  const blockers: Blocker[] = [];
  if (captain === null) {
    blockers.push({ reason: `${ask.id}'s Captain is archived`, fix: "nothing to answer" });
  }
  const resend =
    ask.answer !== null && (answer === null || trimAnswer(answer) === trimAnswer(ask.answer));
  if (answer === null) {
    if (ask.answer === null) {
      blockers.push({ reason: `${ask.id} has no answer to send again`, fix: '--answer "Ship"' });
    }
    return blockers;
  }
  if (resend) return blockers;
  const problem = answerProblem(answer);
  if (problem !== null) {
    blockers.push({
      reason: describeAnswerProblem(problem),
      fix:
        problem.kind === "blank"
          ? '--answer "Ship"'
          : "shorten it; put the long part in a Drive file and name its path",
    });
  }
  const sameShipApproval =
    ask.kind === "ship" && isShipApproval(ask.answer) && isShipApproval(answer);
  if (ask.answer !== null && !sameShipApproval) {
    blockers.push(alreadyAnsweredBlocker({ ...ask, answer: ask.answer }));
  }
  return blockers;
}

async function postAnsweredComment(
  deps: CommandDeps,
  captain: Captain,
  ask: Ask,
  answer: string,
  feedback: string | null,
): Promise<string | null> {
  if (ask.taskKey === null) return null;
  const task = await deps.tasks.getTaskByKey(ask.taskKey).catch(() => null);
  if (task === null) return `comment not posted: task ${ask.taskKey} not read`;
  const answered = answerLine(answer).full
    ? `Answered: ${answer} (${ask.id})`
    : `Answered (${ask.id}):\n\n${answer}`;
  return captainComment(
    deps,
    captain,
    task.id,
    feedback === null ? answered : `${answered}\n\n${feedback}`,
  );
}

/** Answer an ask: record once, post on its task, and deliver to its Captain. */
export async function resolveAsk(
  deps: CommandDeps,
  address: string,
  rawAnswer: string | null,
  fromThread: string | null,
  rawFeedback: string | null = null,
  options: { finish?: boolean } = {},
): Promise<Resolved> {
  // The user's shell has no thread, so the ask itself names its Captain.
  const ask = askOrRefuse(deps.store, address);
  const answer = rawAnswer === null ? null : normalizeAnswer(rawAnswer);
  const feedback = rawFeedback?.trim() || null;
  const by = answerer(ask, fromThread);
  const captain = deps.registry.get(ask.captainId);
  const blockers = [
    ...stepsGate(ask, options.finish === true),
    ...resolveBlockers(ask, captain, answer),
    ...feedbackBlockers(ask, answer, rawFeedback),
  ];
  if (blockers.length > 0 || captain === null) throw new Refusal(blockers);

  const notes: string[] = [];
  if (
    answer !== null &&
    ask.answer === null &&
    deps.store.answerAsk(ask.id, answer, by, deps.now(), { feedback })
  ) {
    deps.ship.evict(ask.id);
    deps.bb.rpc.experimental_invalidate([asksTag(ask.captainId)]);
    const warning = await postAnsweredComment(deps, captain, ask, answer, feedback);
    if (warning !== null) notes.push(`warning: ${warning}`);
  } else if (feedback !== null && feedback !== ask.feedback) {
    notes.push(
      `note: ${ask.id} was already answered, so it keeps its feedback; the new one was ignored`,
    );
  }
  const answered = requireAnsweredAsk(deps.store, ask.id);
  let state: Resolved["state"] = "answered";
  if (answered.answerDeliveredAt === null) {
    const warning = await deliverAnswer(deps, answered);
    if (warning !== null) {
      state = "undelivered";
      notes.push(`warning: ${warning}; rerun this command to retry`);
    }
  }
  return { ask: deps.store.ask(ask.id) ?? answered, state, notes };
}

function stepsOpenBlockers(ask: Ask): Blocker[] {
  const steps = ask.steps ?? [];
  const progress = ask.stepProgress ?? startProgress(steps);
  const open = stepsReport(steps, progress).filter((_, index) => progress.outcomes[index] == null);
  return [
    {
      reason: stepsComplete(steps, progress)
        ? `${ask.id} is a steps ask; the user's Finish answers it`
        : `${ask.id} is a steps ask with ${open.length} step${open.length === 1 ? "" : "s"} not done:\n${open.map((line) => `  ${line}`).join("\n")}`,
      fix: "the user walks the steps in the banner and presses Finish",
    },
  ];
}

function stepsGate(ask: Ask, finish: boolean): Blocker[] {
  return ask.steps !== null && ask.answer === null && !finish ? stepsOpenBlockers(ask) : [];
}

function openStepsAsk(deps: Pick<CommandDeps, "store">, address: string): Ask & { steps: Step[] } {
  const ask = askOrRefuse(deps.store, address);
  if (ask.steps === null) refuse(`${ask.id} has no steps`, "answer it with its options");
  if (ask.answer !== null) refuse(`${ask.id} is already answered`, "nothing to do");
  return { ...ask, steps: ask.steps };
}

export function moveSteps(
  deps: Pick<CommandDeps, "store" | "bb">,
  address: string,
  move: StepMove,
): StepProgress {
  const ask = openStepsAsk(deps, address);
  const saved = deps.store.updateStepProgress(ask.id, (current) => {
    const steps = current.steps ?? ask.steps;
    const next = moveProgress(steps, current.stepProgress ?? startProgress(steps), move);
    if (typeof next === "string") refuse(next, "reload the banner");
    return next;
  });
  if (saved === null || saved.progress === null) {
    refuse(`${ask.id} is already answered`, "nothing to do");
  }
  deps.bb.rpc.experimental_invalidate([asksTag(ask.captainId)]);
  return saved.progress;
}

export async function finishSteps(deps: CommandDeps, address: string): Promise<Resolved> {
  const ask = openStepsAsk(deps, address);
  const progress = ask.stepProgress ?? startProgress(ask.steps);
  const open = ask.steps.findIndex((_, index) => progress.outcomes[index] == null);
  if (open !== -1) refuse(`step ${open + 1} is not done yet`, "finish it first");
  return resolveAsk(deps, ask.id, stepsAnswer(ask.steps, progress), null, null, { finish: true });
}

export async function dismissAsk(
  deps: Pick<CommandDeps, "store" | "bb" | "ship" | "files" | "now" | "wakeCheck">,
  address: string,
): Promise<{ ask: Ask; warning: string | null }> {
  const ask = askOrRefuse(deps.store, address);
  if (ask.answer !== null || !deps.store.dismissAsk(ask.id, deps.now())) {
    const after = deps.store.ask(ask.id) ?? ask;
    throw new Refusal([
      after.dismissedAt === null
        ? alreadyAnsweredBlocker({ ...after, answer: after.answer ?? "" })
        : { reason: `${ask.id} is already dismissed`, fix: "nothing to do" },
    ]);
  }
  deps.ship.evict(ask.id);
  deps.bb.rpc.experimental_invalidate(newAskTags(ask.captainId, ask));
  const dismissed = requireAnsweredAsk(deps.store, ask.id);
  const warning = await deliverAnswer(deps, dismissed);
  return { ask: deps.store.ask(ask.id) ?? dismissed, warning };
}
