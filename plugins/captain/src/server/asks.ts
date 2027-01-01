import { Effect } from "effect";
import {
  answerLine,
  answerProblem,
  describeAnswerProblem,
  normalizeAnswer,
  trimAnswer,
  isPlanAnswer,
  PLAN_ANSWERS,
  PLAN_CHANGES,
  PLAN_MAX_BYTES,
  planFeedbackProblem,
} from "../core/ask-answer.ts";
import { withoutImages } from "../core/item-images.ts";
import type { BrowserSessionRef, ItemLink } from "../core/link.ts";
import { activeTasksTag, asksTag, crewTag } from "../contract/rpc.ts";
import {
  HOLD_ANSWER,
  isShipApproval,
  SHIP_ANSWER,
  SUPERSEDED_ANSWER,
  type ShipPath,
} from "../core/ship.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { isTasksError, steer } from "./crew.ts";
import { call, orFail, toItsEnd, within, type Work } from "./effects.ts";
import { PENDING_QUEUE_STATES } from "./routines.ts";
import { moveProgress, stepsAnswer, stepsReport, type StepMove } from "./steps.ts";
import {
  startProgress,
  stepBinding,
  stepsComplete,
  type Step,
  type StepProgress,
} from "../core/steps.ts";
import { Refusal, type Blocker, type Item, refusal, refuseWith } from "./output.ts";
import { sendPush } from "./push.ts";
import type { Captain } from "./registry.ts";
import { isShipVerdict, SHIP_READY_REVIEWS, type ShipVerdict } from "../core/roles.ts";
import { actionFields, mergeAction, sameAction } from "./store/action.ts";
import { NOTICE, visibleMessageSeq, type Answerer, type Ask, type AskKind } from "./store.ts";
import { parseStoredShipSummary, type ShipRepo } from "./ship-data.ts";
import { sameRepo } from "../core/brief.ts";
import { tasksFor, type Evidence, type TasksTask } from "./tasks-client.ts";
import { clip, displayWidth } from "../core/width.ts";

/**
 * Asks: the open decisions waiting on the user. Rules live here so `ask` and
 * `verdict --ship` open asks the same way.
 */

export const ASK_TEXT_MAX = 80;
/**
 * An option is a banner button, so every option fits on one row: at most 12
 * columns, where an emoji or a wide East Asian character counts 2. The
 * "Recommended" tag the banner and the `Asked:` comment add sits outside the
 * label and is not counted. `openAsk` checks it only for a new ask: stored
 * asks keep their labels.
 */
export const ASK_OPTION_COLUMNS = 12;
/**
 * An option must fit the answer field: one line of at most 80 UTF-16 units.
 * An identical rerun can keep labels stored before this rule.
 */
const ASK_OPTION_UNITS = ASK_TEXT_MAX;
/** A refused option is echoed from its first 64 units, cut to 24 columns. */
const ECHO_UNITS = 64;
const ECHO_COLUMNS = 24;
export const SHIP_OPTIONS = [SHIP_ANSWER, HOLD_ANSWER] as const;
/** The banner picks options with keys 1 to 9. */
const OPTIONS_MAX = 9;
/** An option's detail is one line the button's tooltip and the Overview show under it. */
export const ASK_OPTION_DETAIL_MAX = 120;

/**
 * `--option "Studio | Uses a team seat"`: the label left of the first `|`,
 * which the column rule and answers read, and its one-line detail right of it.
 */
export function splitOptions(raw: readonly string[]): {
  options: string[];
  optionDetails: (string | null)[];
} {
  const options: string[] = [];
  const optionDetails: (string | null)[] = [];
  for (const option of raw) {
    const bar = option.indexOf("|");
    options.push((bar === -1 ? option : option.slice(0, bar)).trim());
    optionDetails.push(bar === -1 ? null : option.slice(bar + 1).trim() || null);
  }
  return { options, optionDetails };
}

const LATER_BUTTON = "Remind me later";
/** The buttons the banner puts beside every question's choices, by the choices that repeat one. */
const BANNER_BUTTONS = new Map([
  ["later", LATER_BUTTON],
  ["remind me later", LATER_BUTTON],
  ["not now", LATER_BUTTON],
  ["snooze", LATER_BUTTON],
  ["other", "Other…"],
  ["dismiss", "Dismiss"],
]);

/** The banner's own button that `label` repeats, in any case and with or without `…` or full stops. */
function bannerButton(label: string): string | undefined {
  const words = label.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
  let end = words.length;
  while (end > 0 && " .".includes(words[end - 1]!)) end -= 1;
  return BANNER_BUTTONS.get(words.slice(0, end).trimStart());
}

const repeats = (labels: readonly string[]) =>
  labels
    .map((label) => `${echo(label)} repeats the banner's own ${bannerButton(label)} button`)
    .join(" and ");

/** Choices that repeat a banner button. One real choice left is none, so then ask another way. */
export function bannerButtonBlockers(options: readonly string[]): Blocker[] {
  const repeated = options.filter((option) => bannerButton(option) !== undefined);
  if (repeated.length === 0) return [];
  const real = options.filter((option) => option !== "" && bannerButton(option) === undefined);
  return oneBlocker(
    `choice ${repeats(repeated)}`,
    new Set(real.map((option) => option.toLowerCase())).size < 2
      ? "for a step the user does by hand, post a note with a button: `bb captain post <text> --kind blocker --url <https-url>`; for a question, give another real choice, so two or more are left"
      : `run the same command without ${repeated.map((option) => `--option ${/^\w+$/u.test(option) ? option : echo(option)}`).join(" and ")}`,
  );
}

/** The same rule for a choice step. A steps ask has no Other… button, so Other is a real choice there. */
const stepButtonBlockers = (steps: readonly Step[]): Blocker[] =>
  steps.flatMap(({ action }, index) => {
    if (action.kind !== "choice") return [];
    const repeated = action.options.filter(
      (option) => ![undefined, "Other…"].includes(bannerButton(option)),
    );
    return repeated.length === 0
      ? []
      : oneBlocker(
          `step ${index + 1}'s choice ${repeats(repeated)}`,
          "take that choice out of the steps file; a choice step needs two real ones, so make it a confirm step when one is left",
        );
  });

const oneBlocker = (reason: string, fix: string): Blocker[] => [{ reason, fix }];
const makeCheck = (blockers: Blocker[]) => (when: boolean, reason: string, fix: string) => {
  if (when) blockers.push({ reason, fix });
};

export type AskDraft = {
  kind: AskKind;
  task: TasksTask | Blocker | null;
  head?: string | null;
  verdict?: ShipVerdict | null;
  shipPath?: ShipPath | null;
  shipData?: string | null;
  /** Where a ship ask ships to: an ask on another repo is not this one. */
  target?: ShipRepo | null;
  text: string;
  detail: string | Refusal;
  /** Bare labels, as `splitOptions` reads them. */
  options: string[];
  /** An access ask's direct link; a rerun without one keeps the open ask's. */
  link?: ItemLink | null;
  /** An access ask's browser-automation session; a rerun without one keeps the open ask's. */
  browser?: BrowserSessionRef | null;
  /** Aligned with `options`; absent or all null when no option has a detail. */
  optionDetails?: (string | null)[];
  /** A steps ask's steps, parsed from `--steps-file`; it takes no options or link of its own. */
  steps?: Step[] | null;
  /** Why its link, session or steps could not be read. */
  refused?: Blocker[];
  /** The asks of this kind and title that were open when the command started. */
  seen?: readonly string[];
};

/**
 * Draft blockers other than the new ask's column limit and task lookup. An `unchanged` rerun
 * of an open ask keeps choices stored before today's rules for them.
 */
export function askBlockers(
  draft: Omit<AskDraft, "task"> & { hasTask: boolean },
  unchanged = false,
): Blocker[] {
  const blockers: Blocker[] = [...(draft.refused ?? [])];
  const check = makeCheck(blockers);
  const text = draft.text.trim();
  check(
    text === "" || text.length > ASK_TEXT_MAX || /[\r\n]/u.test(text),
    `an ask is one imperative line of 1 to ${ASK_TEXT_MAX} characters (this is ${text.length})`,
    'shorten it, such as "Pick the Unity account for cloud crew"; put the rest in --detail',
  );
  if (draft.detail instanceof Refusal) blockers.push(...draft.detail.blockers);
  else if (draft.kind === "plan") {
    // Plan is stored as written (leading spaces can be Markdown); trim only tests emptiness.
    const bytes = Buffer.byteLength(draft.detail);
    check(
      draft.detail.trim() === "",
      "a plan ask needs its plan",
      "pass --plan-file <path> to a Markdown file that is not empty",
    );
    check(
      draft.detail.trim() !== "" && bytes > PLAN_MAX_BYTES,
      `the plan is ${bytes} bytes; a plan ask's plan is at most ${PLAN_MAX_BYTES}`,
      "shorten the plan; link longer notes from a Drive file",
    );
  } else {
    check(
      draft.detail.trim() === "",
      "an ask needs detail: what is blocked and why you recommend the first option",
      "pass --detail <text> or --detail-file <path>",
    );
  }
  check(
    (draft.kind === "decision" || draft.kind === "ship" || draft.kind === "plan") && !draft.hasTask,
    `a ${draft.kind} ask needs its task`,
    "pass --task <key>",
  );
  if (draft.steps != null) {
    // A steps ask is an access ask whose steps carry every button: no options, link or session.
    check(
      draft.kind !== "access",
      "a steps ask is an access ask: a manual task the user walks through",
      "pass --kind access with --steps-file",
    );
    check(
      draft.options.length > 0,
      "a steps ask takes no --option; its steps carry the buttons",
      "drop --option, or give the choice as a choice step",
    );
    check(
      draft.link != null || draft.browser != null,
      "a steps ask takes no --url or --browser-session; each step carries its own link",
      "put the URL in a link step",
    );
    if (!unchanged) blockers.push(...stepButtonBlockers(draft.steps));
    return blockers;
  }
  blockers.push(
    ...optionListBlockers(
      draft.kind,
      draft.options.map((option) => option.trim()),
      unchanged,
    ),
  );
  return blockers;
}

/** Kinds whose answers are fixed take no `--option`. */
const FIXED_ASK: Partial<Record<AskKind, { options: readonly string[]; reason: string }>> = {
  ship: { options: SHIP_OPTIONS, reason: "a ship ask's options are always Ship and Hold" },
  plan: {
    options: PLAN_ANSWERS,
    reason: `a plan ask's answers are always ${PLAN_ANSWERS.join(", ")}`,
  },
};

/** The list and answer field rules for a draft's trimmed options. */
function optionListBlockers(
  kind: AskKind,
  options: readonly string[],
  unchanged: boolean,
): Blocker[] {
  const fixed = FIXED_ASK[kind];
  if (fixed !== undefined)
    return options.length === 0 ? [] : oneBlocker(fixed.reason, "drop --option");
  const blockers: Blocker[] = [];
  const check = makeCheck(blockers);
  check(
    kind === "decision" && options.length < 2,
    "a decision ask needs two or more options, the recommended one first",
    "pass --option <recommended> --option <other>",
  );
  check(
    options.length === 1 && kind !== "decision",
    "one option is no choice",
    "pass two or more --option values, or none",
  );
  check(
    options.length > OPTIONS_MAX,
    `an ask takes at most ${OPTIONS_MAX} options`,
    "keep the options that matter",
  );
  check(
    options.some((o) => o === ""),
    "an option is empty",
    "drop the empty --option",
  );
  if (!unchanged) blockers.push(...bannerButtonBlockers(options));
  for (const option of unchanged ? [] : options.slice(0, OPTIONS_MAX)) {
    const spans = /[\r\n]/u.test(option);
    check(
      spans,
      `option ${echo(option)} spans lines; an option is one line`,
      "put it on one line; move the detail into --detail-file",
    );
    check(
      !spans && option.length > ASK_OPTION_UNITS,
      `option ${echo(option)} is ${option.length} UTF-16 units; an option is at most ${ASK_OPTION_UNITS}`,
      "shorten it; move the detail into --detail-file",
    );
  }
  check(
    new Set(options.map((o) => o.toLowerCase())).size !== options.length,
    "two options are the same",
    "drop the duplicate --option",
  );
  return blockers;
}

/**
 * The column rule for a new ask's trimmed options: each fits a banner button.
 * An unchanged rerun of an older ask skips it, and still retries its push.
 */
export const optionLabelBlockers = (options: readonly string[]): Blocker[] =>
  options.slice(0, OPTIONS_MAX).flatMap((option): Blocker[] => {
    const columns = displayWidth(option);
    return columns <= ASK_OPTION_COLUMNS
      ? []
      : oneBlocker(
          `option ${echo(option)} is ${columns} columns; an option is ≤${ASK_OPTION_COLUMNS} columns (wide characters count 2), so the buttons fit on one row`,
          'shorten it to a label, such as "Redis", with no ⭐ or other marker; move the detail into --detail-file',
        );
  });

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
export function shipBlockers(taskKey: string, review: string | null, local = false): Blocker[] {
  if (local) return oneBlocker("Remote: none has no ship path", "drop --ship");
  if (review !== null && SHIP_READY_REVIEWS.has(review)) return [];
  return oneBlocker(
    review === null ? `${taskKey} has no review verdict` : `${taskKey}'s review is ${review}`,
    review === null
      ? `bb captain dispatch ${taskKey} --role Review, then bb captain verdict ${taskKey} review passed`
      : `bb captain verdict ${taskKey} review passed after the fix`,
  );
}

const supersedeOne = Effect.fnUntraced(function* (
  deps: CommandDeps,
  captain: Captain,
  taskId: string,
  ask: Ask,
  recorded: string,
  notes: string[],
) {
  const own = ask.captainId === captain.threadId;
  if (!deps.store.answerAsk(ask.id, SUPERSEDED_ANSWER, "captain", deps.now(), { delivered: own })) {
    return false;
  }
  deps.ship.evict(ask.id);
  notes.push(`${ask.id} superseded: it does not match the recorded ${recorded}`);
  const owner = own
    ? null
    : (deps.registry.get(ask.captainId) ?? deps.store.captain(ask.captainId));
  const whose = owner === null ? "" : `, the ${owner.name} Captain's ship ask,`;
  const warning = yield* captainComment(
    deps,
    captain,
    taskId,
    `${SUPERSEDED_ANSWER}: ${ask.id}${whose} does not match the recorded ${recorded}; a Ship on it grants nothing.`,
    { kind: "superseded", askId: ask.id },
  );
  if (warning !== null) notes.push(`warning: ${warning}`);
  const answered = own ? null : deps.store.ask(ask.id);
  if (answered?.answer != null && answered.answerDeliveredAt === null) {
    const failed = yield* deliverAnswer(deps, { ...answered, answer: answered.answer });
    if (failed !== null)
      notes.push(`warning: ${ask.id}: ${failed}; the background check retries it`);
  }
  return true;
});

const supersedeMatchingShipAsks = Effect.fnUntraced(function* (
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  recorded: string,
  keep?: (ask: Ask) => boolean,
) {
  const notes: string[] = [];
  const owners = new Set<string>();
  for (const ask of deps.store.openAsksOnTask(task.id)) {
    if (ask.kind !== "ship" || keep?.(ask) === true) continue;
    if (yield* supersedeOne(deps, captain, task.id, ask, recorded, notes))
      owners.add(ask.captainId);
  }
  if (owners.size > 0) deps.bb.rpc.experimental_invalidate([...owners].map(asksTag));
  return notes;
});

export function supersedeShipAsks(
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  verdict: { value: string; head: string | null; target: ShipRepo | null },
): Work<string[]> {
  const head = verdict.head?.toLowerCase() ?? null;
  const keepVerdict = isShipVerdict(verdict.value) && head !== null ? verdict.value : null;
  const { target } = verdict;
  return supersedeMatchingShipAsks(
    deps,
    captain,
    task,
    `review ${verdict.value}${head === null ? "" : ` at ${head}`}`,
    (ask) =>
      keepVerdict !== null &&
      ask.head === head &&
      ask.verdict === keepVerdict &&
      isAskOn(target)(ask),
  );
}

/** Whether a ship ask is on `target`. One stored without its repo is, unless there are several. */
export const isAskOn = (target: ShipRepo | null | undefined) => (ask: Ask) => {
  const own = parseStoredShipSummary(ask.shipData, ask.head)?.repo;
  return !target || (own ? sameRepo(own, target.repo) : !target.several);
};

/** Supersede every open ship ask on a task closed as `status`: there is nothing left to ship. */
export const supersedeShipAsksOnClose = (
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  status: string,
) => supersedeMatchingShipAsks(deps, captain, task, `status ${status}`);

/** Option checks that run only when an ask opens (stored asks keep older labels). */
function newAskOptionBlockers(
  options: readonly string[],
  details: readonly (string | null)[],
  fixed: boolean,
): Blocker[] {
  const detailBlockers = details.flatMap((detail, index): Blocker[] =>
    detail !== null && (/[\r\n]/u.test(detail) || detail.length > ASK_OPTION_DETAIL_MAX)
      ? oneBlocker(
          `option ${index + 1}'s detail is not one line of at most ${ASK_OPTION_DETAIL_MAX} characters`,
          "shorten the text after |; put the rest in --detail",
        )
      : [],
  );
  // A shorter form of a banner button would repeat it too.
  const own = options.filter((option) => bannerButton(option) === undefined);
  return fixed ? detailBlockers : [...detailBlockers, ...optionLabelBlockers(own)];
}

function recordAskAndComment(deps: CommandDeps, captain: Captain, draft: AskDraft) {
  return deps.store.transaction(() => {
    const result = recordAsk(deps, captain, draft);
    if (result.isNew && result.task)
      deps.tasks
        .forCaptain(captain.threadId)
        .reserveAskComment(
          "asked",
          result.task,
          result.ask.id,
          askedComment(result.ask, result.replaced),
          `${captain.name} Captain`,
        );
    return result;
  });
}

function findOpenAsk(
  store: CommandDeps["store"],
  captainId: string,
  draft: AskDraft,
  ref: string | null,
  text: string,
) {
  return draft.kind === "ship" && ref !== null && draft.head != null && draft.verdict != null
    ? store.findShipAskForHead(captainId, ref, draft.head, draft.verdict, isAskOn(draft.target))
    : store.findOpenAsk(captainId, draft.kind, ref, text);
}

/** What the user decides on: two asks with the same content are one question. */
type Content = Pick<Ask, "detail" | "options" | "optionDetails" | "steps" | "link" | "browser">;

const sameSteps = (a: Content, b: Content) => JSON.stringify(a.steps) === JSON.stringify(b.steps);
const sameContent = (a: Content, b: Content) =>
  a.detail === b.detail &&
  JSON.stringify(a.options) === JSON.stringify(b.options) &&
  a.options.every((_, i) => (a.optionDetails[i] ?? null) === (b.optionDetails[i] ?? null)) &&
  sameSteps(a, b) &&
  sameAction(a, b);

/** The draft as it would be stored, beside the open ask it asks again. Throws all its blockers. */
export function checkAsk(deps: Pick<CommandDeps, "store">, captain: Captain, draft: AskDraft) {
  const { kind, detail, task: target, steps = null, link = null, browser = null } = draft;
  const text = draft.text.trim();
  const resolved = target === null || "key" in target;
  const task = resolved ? target : null;
  const issueId = task?.id ?? null;
  if (resolved) refuseClosedSince(deps.store, draft, issueId);
  const existing = resolved
    ? findOpenAsk(deps.store, captain.threadId, draft, issueId, text)
    : null;
  const fixed = FIXED_ASK[kind]?.options;
  const action = { link, browser };
  const content: Content = {
    detail: detail instanceof Refusal ? "" : kind === "plan" ? detail : detail.trim(),
    options: fixed ? [...fixed] : draft.options.map((o) => o.trim()),
    optionDetails: fixed ? [] : (draft.optionDetails ?? []),
    steps,
    // A steps ask has no action of its own to keep.
    ...(existing === null || steps !== null ? action : mergeAction(existing, action)),
  };
  // A ship ask is one per head, so it keeps the text it was asked with.
  const unchanged = existing !== null && (kind === "ship" || sameContent(existing, content));
  const blockers = askBlockers({ ...draft, hasTask: target !== null }, unchanged);
  if (!resolved) blockers.push(target);
  if (!unchanged)
    blockers.push(...newAskOptionBlockers(content.options, content.optionDetails, Boolean(fixed)));
  if (blockers.length > 0) throw new Refusal(blockers);
  return { text, task, existing, unchanged, content };
}

/**
 * Refuse to ask what was answered, dismissed or replaced while this command was reading its
 * input, also when a newer question under the same title is open by now: these words are older.
 */
function refuseClosedSince(
  store: Pick<CommandDeps["store"], "ask">,
  { seen = [] }: Pick<AskDraft, "seen">,
  issueId: string | null,
): void {
  for (const id of seen) {
    const ask = store.ask(id);
    if (ask?.answer == null || (ask.issueId ?? null) !== issueId) continue;
    const by = ask.answeredBy === "captain" ? "the Captain" : "the user";
    const did = isReplaced(ask)
      ? `replaced ${id}`
      : ask.dismissedAt === null
        ? `answered ${id} ${JSON.stringify(answerLine(ask.answer).text)}`
        : `dismissed ${id}, which means not now,`;
    refuseWith(
      `${by} ${did} while this command ran, so nothing was asked`,
      `read it with \`bb captain ask show ${id}\`; ask again only for what it leaves open`,
    );
  }
}

/**
 * Store the draft as an ask, unless the open one with its kind, task and text says the same.
 * One that differs is closed as superseded, waking nobody, and the new one takes its place, so
 * a click on a view from before never agrees to words the user has not seen.
 */
function recordAsk(deps: CommandDeps, captain: Captain, draft: AskDraft) {
  const { text, task, existing, unchanged, content } = checkAsk(deps, captain, draft);
  if (existing !== null && unchanged) return { ask: existing, replaced: null, task, isNew: false };
  const { head = null, verdict = null, shipPath = null, shipData = null } = draft;
  const ask = deps.store.openAsk({
    ...content,
    captainId: captain.threadId,
    kind: draft.kind,
    head,
    verdict,
    shipPath,
    shipData,
    askedAt: deps.now(),
    taskKey: task?.key ?? null,
    issueId: task?.id ?? null,
    text,
  });
  if (existing === null) return { ask, replaced: null, task, isNew: true };
  deps.store.answerAsk(existing.id, SUPERSEDED_ANSWER, "captain", deps.now(), { delivered: true });
  deps.store.deferAsk(ask.id, existing);
  if (sameSteps(existing, ask)) deps.store.updateStepProgress(ask.id, () => existing.stepProgress);
  return { ask: askOrRefuse(deps.store, ask.id), replaced: existing, task, isNew: true };
}

/**
 * Open an ask, or return the open one with the same kind, task and text, so a
 * rerun opens nothing twice; one that says something else is replaced (`recordAsk`).
 * A new ask is posted on its task as an `Asked:` comment and sends one push,
 * but none for a question the user put off or has answered by then; the push is
 * retried on a rerun until it is sent.
 * Throws a Refusal with the blockers to opening or rerunning the ask.
 */
export const openAsk = Effect.fnUntraced(function* (
  deps: CommandDeps,
  captain: Captain,
  draft: AskDraft,
) {
  const { ask, replaced, task, isNew } = recordAskAndComment(deps, captain, draft);
  if (isNew) deps.bb.rpc.experimental_invalidate(openedTags(ask, replaced));
  const notes: string[] = [];
  if (task !== null && (isNew || deps.store.hasAskIntent("asked", ask.id))) {
    const warning = yield* captainComment(deps, captain, task.id, askedComment(ask, replaced), {
      kind: "asked",
      askId: ask.id,
    });
    if (warning !== null) notes.push(`warning: ${warning}`);
  }
  // The user can answer it or put it off while the comment or the push is on its way.
  const latest = () => deps.store.ask(ask.id) ?? ask;
  const isClosed = ({ answer }: Ask) => ask.answer === null && answer !== null;
  const told = latest();
  const failed =
    isClosed(told) || isPutOff(told, deps.now()) ? null : yield* pushAsk(deps, captain, ask);
  if (failed !== null) notes.push(`warning: ${failed}`);
  const now = latest();
  const item = askItem(now, isClosed(now) ? askState(now) : isNew ? "open" : "exists");
  if (replaced !== null) item.data = { ...item.data, replaces: replaced.id };
  if (!isClosed(now))
    notes.push(...(isNew ? newAskNotes(deps, now, replaced) : keptNotes(ask, draft)));
  return { item, notes, changed: isNew };
});

/** Send the ask's one push, unless it was sent. Returns why it was not, or null. */
const pushAsk = Effect.fnUntraced(function* (deps: CommandDeps, captain: Captain, ask: Ask) {
  const pushKey = NOTICE.askPush(ask.id);
  if (deps.store.noticeSentAt(pushKey) !== null) return null;
  const warning = yield* call(() =>
    sendPush(deps.bb, {
      title: ask.text,
      body: `${captain.name} Captain${ask.taskKey === null ? "" : ` · ${ask.taskKey}`} · ${ask.kind}`,
      threadId: captain.threadId,
    }),
  );
  if (warning === null) deps.store.markNoticeSent(pushKey, deps.now());
  return warning;
});

/**
 * The reads a new ask refreshes. One that replaces another refreshes the crew read only when
 * that holds something of it: a browser session, or a request bound to a secret step.
 */
function openedTags(ask: Ask, replaced: Ask | null): string[] {
  if (replaced === null) return askTags(ask.captainId, ask);
  const session = ({ steps, browser }: Ask) => JSON.stringify([steps === null, browser]);
  const inCrew =
    session(replaced) !== session(ask) || replaced.stepProgress?.bindings !== undefined;
  return [asksTag(ask.captainId), ...(inCrew ? [crewTag(ask.captainId)] : [])];
}

const isPutOff = ({ snoozedUntil }: Ask, now: number) =>
  snoozedUntil !== null && snoozedUntil > now;

/**
 * Notes on a new ask: the one it replaces, and when the user sees it if they
 * put it off; each secret step that needs a pending `bb secret request`, run
 * from the checkout root of the Captain's thread or the task's crew thread so its
 * `env` path resolves against that checkout; and if the user dismissed the same
 * ask before, say so once.
 */
function newAskNotes(
  deps: Pick<CommandDeps, "store" | "now">,
  ask: Ask,
  replaced: Ask | null,
): string[] {
  const notes: string[] = [];
  if (replaced !== null) {
    const later = isPutOff(ask, deps.now())
      ? `; the user put it off, so they see it at ${new Date(ask.snoozedUntil!).toISOString()}`
      : "";
    notes.push(`note: ${ask.id} open, replaces ${replaced.id}${later}`);
  }
  for (const [index, step] of (ask.steps ?? []).entries())
    if (
      step.action.kind === "secret" &&
      !(ask.stepProgress && stepBinding(ask.stepProgress, index))
    )
      notes.push(
        `next: step ${index + 1} fills a secret request. From the checkout root of this thread or the task's crew thread, run \`bb secret request ${step.action.name} --write-env ${shellWord(step.action.env)} --purpose "<why>"\` in the background (one variable per request), then from that same thread run \`bb captain ask bind ${ask.id} --step ${index + 1}\`; the step stays waiting until it is bound. Check the request's exit status and summary before using ${step.action.name}`,
      );
  const match = ask.kind === "ship" && ask.head !== null ? { head: ask.head } : { text: ask.text };
  const dismissed = deps.store.findDismissedAsk(
    ask.captainId,
    ask.kind,
    ask.issueId ?? ask.taskKey,
    match,
  );
  if (dismissed !== null && dismissed.id !== ask.id)
    notes.push(
      `note: the user dismissed ${dismissed.id}, the same ask, which means not now; ask again only when something changed`,
    );
  return notes;
}

/** A rerun of an open ship ask keeps its text; any other ask that says something else is replaced. */
const keptNotes = (ask: Ask, { kind, detail }: AskDraft): string[] =>
  kind === "ship" && typeof detail === "string" && detail.trim() !== ask.detail
    ? [
        `note: ${ask.id} is already open, so it keeps its text; the new --detail was ignored. To replace it, ask the user to dismiss it, then ask again`,
      ]
    : [];

/** A new ask's `Asked:` comment: its line, its options or steps (never secret values), and its detail. */
function askedComment(ask: Ask, replaced: Ask | null): string {
  const { options } = ask;
  const stepLines = ask.steps
    ?.map(({ title, action }, index) => {
      const what =
        action.kind === "link"
          ? action.url
          : action.kind === "secret"
            ? `secret ${action.name} into ${action.env}`
            : action.kind === "choice"
              ? `choose ${action.options.join(" / ")}`
              : "done";
      return `${index + 1}. ${title} — ${what}`;
    })
    .join("\n");
  return [
    `Asked: ${ask.text} (${ask.id}${replaced === null ? "" : `, replaces ${replaced.id}`})`,
    options.length === 0
      ? null
      : options
          .map((option, i) => {
            const detail = ask.optionDetails[i];
            // A plan ask's answers are the user's call; none is recommended.
            const marker = i === 0 && ask.kind !== "plan" ? " (recommended)" : "";
            return `${i + 1}. ${option}${marker}${detail ? ` — ${detail}` : ""}`;
          })
          .join("\n"),
    stepLines ?? null,
    withoutImages(ask.detail),
  ]
    .filter((part) => part !== null)
    .join("\n\n");
}

/** The reads an ask refreshes when it opens or is answered. */
export function askTags(captainId: string, ask: Ask): string[] {
  const tags = [asksTag(captainId)];
  // A ship ask carries the link the banner's waiting-on-ship row opens, so its
  // active tasks read refreshes too: the verdict refreshed it before the ask existed.
  // Its answer moves that row, and the Overview's, from waiting on ship to merging.
  if (ask.kind === "ship") tags.push(activeTasksTag(captainId), crewTag(captainId));
  // The crew read finds a session the task's crew thread holds for an access ask.
  if (ask.kind === "access" && ask.taskKey !== null) tags.push(crewTag(captainId));
  return tags;
}

/** `text` as one POSIX shell word: bare when it holds only safe characters, else single-quoted. */
export const shellWord = (text: string): string =>
  /^[A-Za-z0-9_./:@%+=,-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;

/** An ask's state as the CLI prints it: `open`, `dismissed` or `answered`. */
export const askState = (ask: Ask): "open" | "dismissed" | "answered" =>
  ask.answer === null ? "open" : ask.dismissedAt === null ? "answered" : "dismissed";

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
      shipRepo: parseStoredShipSummary(ask.shipData, ask.head)?.repo ?? null,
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

/**
 * A task comment that reads as the Captain's: an agent comment from its thread.
 * The write journal keys it by its evidence, so a rerun posts no duplicate.
 */
export const captainComment = Effect.fnUntraced(function* (
  deps: Pick<CommandDeps, "tasks">,
  captain: Captain,
  taskId: string,
  body: string,
  evidence: Evidence,
) {
  return yield* call(() =>
    tasksFor(deps.tasks, captain.threadId).createComment({
      taskId,
      body,
      evidence,
      author: `${captain.name} Captain`,
      threadId: captain.threadId,
    }),
  ).pipe(
    Effect.as(null),
    Effect.catchIf(isTasksError, (error) => Effect.succeed(`comment not posted: ${error.message}`)),
  );
});

/** Sends of an answer before it becomes a health row; the same cap Tasks gives wake lines. */
export const ANSWER_MAX_ATTEMPTS = 6;
/** Wait after the nth failed send; the last delay repeats. */
export const ANSWER_BACKOFF_MS = [1, 2, 5, 15].map((minutes) => minutes * 60_000);

/**
 * The asks whose answer is being sent right now, per store. The CLI, the RPCs
 * and the background check all run in the plugin's one server process, so
 * this tells a send in flight from one that failed. A send stays claimed
 * until it settles. A lost acknowledgement is reconciled before a retry.
 */
const sending = new WeakMap<object, Set<string>>();

/** A send into the Captain has no sender thread, so bb includes its exact
 * input in the Captain's prompt history. Read the queue first to cover a
 * message that drains while we check. A partial history cannot prove absence. */
function alreadySent(bb: CommandDeps["bb"], ask: Ask, text: string): Work<boolean> {
  return Effect.gen(function* () {
    const threadId = ask.captainId;
    const matches = (input: readonly { type: string; text?: string }[]) =>
      input.length === 1 && input[0]?.type === "text" && input[0].text === text;
    const queued = yield* call((signal) =>
      bb.sdk.threads.queuedMessages.list({ threadId, signal }),
    );
    if (queued.some((row) => PENDING_QUEUE_STATES.has(row.state) && matches(row.content)))
      return true;
    const limit = 50;
    const history = yield* call((signal) =>
      bb.sdk.threads.promptHistory({ threadId, limit: String(limit), signal }),
    );
    if (history.some((row) => matches(row.input))) return true;
    if (history.length === limit && !history.some((row) => row.createdAt < (ask.answeredAt ?? 0))) {
      return yield* Effect.fail(
        new Error("The available prompt history does not cover the previous delivery"),
      );
    }
    return false;
  }).pipe(within(10_000));
}

/**
 * Send the Captain one line with the answer, or with its preview and the
 * command that prints it whole when it is long or has several lines. Each send first claims its
 * attempt, so `ask resolve` and the background check never send one attempt
 * twice, and none starts while another send of the same ask is in flight;
 * `answer delivered at` is set only when the send succeeds. The check
 * retries a failed send with backoff until `ANSWER_MAX_ATTEMPTS`; a rerun of
 * `ask resolve` tries again past the cap.
 */
export const deliverAnswer = Effect.fnUntraced(function* (
  deps: Pick<CommandDeps, "bb" | "store" | "files" | "now" | "wakeCheck">,
  ask: Ask & { answer: string },
) {
  if (deps.store.maintenance().enabled)
    return "Captain maintenance is on. Answer saved for delivery after maintenance";
  if (deps.store.isMoving(ask.captainId)) return "Captain is moving; retry";
  const inFlight = sending.get(deps.store) ?? new Set<string>();
  sending.set(deps.store, inFlight);
  const delay =
    ANSWER_BACKOFF_MS[Math.min(ask.deliveryAttempts, ANSWER_BACKOFF_MS.length - 1)] ?? 60_000;
  if (
    inFlight.has(ask.id) ||
    !deps.store.claimAnswerAttempt(ask.id, ask.deliveryAttempts, deps.now() + delay)
  ) {
    return "answer not delivered to the Captain: another send of it is in flight";
  }
  inFlight.add(ask.id);
  // The attempt count decides when an answer turns into a health row.
  const changed = () => deps.bb.rpc.experimental_invalidate([asksTag(ask.captainId)]);
  const base = ask.taskKey === null ? ask.text : `${ask.taskKey} ${ask.text}`;
  const subject = ask.head === null ? base : `${base} @${ask.head}`;
  const send = Effect.gen(function* () {
    // A dismissal is "not now", never an answer; a plan ask's Request changes
    // carries its feedback below the answer line.
    const message =
      ask.dismissedAt !== null
        ? deps.files.read("dismissed", { id: ask.id, subject })
        : ask.feedback === null
          ? answerWake(deps.files, ask.id, ask.answer, subject)
          : deps.files.read("answer-feedback", {
              id: ask.id,
              answer: answerLine(ask.answer).text,
              subject,
              feedback: ask.feedback,
            });
    if (ask.deliveryAttempts === 0 || !(yield* alreadySent(deps.bb, ask, message))) {
      yield* steer(deps.bb, ask.captainId, message, null);
    }
    deps.store.markAnswerDelivered(ask.id, deps.now());
    changed();
    return null;
  }).pipe(
    orFail,
    Effect.catch((error) =>
      Effect.sync(() => {
        changed();
        // The background check owns the retry; wake it in case it is idle.
        deps.wakeCheck();
        return `answer not delivered to the Captain: ${error.message}`;
      }),
    ),
    Effect.ensuring(Effect.sync(() => inFlight.delete(ask.id))),
  );
  return yield* toItsEnd(send);
});

/** The Captain's one-line wake for an answer; `more` points a preview at the whole answer. */
export function answerWake(
  files: CommandDeps["files"],
  id: string,
  answer: string,
  subject: string,
) {
  const { full, text } = answerLine(answer);
  return files.read("answer", {
    id,
    answer: text,
    more: full ? "" : ` (full answer: bb captain ask show ${id})`,
    subject,
  });
}

/** The ask an id such as `A7` names, or a refusal. */
export function askOrRefuse(store: Pick<CommandDeps["store"], "ask">, address: string): Ask {
  const id = address.trim().toLowerCase();
  return store.ask(id) ?? refuseWith(`no ask ${id}`, "bb captain status");
}

/** An ask its Captain asked anew; see `recordAsk`. */
const isReplaced = (ask: Ask) =>
  ask.kind !== "ship" && ask.answeredBy === "captain" && ask.answer === SUPERSEDED_ANSWER;

/** Refuse what a view from before still sends for a replaced ask. */
export function refuseReplaced(ask: Ask): void {
  if (isReplaced(ask))
    refuseWith("The Captain replaced this question with a newer one.", "reload the banner");
}

/**
 * Who answers `ask` from `fromThread`, or a refusal: the user from no thread;
 * the ask's own Captain thread, except for a ship or plan ask's first answer,
 * which is the user's alone; no one else.
 */
function answerer(ask: Ask, fromThread: string | null): Answerer {
  if (fromThread === null) return "user";
  if (fromThread !== ask.captainId)
    refuseWith(
      `${ask.id} is the user's to answer; ${fromThread} is not its Captain`,
      `report the answer you need to its Captain (${ask.captainId})`,
    );
  if (ask.answer === null && (ask.kind === "ship" || ask.kind === "plan"))
    refuseWith(
      ask.kind === "ship"
        ? `${ask.id} is a ship ask; only the user ships a change or asks for changes`
        : `${ask.id} is a plan ask; only the user approves a plan or asks for changes`,
      "leave it in the user's banner",
    );
  return "captain";
}

export type Resolved = { ask: Ask; state: "answered" | "undelivered"; notes: string[] };

function requireAnswered(
  store: Pick<CommandDeps["store"], "ask">,
  id: string,
): Ask & { answer: string } {
  const found = store.ask(id);
  if (found?.answer == null) throw new Error(`${id} lost its answer`);
  return { ...found, answer: found.answer };
}

/** The refusal blocker when an ask already holds a different answer. */
function alreadyAnsweredBlocker(ask: Ask & { answer: string }): Blocker {
  const ship = ask.kind === "ship";
  if (ask.dismissedAt !== null) {
    return {
      reason: `${ask.id} was dismissed by the user: not now`,
      fix: ship
        ? "ask again only when something changed: a new head, or the user asks to ship"
        : "ask again only when something changed, with bb captain ask",
    };
  }
  return {
    reason: `${ask.id} was already answered ${JSON.stringify(answerLine(ask.answer).text)}`,
    fix: ship
      ? `once Review has passed: bb captain verdict ${ask.taskKey ?? "<task>"} review passed --head <sha> --ship`
      : "open a new ask with bb captain ask",
  };
}

/**
 * Feedback rules for a first answer: only a plan or ship ask takes it, and
 * Request changes needs it. A plan ask's answer is one of the fixed three. A
 * rerun keeps the stored feedback, so these hold only while the ask is open.
 */
function feedbackBlockers(ask: Ask, answer: string | null, feedback: string | null): Blocker[] {
  // No answer, or a recorded one, only sends the recorded answer again.
  if (answer === null || ask.answer !== null) return [];
  if (ask.kind !== "plan" && ask.kind !== "ship")
    return feedback === null
      ? []
      : oneBlocker(
          `${ask.id} is a ${ask.kind} ask; only a plan or ship ask takes feedback`,
          "drop --feedback",
        );
  if (ask.kind === "plan" && !isPlanAnswer(answer))
    return oneBlocker(
      `${ask.id} is a plan ask; its answers are ${PLAN_ANSWERS.join(", ")}`,
      '--answer "Approve"',
    );
  const problem = planFeedbackProblem(answer, feedback);
  return problem === null
    ? []
    : oneBlocker(
        problem,
        feedback === null || feedback.trim() === ""
          ? '--answer "Request changes" --feedback "<what to change>"'
          : "drop --feedback, or shorten it",
      );
}

/**
 * Why `answer` cannot be recorded on `ask`, or sent again: null asks for the
 * recorded answer. The recorded answer itself, by id or retyped the same, is
 * only sent again, so an answer recorded under an older rule still delivers.
 */
function resolveBlockers(ask: Ask, captain: Captain | null, answer: string | null): Blocker[] {
  const blockers: Blocker[] = [];
  const check = makeCheck(blockers);
  check(captain === null, `${ask.id}'s Captain is archived`, "nothing to answer");
  // A resend, by id or by the recorded answer retyped (outer whitespace aside).
  const resend =
    ask.answer !== null && (answer === null || trimAnswer(answer) === trimAnswer(ask.answer));
  if (answer === null) {
    check(ask.answer === null, `${ask.id} has no answer to send again`, '--answer "Ship"');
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
  if (ask.answer !== null && !sameShipApproval)
    blockers.push(alreadyAnsweredBlocker({ ...ask, answer: ask.answer }));
  return blockers;
}

/** The answer as recorded. On a ship ask Request changes counts in any capitals, unlike Ship. */
function givenAnswer(ask: Ask, raw: string): string {
  const answer = normalizeAnswer(raw);
  return ask.kind === "ship" && trimAnswer(answer).toLowerCase() === PLAN_CHANGES.toLowerCase()
    ? PLAN_CHANGES
    : answer;
}

function answerBody(ask: Ask, answer: string, feedback: string | null) {
  const { full, text } = answerLine(answer);
  const answered = full ? `Answered: ${text} (${ask.id})` : `Answered (${ask.id}):\n\n${answer}`;
  return feedback === null ? answered : `${answered}\n\n${feedback}`;
}
export const postAnsweredComment = Effect.fnUntraced(function* (
  deps: Pick<CommandDeps, "tasks" | "store">,
  captain: Captain,
  ask: Ask,
  answer: string,
  feedback: string | null,
) {
  if (ask.taskKey === null) return null;
  const tasks = tasksFor(deps.tasks, captain.threadId);
  const { issueId, taskKey } = ask;
  const task = yield* call(() =>
    issueId ? tasks.getTask(issueId) : tasks.getTaskByKey(taskKey),
  ).pipe(Effect.orElseSucceed(() => null));
  if (task === null) return `comment not posted: task ${ask.taskKey} not read`;
  const body = answerBody(ask, answer, feedback);
  if (!deps.store.hasAskIntent("answered", ask.id)) {
    // A drop may have completed while discovery was awaiting Tasks. No await
    // between the ownership check and atomic transfer to the journal.
    if (!deps.store.holdsComment(ask.id)) return null;
    tasks.reserveAskComment("answered", task, ask.id, body, captain.name + " Captain");
  }
  return yield* captainComment(deps, captain, task.id, body, { kind: "answered", askId: ask.id });
});

/**
 * Answer an ask: record the answer and who gave it once, post it on the task,
 * and send it to the Captain. `bb captain ask resolve` and the banner both run
 * this; a rerun with the same answer, or with none (`rawAnswer` null), only
 * retries an undelivered send of the recorded one.
 * `fromThread` is the calling thread, or null for the user (the banner or a
 * terminal). Only the ask's own Captain thread may answer from a thread, and
 * never a ship or plan ask's first answer: Ship and plan approval are the
 * user's alone. Their Request changes takes `feedback`, stored with the
 * answer and sent with it; a rerun sends the stored feedback and ignores a new
 * one. Throws a `Refusal`.
 */
export const resolveAsk = Effect.fnUntraced(function* (
  deps: CommandDeps,
  address: string,
  rawAnswer: string | null,
  fromThread: string | null,
  rawFeedback: string | null = null,
  /** `finish`: the answer is a steps ask's Finish line, the one way an open steps ask is answered. */
  options: { finish?: boolean } = {},
) {
  // The user's shell has no thread, so the ask itself names its Captain.
  const ask = askOrRefuse(deps.store, address);
  deps.store.requireNotArchiving(ask.captainId);
  refuseReplaced(ask);
  const answer = rawAnswer === null ? null : givenAnswer(ask, rawAnswer);
  const feedback = rawFeedback?.trim() || null;
  const by = answerer(ask, fromThread);
  const captain = deps.registry.get(ask.captainId);
  const blockers = [
    ...stepsGateBlockers(ask, options.finish === true),
    ...resolveBlockers(ask, captain, answer),
    ...feedbackBlockers(ask, answer, rawFeedback),
  ];
  if (blockers.length > 0 || captain === null) return yield* Effect.fail(new Refusal(blockers));

  const notes: string[] = [];
  if (
    answer !== null &&
    ask.answer === null &&
    recordAnswer(deps, captain, ask, answer, by, feedback)
  ) {
    deps.ship.evict(ask.id);
    deps.bb.rpc.experimental_invalidate(askTags(ask.captainId, ask));
    if (!deps.store.maintenance().enabled) {
      const warning = yield* postAnsweredComment(deps, captain, ask, answer, feedback);
      if (warning !== null) notes.push(`warning: ${warning}`);
    }
  } else if (feedback !== null && feedback !== ask.feedback) {
    notes.push(
      `note: ${ask.id} was already answered, so it keeps its feedback; the new one was ignored`,
    );
  }
  const answered = requireAnswered(deps.store, ask.id);
  if (ask.answer !== null) yield* retryAnswerComment(deps, captain, ask, notes);
  let state: Resolved["state"] = "answered";
  if (answered.answerDeliveredAt === null) {
    const warning = yield* deliverAnswer(deps, answered);
    if (warning !== null) {
      state = "undelivered";
      notes.push(`warning: ${warning}; rerun this command to retry`);
    }
  }
  return { ask: deps.store.ask(ask.id) ?? answered, state, notes };
});

/**
 * Why an open steps ask takes no typed answer: the user walks its steps and
 * Finish answers it. Lists the steps still to do. A resend of a recorded answer
 * passes, since only a first answer is gated.
 */
function stepsGateBlockers(ask: Ask, finish: boolean): Blocker[] {
  if (ask.steps === null || ask.answer !== null || finish) return [];
  const progress = ask.stepProgress ?? startProgress(ask.steps);
  const open = stepsReport(ask.steps, progress).filter(
    (_, index) => progress.outcomes[index] == null,
  );
  return oneBlocker(
    stepsComplete(ask.steps, progress)
      ? `${ask.id} is a steps ask; the user's Finish answers it`
      : `${ask.id} is a steps ask with ${open.length} step${open.length === 1 ? "" : "s"} not done:\n${open.map((line) => `  ${line}`).join("\n")}`,
    "the user walks the steps in the banner and presses Finish",
  );
}

/** A steps ask the banner may move or finish: open, and holding steps. */
function openStepsAsk(deps: Pick<CommandDeps, "store">, address: string): Ask & { steps: Step[] } {
  const ask = askOrRefuse(deps.store, address);
  refuseReplaced(ask);
  if (ask.steps === null) refuseWith(`${ask.id} has no steps`, "answer it with its options");
  if (ask.answer !== null) refuseWith(`${ask.id} is already answered`, "nothing to do");
  return { ...ask, steps: ask.steps };
}

/**
 * Save the user's move through a steps ask: the step shown, and one step's
 * outcome. A secret step's `sent` is not the user's to mark; the crew read
 * records it once bb shows the bound request submitted. The move is applied
 * to the progress as stored, so a move from another device is never undone.
 * Returns the saved progress.
 */
export function moveSteps(
  deps: Pick<CommandDeps, "store" | "bb">,
  address: string,
  move: StepMove,
): StepProgress {
  const ask = openStepsAsk(deps, address);
  const saved = deps.store.updateStepProgress(ask.id, (current) => {
    const steps = current.steps ?? ask.steps;
    const next = moveProgress(steps, current.stepProgress ?? startProgress(steps), move);
    if (typeof next === "string") refuseWith(next, "reload the banner");
    return next;
  });
  if (saved?.progress == null) refuseWith(`${ask.id} is already answered`, "nothing to do");
  deps.bb.rpc.experimental_invalidate([asksTag(ask.captainId)]);
  return saved.progress;
}

/**
 * Finish a steps ask once every step has an outcome: answer it with the line
 * `stepsAnswer` builds from the stored outcomes, through `resolveAsk`, so the
 * task comment and the Captain's line are an ordinary answer's.
 */
export const finishSteps = Effect.fnUntraced(function* (deps: CommandDeps, address: string) {
  const ask = openStepsAsk(deps, address);
  const progress = ask.stepProgress ?? startProgress(ask.steps);
  const open = ask.steps.findIndex((_, index) => progress.outcomes[index] == null);
  if (open !== -1) return yield* refusal(`step ${open + 1} is not done yet`, "finish it first");
  return yield* resolveAsk(deps, ask.id, stepsAnswer(ask.steps, progress), null, null, {
    finish: true,
  });
});

/**
 * The user dismisses an ask directly from Needs you.
 * close it as "not now", which is never an answer and never Ship approval,
 * and wake its Captain at once. Posts nothing on the task. A failed wake
 * does not undo the Dismiss: it stays undelivered and the background check
 * retries it as it does any answer. Returns the send's warning, or null.
 */
export const dismissAsk = Effect.fnUntraced(function* (
  deps: Pick<CommandDeps, "store" | "bb" | "ship" | "files" | "now" | "wakeCheck">,
  address: string,
) {
  const ask = askOrRefuse(deps.store, address);
  deps.store.requireNotArchiving(ask.captainId);
  refuseReplaced(ask);
  if (ask.answer !== null || !deps.store.dismissAsk(ask.id, deps.now())) {
    const after = deps.store.ask(ask.id) ?? ask;
    return yield* Effect.fail(
      new Refusal([
        after.dismissedAt === null
          ? alreadyAnsweredBlocker({ ...after, answer: after.answer ?? "" })
          : { reason: `${ask.id} is already dismissed`, fix: "nothing to do" },
      ]),
    );
  }
  deps.ship.evict(ask.id);
  deps.bb.rpc.experimental_invalidate(askTags(ask.captainId, ask));
  const dismissed = requireAnswered(deps.store, ask.id);
  const warning = yield* deliverAnswer(deps, dismissed);
  return { ask: deps.store.ask(ask.id) ?? dismissed, warning };
});

function answerScope(deps: CommandDeps, captain: Captain, issueId: string, askId: string) {
  const known = deps.store.answerScopes(captain.threadId, issueId, askId);
  const migrated = deps.store.issueScope(issueId);
  if (migrated) known.push(migrated);
  const candidates = captain.repos.filter(
    (r) =>
      r.linearOrganizationId &&
      r.linearTeamId &&
      known.every(
        (s) => s.organizationId === r.linearOrganizationId && s.teamId === r.linearTeamId,
      ),
  );
  if (candidates.length !== 1) return null;
  const repo = candidates[0]!;
  return { organizationId: repo.linearOrganizationId!, teamId: repo.linearTeamId! };
}

function recordAnswer(
  deps: CommandDeps,
  captain: Captain,
  ask: Ask,
  answer: string,
  by: ReturnType<typeof answerer>,
  feedback: string | null,
) {
  const save = () => deps.store.answerAsk(ask.id, answer, by, deps.now(), { feedback });
  const { issueId, taskKey } = ask;
  if (!issueId || !taskKey) return save();
  return deps.store.transaction(() => {
    if (!save()) return false;
    const scope = answerScope(deps, captain, issueId, ask.id);
    if (scope)
      deps.tasks
        .forCaptain(captain.threadId)
        .reserveAskComment(
          "answered",
          { id: issueId, key: taskKey, ...scope },
          ask.id,
          answerBody(ask, answer, feedback),
          captain.name + " Captain",
        );
    else deps.store.holdComment(ask.id);
    return true;
  });
}

const retryAnswerComment = Effect.fnUntraced(function* (
  deps: CommandDeps,
  captain: Captain,
  ask: Ask,
  notes: string[],
) {
  if (ask.answer === null) return;
  if (
    (deps.store.hasAskIntent("answered", ask.id) || deps.store.holdsComment(ask.id)) &&
    !deps.store.maintenance().enabled
  ) {
    const warning = yield* postAnsweredComment(deps, captain, ask, ask.answer, ask.feedback);
    if (warning !== null) notes.push(`warning: ${warning}`);
    else deps.store.finishComment(ask.id);
  } else if (deps.store.retryComment(ask.id)) {
    deps.wakeCheck();
    notes.push("Task comment queued for retry");
  }
});
