import {
  answerLine,
  answerProblem,
  describeAnswerProblem,
  normalizeAnswer,
  trimAnswer,
} from "../contract/ask-answer.ts";
import type { BrowserSessionRef, ItemLink } from "../contract/link.ts";
import {
  isPlanAnswer,
  PLAN_ANSWERS,
  PLAN_MAX_BYTES,
  planFeedbackProblem,
} from "../contract/plan.ts";
import { DISMISS_WAKE_DELAY_MS } from "../contract/queue.ts";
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
import { TrackerError, type TrackerTask } from "./tracker.ts";
import { clip, displayWidth } from "./width.ts";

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
    const detail = bar === -1 ? "" : option.slice(bar + 1).trim();
    optionDetails.push(detail === "" ? null : detail);
  }
  return { options, optionDetails };
}

/** Each option detail is one line of at most `ASK_OPTION_DETAIL_MAX` characters. */
function optionDetailBlockers(details: readonly (string | null)[]): Blocker[] {
  return details.flatMap((detail, index): Blocker[] => {
    if (detail === null) return [];
    if (/[\r\n]/u.test(detail) || detail.length > ASK_OPTION_DETAIL_MAX) {
      return [
        {
          reason: `option ${index + 1}'s detail is not one line of at most ${ASK_OPTION_DETAIL_MAX} characters`,
          fix: "shorten the text after |; put the rest in --detail",
        },
      ];
    }
    return [];
  });
}

export type AskDraft = {
  kind: AskKind;
  task: TrackerTask | Blocker | null;
  head?: string | null;
  verdict?: ShipVerdict | null;
  shipPath?: ShipPath | null;
  shipData?: string | null;
  text: string;
  detail: string | Refusal;
  /** Bare labels, as `splitOptions` reads them. */
  options: string[];
  /** An access ask's direct link; a rerun with another replaces it. */
  link?: ItemLink | null;
  /** An access ask's browser-automation session; a rerun with another replaces it. */
  browser?: BrowserSessionRef | null;
  /** Aligned with `options`; absent or all null when no option has a detail. */
  optionDetails?: (string | null)[];
  /** A steps ask's steps, parsed from `--steps-file`; it takes no options or link of its own. */
  steps?: Step[] | null;
};

/** Draft blockers other than the new ask's column limit and task lookup. */
export function askBlockers(
  draft: Omit<AskDraft, "task"> & { hasTask: boolean },
  storedOptions?: readonly string[],
): Blocker[] {
  const blockers: Blocker[] = [];
  const text = draft.text.trim();
  if (text === "" || text.length > ASK_TEXT_MAX || /[\r\n]/u.test(text)) {
    blockers.push({
      reason: `an ask is one imperative line of 1 to ${ASK_TEXT_MAX} characters (this is ${text.length})`,
      fix: 'shorten it, such as "Pick the Unity account for cloud crew"; put the rest in --detail',
    });
  }
  if (draft.detail instanceof Refusal) {
    blockers.push(...draft.detail.blockers);
  } else if (draft.kind === "plan") {
    blockers.push(...planBlockers(draft.detail));
  } else if (draft.detail.trim() === "") {
    blockers.push({
      reason: "an ask needs detail: what is blocked and why you recommend the first option",
      fix: "pass --detail <text> or --detail-file <path>",
    });
  }
  if (
    (draft.kind === "decision" || draft.kind === "ship" || draft.kind === "plan") &&
    !draft.hasTask
  ) {
    blockers.push({ reason: `a ${draft.kind} ask needs its task`, fix: "pass --task <key>" });
  }
  const options = draft.options.map((option) => option.trim());
  if (draft.steps != null) {
    blockers.push(...stepsDraftBlockers(draft));
    return blockers;
  }
  blockers.push(...optionListBlockers(draft.kind, options, storedOptions));
  return blockers;
}

/**
 * A plan ask's plan: Markdown, not blank, at most `PLAN_MAX_BYTES` as given.
 * The plan is stored as written, since its leading spaces can be Markdown
 * (an indented code block); trimming only tests that it is not blank.
 */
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
  if (bytes > PLAN_MAX_BYTES) {
    return [
      {
        reason: `the plan is ${bytes} bytes; a plan ask's plan is at most ${PLAN_MAX_BYTES}`,
        fix: "shorten the plan; link longer notes from a Drive file",
      },
    ];
  }
  return [];
}

/** Why a kind whose answers are fixed takes no `--option`. */
const FIXED_ANSWERS_REASON: Partial<Record<AskKind, string>> = {
  ship: "a ship ask's options are always Ship and Hold",
  plan: `a plan ask's answers are always ${PLAN_ANSWERS.join(", ")}`,
};

/** A steps ask is an access ask whose steps carry every button: no options, link or session. */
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

/** The list and answer field rules for a draft's trimmed options. */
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
  if (kind === "decision" && options.length < 2) {
    blockers.push({
      reason: "a decision ask needs two or more options, the recommended one first",
      fix: "pass --option <recommended> --option <other>",
    });
  }
  if (options.length === 1 && kind !== "decision") {
    blockers.push({
      reason: "one option is no choice",
      fix: "pass two or more --option values, or none",
    });
  }
  if (options.length > OPTIONS_MAX) {
    blockers.push({
      reason: `an ask takes at most ${OPTIONS_MAX} options`,
      fix: "keep the options that matter",
    });
  }
  if (options.some((option) => option === "")) {
    blockers.push({ reason: "an option is empty", fix: "drop the empty --option" });
  }
  const checkLabels = storedOptions === undefined || !sameOptions(storedOptions, options);
  for (const option of checkLabels ? options.slice(0, OPTIONS_MAX) : []) {
    if (/[\r\n]/u.test(option)) {
      blockers.push({
        reason: `option ${echo(option)} spans lines; an option is one line`,
        fix: "put it on one line; move the detail into --detail-file",
      });
    } else if (option.length > ASK_OPTION_UNITS) {
      blockers.push({
        reason: `option ${echo(option)} is ${option.length} UTF-16 units; an option is at most ${ASK_OPTION_UNITS}`,
        fix: "shorten it; move the detail into --detail-file",
      });
    }
  }
  if (new Set(options.map((option) => option.toLowerCase())).size !== options.length) {
    blockers.push({ reason: "two options are the same", fix: "drop the duplicate --option" });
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

/** A full commit id, the only head a ship ask may name. */
export const FULL_SHA = /^[0-9a-f]{40}$/u;

/** The answer that closes a ship ask a newer head replaced; it is never delivered. */
export const SUPERSEDED = SUPERSEDED_ANSWER;

/**
 * Close the task's open ship asks that no longer match its review verdict:
 * every one when the verdict is not ship-ready, else each that names another
 * head or another review verdict (`passed` vs `skipped`). A Ship on such an
 * ask would cover commits or a review state no longer current. The review field
 * is the task's, so this covers every Captain's asks on it, not only the
 * recording Captain's. Each is atomically answered `Superseded` only while
 * still unanswered, or dismissed with its undo window open (so Undo cannot
 * bring back a stale ship ask), and the task gets a comment only if the row
 * changed.
 * Another Captain's ask is sent its answer as a resolved ask is, so that
 * Captain stops waiting on a Ship; the background check retries a failed send.
 * The recording Captain gets no send.
 */
function shouldKeepShipAsk(
  ask: Ask,
  keepVerdict: ShipVerdict | null,
  head: string | null,
): boolean {
  return keepVerdict !== null && ask.head === head && ask.verdict === keepVerdict;
}

async function supersedeOneShipAsk(
  deps: CommandDeps,
  captain: Captain,
  taskId: string,
  ask: Ask,
  recorded: string,
): Promise<{ superseded: boolean; notes: string[] }> {
  const own = ask.captainId === captain.threadId;
  if (!deps.store.supersedeAsk(ask.id, deps.now(), own)) {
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
    `${SUPERSEDED}: ${ask.id}${whose} does not match the recorded ${recorded}; a Ship on it grants nothing.`,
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

export async function supersedeShipAsks(
  deps: CommandDeps,
  captain: Captain,
  task: TrackerTask,
  verdict: { value: string; head: string | null },
): Promise<string[]> {
  const notes: string[] = [];
  const head = verdict.head?.toLowerCase() ?? null;
  const keepVerdict = isShipVerdict(verdict.value) && head !== null ? verdict.value : null;
  const recorded = `review ${verdict.value}${head === null ? "" : ` at ${head}`}`;
  const stale = deps.store
    .supersedableShipAsks(task.key)
    .filter((ask) => !shouldKeepShipAsk(ask, keepVerdict, head));
  const owners = new Set<string>();
  for (const ask of stale) {
    const result = await supersedeOneShipAsk(deps, captain, task.id, ask, recorded);
    if (!result.superseded) continue;
    owners.add(ask.captainId);
    notes.push(...result.notes);
  }
  if (owners.size > 0) {
    deps.bb.rpc.experimental_invalidate([...owners].map(asksTag));
  }
  return notes;
}

/** Supersede every open ship ask on a task closed as `status`: there is nothing left to ship. */
export async function supersedeShipAsksOnClose(
  deps: CommandDeps,
  captain: Captain,
  task: TrackerTask,
  status: string,
): Promise<string[]> {
  const notes: string[] = [];
  const owners = new Set<string>();
  for (const ask of deps.store.supersedableShipAsks(task.key)) {
    const result = await supersedeOneShipAsk(deps, captain, task.id, ask, `status ${status}`);
    if (!result.superseded) continue;
    owners.add(ask.captainId);
    notes.push(...result.notes);
  }
  if (owners.size > 0) deps.bb.rpc.experimental_invalidate([...owners].map(asksTag));
  return notes;
}

function findMatchingExistingAsk(
  deps: CommandDeps,
  captainId: string,
  draft: AskDraft,
  taskKey: string | null,
  text: string,
): Ask | null {
  if (draft.kind === "ship" && taskKey !== null && draft.head != null && draft.verdict != null) {
    return deps.store.findShipAskForHead(captainId, taskKey, draft.head, draft.verdict);
  }
  return deps.store.findOpenAsk(captainId, draft.kind, taskKey, text);
}

/** The answers a kind always has, or null for a kind whose Captain lists them. */
function fixedOptions(kind: AskKind): string[] | null {
  if (kind === "ship") return [...SHIP_OPTIONS];
  if (kind === "plan") return [...PLAN_ANSWERS];
  return null;
}

/** Validate against the open/approved match and record a new ask in the same synchronous step. */
function recordAsk(deps: CommandDeps, captain: Captain, draft: AskDraft) {
  const text = draft.text.trim();
  const target = draft.task;
  const resolved = target === null || "key" in target;
  const task = resolved ? target : null;
  const taskKey = task?.key ?? null;
  const fixed = fixedOptions(draft.kind);
  const options = fixed ?? draft.options.map((o) => o.trim());
  const optionDetails = fixed === null ? (draft.optionDetails ?? []) : [];
  const existing = resolved
    ? findMatchingExistingAsk(deps, captain.threadId, draft, taskKey, text)
    : null;
  const blockers = askBlockers({ ...draft, hasTask: target !== null }, existing?.options);
  if (existing === null) blockers.push(...optionDetailBlockers(optionDetails));
  if (!resolved) blockers.push(target);
  if (existing === null && fixed === null) blockers.push(...optionLabelBlockers(options));
  if (blockers.length > 0 || draft.detail instanceof Refusal) throw new Refusal(blockers);
  const ask =
    existing ??
    insertAsk(
      deps,
      captain,
      { ...draft, detail: draft.detail },
      { taskKey, text, options, optionDetails },
    );
  return { ask, existing, task, options };
}

/** Store a new ask from a draft that passed every check. */
function insertAsk(
  deps: CommandDeps,
  captain: Captain,
  draft: AskDraft & { detail: string },
  fields: {
    taskKey: string | null;
    text: string;
    options: string[];
    optionDetails: (string | null)[];
  },
): Ask {
  return deps.store.openAsk({
    captainId: captain.threadId,
    kind: draft.kind,
    head: draft.head ?? null,
    verdict: draft.verdict ?? null,
    shipPath: draft.shipPath ?? null,
    shipData: draft.shipData ?? null,
    // A plan keeps its Markdown exactly; other details drop outer blank space.
    detail: draft.kind === "plan" ? draft.detail : draft.detail.trim(),
    askedAt: deps.now(),
    link: draft.link ?? null,
    browser: draft.browser ?? null,
    steps: draft.steps ?? null,
    ...fields,
  });
}

/**
 * Open an ask, or return the open one with the same kind, task and text, so a
 * rerun opens nothing twice. A new ask is posted on its task as an `Asked:`
 * comment and sends one push; the push is retried on a rerun until it is sent.
 * Throws a Refusal with the blockers to opening or rerunning the ask.
 */
export async function openAsk(
  deps: CommandDeps,
  captain: Captain,
  draft: AskDraft,
): Promise<{ item: Item; notes: string[] }> {
  const recorded = recordAsk(deps, captain, draft);
  const { existing, task, options } = recorded;
  const ask = refreshAction(deps, recorded.ask, existing, draft);
  const { text, taskKey } = ask;
  const notes: string[] = [];
  if (existing === null && task !== null) {
    const body = askedComment(ask, options);
    const warning = await captainComment(deps, captain, task.id, body);
    if (warning !== null) notes.push(`warning: ${warning}`);
  }
  if (existing === null) deps.bb.rpc.experimental_invalidate(newAskTags(captain.threadId, ask));
  const pushKey = NOTICE.askPush(ask.id);
  if (deps.store.noticeSentAt(pushKey) === null) {
    const warning = await sendPush(deps.bb, {
      title: text,
      body: `${captain.name} Captain${taskKey === null ? "" : ` · ${taskKey}`} · ${ask.kind}`,
      threadId: captain.threadId,
    });
    if (warning === null) deps.store.markNoticeSent(pushKey, deps.now());
    else notes.push(`warning: ${warning}`);
  }
  notes.push(...ignoredOptions(existing, options), ...stepsNotes(ask, existing, draft));
  if (existing === null) notes.push(...dismissedBefore(deps, ask));
  if (existing !== null && existing.kind === "plan" && typeof draft.detail === "string") {
    if (draft.detail !== existing.detail) {
      notes.push(
        `note: ${existing.id} is already open, so it keeps its plan; the new plan file was ignored`,
      );
    }
  }
  return { item: askItem(ask, existing === null ? "open" : "exists"), notes };
}

/** A new ask that repeats one the user dismissed: say so, once, on the ask's output. */
function dismissedBefore(deps: Pick<CommandDeps, "store">, ask: Ask): string[] {
  const match = ask.kind === "ship" && ask.head !== null ? { head: ask.head } : { text: ask.text };
  const dismissed = deps.store.findDismissedAsk(ask.captainId, ask.kind, ask.taskKey, match);
  if (dismissed === null || dismissed.id === ask.id) return [];
  return [
    `note: the user dismissed ${dismissed.id}, the same ask, which means not now; ask again only when something changed`,
  ];
}

/** A new ask's `Asked:` comment: its line, its options or steps, and its detail. */
function askedComment(ask: Ask, options: readonly string[]): string {
  return [
    `Asked: ${ask.text} (${ask.id})`,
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
    ask.steps === null ? null : stepsComment(ask.steps),
    ask.detail,
  ]
    .filter((part) => part !== null)
    .join("\n\n");
}

/**
 * Notes for a steps ask: a rerun keeps its first steps, and a new one's
 * secret steps each need a pending `bb secret request` to fill.
 */
function stepsNotes(ask: Ask, existing: Ask | null, draft: AskDraft): string[] {
  if (existing === null) return secretStepNotes(ask);
  if (draft.steps == null || JSON.stringify(existing.steps) === JSON.stringify(draft.steps)) {
    return [];
  }
  return [
    `note: ${existing.id} is already open, so it keeps its steps; open a new ask to change them`,
  ];
}

/** A steps ask's steps on its `Asked:` comment: each title and what it asks for, never a value. */
function stepsComment(steps: readonly Step[]): string {
  return steps
    .map((step, index) => {
      const { action } = step;
      const what =
        action.kind === "link"
          ? action.url
          : action.kind === "secret"
            ? `secret ${action.name} into ${action.env}`
            : action.kind === "choice"
              ? `choose ${action.options.join(" / ")}`
              : "done";
      return `${index + 1}. ${step.title} — ${what}`;
    })
    .join("\n");
}

/** The reads a new ask refreshes. */
function newAskTags(captainId: string, ask: Ask): string[] {
  const tags = [asksTag(captainId)];
  // A ship ask carries the link the banner's waiting-on-ship row opens, so its
  // active tasks read refreshes too: the verdict refreshed it before the ask existed.
  if (ask.kind === "ship") tags.push(activeTasksTag(captainId));
  // The crew read finds a session the task's crew thread holds for an access ask.
  if (ask.kind === "access" && ask.taskKey !== null) tags.push(crewTag(captainId));
  return tags;
}

/** A rerun of an open ask takes each half of the action it names; see `mergeAction`. */
function refreshAction(deps: CommandDeps, ask: Ask, existing: Ask | null, draft: AskDraft): Ask {
  if (existing === null) return ask;
  const action = mergeAction(ask, draft);
  if (sameAction(ask, action)) return ask;
  deps.store.setAskAction(ask.id, action);
  deps.bb.rpc.experimental_invalidate([asksTag(ask.captainId)]);
  return { ...ask, ...action };
}

/** A rerun of an open ask keeps its stored options; say so when it gave different ones. */
function ignoredOptions(existing: Ask | null, options: readonly string[]): string[] {
  if (existing === null || options.length === 0 || existing.kind === "plan") return [];
  return sameOptions(existing.options, options)
    ? []
    : [
        `note: ${existing.id} is already open, so it keeps its options; the new --option values were ignored`,
      ];
}

function sameOptions(stored: readonly string[], supplied: readonly string[]): boolean {
  return stored.length === supplied.length && stored.every((option, i) => option === supplied[i]);
}

/** `text` as one POSIX shell word: bare when it holds only safe characters, else single-quoted. */
export function shellWord(text: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

/**
 * What a new steps ask still needs: each secret step fills a pending
 * `bb secret request` for its one variable, run from the checkout root of
 * the Captain's thread or the task's crew thread, so the file the request
 * names is the step's `env` resolved against that checkout.
 */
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
    await deps.tracker.createComment({
      taskId,
      body,
      author: `${captain.name} Captain`,
      threadId: captain.threadId,
    });
    return null;
  } catch (error) {
    if (!(error instanceof TrackerError)) throw error;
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
  const posted = await deps.tracker
    .listComments(taskId)
    .then((comments) => comments.some((c) => c.body === body && c.authorName === author))
    .catch(() => false);
  if (posted) return null;
  const warning = await captainComment(deps, captain, taskId, body);
  return warning === null ? null : `warning: ${warning}`;
}

/** Sends of an answer before it becomes a health row; the same cap Tasks gives wake lines. */
export const ANSWER_MAX_ATTEMPTS = 6;
/** Wait after the nth failed send; the last delay repeats. */
export const ANSWER_BACKOFF_MS = [1, 2, 5, 15].map((minutes) => minutes * 60_000);

function retryDelayMs(attempt: number): number {
  return ANSWER_BACKOFF_MS[Math.min(attempt, ANSWER_BACKOFF_MS.length) - 1] ?? 60_000;
}

/**
 * Send the Captain one line with the answer, or with its preview and the
 * command that prints it whole when it is long or has several lines. Each send first claims its
 * attempt, so `ask resolve` and the background check never send one attempt
 * twice; `answer delivered at` is set only when the send succeeds. The check
 * retries a failed send with backoff until `ANSWER_MAX_ATTEMPTS`; a rerun of
 * `ask resolve` tries again past the cap.
 */
export async function deliverAnswer(
  deps: Pick<CommandDeps, "bb" | "store" | "files" | "now" | "wakeCheck">,
  ask: Ask & { answer: string },
): Promise<string | null> {
  const attempt = ask.deliveryAttempts + 1;
  if (
    !deps.store.claimAnswerAttempt(ask.id, ask.deliveryAttempts, deps.now() + retryDelayMs(attempt))
  ) {
    return "answer not delivered to the Captain: another send of it is in flight";
  }
  // The attempt count decides when an answer turns into a health row.
  const changed = () => deps.bb.rpc.experimental_invalidate([asksTag(ask.captainId)]);
  const base = ask.taskKey === null ? ask.text : `${ask.taskKey} ${ask.text}`;
  const subject = ask.head === null ? base : `${base} @${ask.head}`;
  try {
    // A dismissal is "not now", never an answer; a plan ask's Request changes
    // carries its feedback below the answer line.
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
    // The background check owns the retry; wake it in case it is idle.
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
  if (ask === null) throw new Refusal([{ reason: `no ask ${id}`, fix: "bb captain status" }]);
  return ask;
}

/**
 * Who answers `ask` from `fromThread`, or a refusal: the user from no thread;
 * the ask's own Captain thread, except for a ship or plan ask's first answer,
 * which is the user's alone; no one else.
 */
function answerer(ask: Ask, fromThread: string | null): Answerer {
  if (fromThread === null) return "user";
  if (fromThread !== ask.captainId) {
    throw new Refusal([
      {
        reason: `${ask.id} is the user's to answer; ${fromThread} is not its Captain`,
        fix: `report the answer you need to its Captain (${ask.captainId})`,
      },
    ]);
  }
  if (ask.kind === "ship" && ask.answer === null) {
    throw new Refusal([
      {
        reason: `${ask.id} is a ship ask; only the user answers Ship or Hold`,
        fix: "leave it in the user's banner",
      },
    ]);
  }
  if (ask.kind === "plan" && ask.answer === null) {
    throw new Refusal([
      {
        reason: `${ask.id} is a plan ask; only the user approves a plan or asks for changes`,
        fix: "leave it in the user's banner",
      },
    ]);
  }
  return "captain";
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

/**
 * Feedback rules for a first answer: only a plan ask takes it, its answer is
 * one of the fixed three, and Request changes needs it. A rerun keeps the
 * stored feedback, so these hold only while the ask is open.
 */
function feedbackBlockers(ask: Ask, answer: string | null, feedback: string | null): Blocker[] {
  // No answer, or a recorded one, only sends the recorded answer again.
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
  if (problem === null) return [];
  return [
    {
      reason: problem,
      fix:
        feedback === null || feedback.trim() === ""
          ? '--answer "Request changes" --feedback "<what to change>"'
          : "drop --feedback, or shorten it",
    },
  ];
}

/**
 * Whether a dismissed ask's wake still waits out the undo window: no send
 * has started and it is not due yet. Sending it now would beat an Undo.
 */
function inUndoWindow(ask: Ask, now: number): boolean {
  return ask.dismissedAt !== null && ask.deliveryAttempts === 0 && (ask.nextDeliveryAt ?? 0) > now;
}

/**
 * Why `answer` cannot be recorded on `ask`, or sent again: null asks for the
 * recorded answer. The recorded answer itself, by id or retyped the same, is
 * only sent again, so an answer recorded under an older rule still delivers.
 */
function resolveBlockers(
  ask: Ask,
  captain: Captain | null,
  answer: string | null,
  now: number,
): Blocker[] {
  const blockers: Blocker[] = [];
  if (captain === null) {
    blockers.push({ reason: `${ask.id}'s Captain is archived`, fix: "nothing to answer" });
  }
  // A resend, by id or by the recorded answer retyped (outer whitespace aside).
  const resend =
    ask.answer !== null && (answer === null || trimAnswer(answer) === trimAnswer(ask.answer));
  if (resend && inUndoWindow(ask, now)) {
    blockers.push({
      reason: `${ask.id} was just dismissed; the Captain hears of it once Undo has expired`,
      fix: "nothing to do",
    });
    return blockers;
  }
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
  const task = await deps.tracker.getTaskByKey(ask.taskKey).catch(() => null);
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

/**
 * Answer an ask: record the answer and who gave it once, post it on the task,
 * and send it to the Captain. `bb captain ask resolve` and the banner both run
 * this; a rerun with the same answer, or with none (`rawAnswer` null), only
 * retries an undelivered send of the recorded one.
 * `fromThread` is the calling thread, or null for the user (the banner or a
 * terminal). Only the ask's own Captain thread may answer from a thread, and
 * never a ship or plan ask's first answer: Ship and plan approval are the
 * user's alone. A plan ask's Request changes takes `feedback`, stored with the
 * answer and sent with it; a rerun sends the stored feedback and ignores a new
 * one. Throws a `Refusal`.
 */
export async function resolveAsk(
  deps: CommandDeps,
  address: string,
  rawAnswer: string | null,
  fromThread: string | null,
  rawFeedback: string | null = null,
  /** `finish`: the answer is a steps ask's Finish line, the one way an open steps ask is answered. */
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
    ...resolveBlockers(ask, captain, answer, deps.now()),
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
  const answered = deps.store.ask(ask.id);
  if (answered === null || answered.answer === null) throw new Error(`${ask.id} lost its answer`);
  let state: Resolved["state"] = "answered";
  if (answered.answerDeliveredAt === null) {
    const warning = await deliverAnswer(deps, { ...answered, answer: answered.answer });
    if (warning !== null) {
      state = "undelivered";
      notes.push(`warning: ${warning}; rerun this command to retry`);
    }
  }
  return { ask: deps.store.ask(ask.id) ?? answered, state, notes };
}

/**
 * Why an open steps ask takes no typed answer: the user walks its steps and
 * Finish answers it. Lists the steps still to do.
 */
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

/**
 * Why an open steps ask cannot take this answer: only its Finish line answers
 * it. A resend of a recorded answer passes, since only a first answer is gated.
 */
function stepsGate(ask: Ask, finish: boolean): Blocker[] {
  return ask.steps !== null && ask.answer === null && !finish ? stepsOpenBlockers(ask) : [];
}

/** A steps ask the banner may move or finish: open, and holding steps. */
function openStepsAsk(deps: Pick<CommandDeps, "store">, address: string): Ask & { steps: Step[] } {
  const ask = askOrRefuse(deps.store, address);
  if (ask.steps === null) {
    throw new Refusal([{ reason: `${ask.id} has no steps`, fix: "answer it with its options" }]);
  }
  if (ask.answer !== null) {
    throw new Refusal([{ reason: `${ask.id} is already answered`, fix: "nothing to do" }]);
  }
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
    if (typeof next === "string") throw new Refusal([{ reason: next, fix: "reload the banner" }]);
    return next;
  });
  if (saved === null || saved.progress === null) {
    throw new Refusal([{ reason: `${ask.id} is already answered`, fix: "nothing to do" }]);
  }
  deps.bb.rpc.experimental_invalidate([asksTag(ask.captainId)]);
  return saved.progress;
}

/**
 * Finish a steps ask once every step has an outcome: answer it with the line
 * `stepsAnswer` builds from the stored outcomes, through `resolveAsk`, so the
 * task comment and the Captain's line are an ordinary answer's.
 */
export async function finishSteps(deps: CommandDeps, address: string): Promise<Resolved> {
  const ask = openStepsAsk(deps, address);
  const progress = ask.stepProgress ?? startProgress(ask.steps);
  const open = ask.steps.findIndex((_, index) => progress.outcomes[index] == null);
  if (open !== -1) {
    throw new Refusal([{ reason: `step ${open + 1} is not done yet`, fix: "finish it first" }]);
  }
  return resolveAsk(deps, ask.id, stepsAnswer(ask.steps, progress), null, null, {
    finish: true,
  });
}

/**
 * The user's Dismiss on an ask: close it as "not now", which is never an
 * answer and never Ship approval. Posts nothing and wakes no one yet: the
 * Captain's wake is due once the banner's undo window has passed, through
 * `sendDismissWake` or the background check, so an Undo leaves no trace.
 */
export function dismissAsk(
  deps: Pick<CommandDeps, "store" | "bb" | "ship" | "now">,
  address: string,
): Ask {
  const ask = askOrRefuse(deps.store, address);
  const at = deps.now();
  if (ask.answer !== null || !deps.store.dismissAsk(ask.id, at, at + DISMISS_WAKE_DELAY_MS)) {
    const after = deps.store.ask(ask.id) ?? ask;
    throw new Refusal([
      after.dismissedAt === null
        ? alreadyAnsweredBlocker({ ...after, answer: after.answer ?? "" })
        : { reason: `${ask.id} is already dismissed`, fix: "nothing to do" },
    ]);
  }
  deps.ship.evict(ask.id);
  deps.bb.rpc.experimental_invalidate(newAskTags(ask.captainId, ask));
  return deps.store.ask(ask.id) ?? ask;
}

/**
 * Undo a Dismiss: the ask opens again exactly as it was. Refused once a
 * send of its wake has started, so the Captain never hears of a dismissal
 * the user took back, nor misses one it was told of.
 */
export function undismissAsk(
  deps: Pick<CommandDeps, "store" | "bb" | "now">,
  address: string,
): Ask {
  const ask = askOrRefuse(deps.store, address);
  if (!deps.store.undismissAsk(ask.id)) {
    const after = deps.store.ask(ask.id) ?? ask;
    throw new Refusal([
      after.dismissedAt === null
        ? { reason: `${ask.id} is not dismissed`, fix: "nothing to undo" }
        : { reason: `the Captain already heard ${ask.id} was dismissed`, fix: "ask it again" },
    ]);
  }
  deps.bb.rpc.experimental_invalidate(newAskTags(ask.captainId, ask));
  return deps.store.ask(ask.id) ?? ask;
}

/**
 * Send a dismissed ask's wake once its undo window has passed, unless it was
 * undone, dismissed again more recently (that Dismiss's own timer sends), or
 * a send already started. The background check sends it too,
 * should this process stop first; the attempt claim keeps them to one send.
 */
export async function sendDismissWake(
  deps: Pick<CommandDeps, "bb" | "store" | "files" | "now" | "wakeCheck">,
  askId: string,
): Promise<string | null> {
  const ask = deps.store.ask(askId);
  if (ask === null || ask.answer === null || ask.dismissedAt === null) return null;
  // A timer from a Dismiss that was undone and made again is early: the newer one sends.
  if (ask.answerDeliveredAt !== null || ask.deliveryAttempts > 0 || inUndoWindow(ask, deps.now())) {
    return null;
  }
  return deliverAnswer(deps, { ...ask, answer: ask.answer });
}
