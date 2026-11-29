import { cliCommand } from "@get-bb/plugin-sdk";
import {
  ASK_TEXT_MAX,
  captainComment,
  FULL_SHA,
  openAsk,
  shipBlockers,
  supersedeShipAsks,
} from "../asks.ts";
import { actingFor } from "../caller.ts";
import { resolveTask, tasksOrRefuse } from "../crew.ts";
import { guard, Refusal, render, type Blocker, type Item } from "../output.ts";
import type { Captain } from "../registry.ts";
import {
  isShipVerdict,
  parseVerdictField,
  SHIP_READY_REVIEWS,
  VERDICT_FIELDS,
  type VerdictField,
} from "../roles.ts";
import type { ShipPrepared } from "../ship-data.ts";
import type { Ask } from "../store.ts";
import { TrackerError, type TrackerTask } from "../tracker.ts";
import { CAPTAIN_OPTION, JSON_OPTION, type CommandDeps } from "./deps.ts";

/** Statuses a ship-ready review moves to `in_review`; later ones are left alone. */
const BEFORE_REVIEW: ReadonlySet<string> = new Set(["backlog", "todo", "in_progress"]);

function validateVerdictArgs(input: {
  taskArg: string;
  role: string;
  rawValue: string;
  value: string;
  field: VerdictField | null;
  reason: string | null;
  rawHead: string | null;
  head: string | null;
  ship: boolean;
}): Blocker[] {
  const blockers: Blocker[] = [];
  if (input.field === null) {
    blockers.push({
      reason: `${JSON.stringify(input.role)} records no verdict`,
      fix: "pass review or triage",
    });
  } else if (!(VERDICT_FIELDS[input.field] as readonly string[]).includes(input.value)) {
    blockers.push({
      reason: `${JSON.stringify(input.rawValue)} is not a ${input.field} verdict`,
      fix: `pass one of ${VERDICT_FIELDS[input.field].join(", ")}`,
    });
  }
  if (input.value === "skipped" && input.reason === null) {
    blockers.push({
      reason: "a skipped verdict needs its reason",
      fix: `bb captain verdict ${input.taskArg} ${input.role} skipped --reason "<why>"`,
    });
  }
  if (input.ship && input.field !== null && input.field !== "review") {
    blockers.push({ reason: "--ship follows a review verdict", fix: "drop --ship" });
  }
  if (
    input.ship &&
    input.field === "review" &&
    (input.head === null || !FULL_SHA.test(input.head))
  ) {
    blockers.push({
      reason:
        input.head === null
          ? "--ship needs the head the review judged"
          : `--ship needs the full 40-character head, not ${JSON.stringify(input.rawHead)}`,
      fix: "pass --head <sha> with the full sha from the report, as git rev-parse HEAD prints it",
    });
  }
  return blockers;
}

async function moveToInReview(
  deps: CommandDeps,
  task: TrackerTask,
  author: string,
): Promise<string | null> {
  if (!BEFORE_REVIEW.has(task.status)) return null;
  try {
    await deps.tracker.updateTaskStatus({
      taskId: task.id,
      status: "in_review",
      authorName: author,
    });
    return null;
  } catch (error) {
    if (!(error instanceof TrackerError)) throw error;
    return `warning: ${task.key} not moved to in_review: ${error.message}`;
  }
}

async function postReasonOnce(
  deps: CommandDeps,
  captain: Captain,
  task: TrackerTask,
  body: string,
): Promise<string | null> {
  const author = `${captain.name} Captain`;
  const posted = await deps.tracker
    .listComments(task.id)
    .then((comments) => comments.some((c) => c.body === body && c.authorName === author))
    .catch(() => false);
  if (posted) return null;
  const warning = await captainComment(deps, captain, task.id, body);
  return warning === null ? null : `warning: ${warning}`;
}

async function prepareShipAsk(
  deps: CommandDeps,
  captain: Captain,
  task: TrackerTask,
  head: string,
  verdict: "passed" | "skipped",
  reason: string | null,
): Promise<{ existing: Ask | null; prepared: Extract<ShipPrepared, { ok: true }> | null }> {
  const existing = deps.store.findShipAskForHead(captain.threadId, task.key, head, verdict);
  if (existing !== null) return { existing, prepared: null };
  const prepared = await deps.ship.prepare(deps, captain, { task, head, verdict, reason });
  if (!prepared.ok) throw new Refusal(prepared.blockers);
  return { existing: null, prepared };
}

async function applyVerdict(
  deps: CommandDeps,
  captain: Captain,
  task: TrackerTask,
  args: {
    field: VerdictField;
    value: string;
    head: string | null;
    reason: string | null;
    shipPlan: Awaited<ReturnType<typeof prepareShipAsk>> | null;
  },
): Promise<{ items: Item[]; notes: string[] }> {
  const { field, value, head, reason, shipPlan } = args;
  await tasksOrRefuse(() => deps.fields.ensure());
  const stored = await tasksOrRefuse(() =>
    deps.tracker.setField({ taskId: task.id, key: field, value, head }),
  );
  // Captain's copy holds the tuple exactly as Tasks stored it, written time included.
  if (stored === null) deps.store.clearVerdict(task.id, field);
  else {
    deps.store.putVerdict(
      {
        taskId: task.id,
        taskKey: task.key,
        field,
        value: stored.value,
        head: stored.head,
        writtenAt: stored.writtenAt,
      },
      deps.now(),
    );
  }
  const notes: string[] = [];
  if (field === "review" && SHIP_READY_REVIEWS.has(value)) {
    const moveNote = await moveToInReview(deps, task, `${captain.name} Captain`);
    if (moveNote !== null) notes.push(moveNote);
  }
  if (reason !== null) {
    const body = `Verdict: ${field} ${value}${head === null ? "" : ` at ${head}`}. ${reason}`;
    const commentNote = await postReasonOnce(deps, captain, task, body);
    if (commentNote !== null) notes.push(commentNote);
  }
  const items: Item[] = [
    {
      id: task.key,
      ok: true,
      state: "recorded",
      detail: `${field} ${value}${head === null ? "" : ` @${head}`}`,
      data: { field, value, head, reason },
    },
  ];
  if (field === "review") {
    notes.push(...(await supersedeShipAsks(deps, captain, task, { value, head })));
  }
  if (shipPlan !== null && head !== null && isShipVerdict(value)) {
    const { existing, prepared } = shipPlan;
    const opened = await openAsk(deps, captain, {
      kind: "ship",
      task,
      head,
      verdict: value,
      shipPath: prepared?.classified.path ?? existing?.shipPath ?? null,
      shipData: prepared === null ? null : JSON.stringify(prepared.summary),
      text: shipText(task.key, task.title),
      detail: prepared?.detail ?? existing?.detail ?? `Review ${value} at ${head}.`,
      options: [],
    });
    items.push(opened.item);
    notes.push(...opened.notes);
  }
  return { items, notes };
}

export function verdictCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Record a review or triage verdict after checking the crew's report",
    positionals: [
      { name: "task", required: true, description: "The task key, such as PLUG-14" },
      { name: "role", required: true, description: "review or triage" },
      {
        name: "value",
        required: true,
        description:
          "review: findings, passed, skipped; triage: reproduced, not-reproduced, needs-info, duplicate, skipped",
      },
    ],
    options: {
      reason: {
        type: "string",
        placeholder: "why",
        description: "Required with skipped; posted on the task as a comment",
      },
      head: {
        type: "string",
        placeholder: "sha",
        description:
          "The commit the verdict judged, from the report; shipping compares the PR or branch head with it",
      },
      ship: {
        type: "boolean",
        description:
          "Also open the task's ship ask (Ship or Hold); needs review passed or skipped, the full --head, and a classifiable ship path",
      },
      captain: CAPTAIN_OPTION,
      json: JSON_OPTION,
    },
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain verdict", json, async () => {
        const { captain } = await actingFor(deps, ctx, { captain: input.options.captain });
        const { role, value: rawValue } = input.positionals;
        const value = rawValue.trim().toLowerCase();
        const reason = input.options.reason?.trim() || null;
        const rawHead = input.options.head?.trim() || null;
        const head = rawHead === null ? null : rawHead.toLowerCase();
        const field = parseVerdictField(role);
        const blockers = validateVerdictArgs({
          taskArg: input.positionals.task,
          role,
          rawValue,
          value,
          field,
          reason,
          rawHead,
          head,
          ship: input.options.ship === true,
        });
        const resolved = await tasksOrRefuse(() =>
          resolveTask(deps, captain, input.positionals.task),
        );
        if ("blocker" in resolved) blockers.push(resolved.blocker);
        if (input.options.ship && field === "review" && "task" in resolved) {
          blockers.push(...shipBlockers(resolved.task.key, value));
        }
        if (blockers.length > 0 || field === null || !("task" in resolved)) {
          throw new Refusal(blockers);
        }
        const { task } = resolved;

        // Classify and capture the snapshot BEFORE mutating Tasks, so an
        // unclassifiable or unpushed ship ask refuses cleanly without side effects.
        const shipPlan =
          input.options.ship && head !== null && isShipVerdict(value)
            ? await prepareShipAsk(deps, captain, task, head, value, reason)
            : null;

        const { items, notes } = await applyVerdict(deps, captain, task, {
          field,
          value,
          head,
          reason,
          shipPlan,
        });
        return render(items, json, notes);
      });
    },
  });
}

/** `Ship PLUG-14: <title>`, cut to fit an ask's 80 characters. */
function shipText(key: string, title: string): string {
  const text = `Ship ${key}: ${title.replace(/\s+/gu, " ").trim()}`;
  return text.length <= ASK_TEXT_MAX ? text : `${text.slice(0, ASK_TEXT_MAX - 1).trimEnd()}…`;
}
