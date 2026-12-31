import {
  recordOutcome,
  ISSUE_OPTION,
  CAPTAIN_JSON_OPTIONS,
  runCaptainCommand,
  TASK_KEY_POSITIONAL,
  type CommandDeps,
} from "./deps.ts";
import { verifyRound } from "../rounds.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import { FULL_SHA_RE } from "../../core/ship.ts";
import {
  ASK_TEXT_MAX,
  captainComment,
  isAskOn,
  openAsk,
  shipBlockers,
  supersedeShipAsks,
} from "../asks.ts";
import { withoutImages } from "../../core/item-images.ts";
import { IMAGES_HELP, placeImages } from "../item-images.ts";
import { resolveTask, tasksOrRefuse } from "../crew.ts";
import { Refusal, render, type Blocker, type Item } from "../output.ts";
import type { Captain } from "../registry.ts";
import {
  isShipVerdict,
  parseVerdictField,
  SHIP_READY_REVIEWS,
  VERDICT_FIELDS,
  type VerdictField,
} from "../../core/roles.ts";
import { isLocalReview } from "../../core/brief.ts";
import { shipReason, verifySkippedTip, type ShipPrepared, type ShipRepo } from "../ship-data.ts";
import type { Ask } from "../store.ts";
import { TasksError, tasksFor, type TasksTask } from "../tasks-client.ts";
import { call } from "../effects.ts";

/** Statuses a ship-ready review moves to `in_review`; later ones are left alone. */
const BEFORE_REVIEW: ReadonlySet<string> = new Set(["backlog", "todo", "in_progress"]);

function validateVerdictArgs(
  pos: { task: string; role: string; value: string },
  parsed: {
    value: string;
    field: VerdictField | null;
    reason: string | null;
    rawHead: string | null;
    head: string | null;
    ship: boolean;
  },
): Blocker[] {
  const { value, field, reason, rawHead, head, ship } = parsed;
  const blockers: Blocker[] = [];
  if (field === null)
    blockers.push({
      reason: `${JSON.stringify(pos.role)} records no verdict`,
      fix: "pass review or triage",
    });
  else if (!(VERDICT_FIELDS[field] as readonly string[]).includes(value))
    blockers.push({
      reason: `${JSON.stringify(pos.value)} is not a ${field} verdict`,
      fix: `pass one of ${VERDICT_FIELDS[field].join(", ")}`,
    });
  if (value === "skipped" && reason === null)
    blockers.push({
      reason: "a skipped verdict needs its reason",
      fix: `bb captain verdict ${pos.task} ${pos.role} skipped --reason "<why>"`,
    });
  if (ship && field !== null && field !== "review")
    blockers.push({ reason: "--ship follows a review verdict", fix: "drop --ship" });
  if (ship && field === "review" && (head === null || !FULL_SHA_RE.test(head)))
    blockers.push({
      reason:
        head === null
          ? "--ship needs the head the review judged"
          : `--ship needs the full 40-character head, not ${JSON.stringify(rawHead)}`,
      fix: "pass --head <sha> with the full sha from the report, as git rev-parse HEAD prints it",
    });
  return blockers;
}

type ShipPlan = {
  target: ShipRepo | null;
  existing: Ask | null;
  prepared: Extract<ShipPrepared, { ok: true }> | null;
};

async function prepareShipAsk(
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  head: string,
  verdict: "passed" | "skipped",
  reason: string | null,
  classified?: Extract<ShipPrepared, { ok: true }>["classified"],
): Promise<ShipPlan> {
  if (verdict === "skipped") {
    const target = await deps.run(deps.ship.verifyTarget(deps, captain, task, head));
    classified = target;
    const current =
      target.path === "pr"
        ? target.pr.headSha
        : await deps.ship.provider.readBranchHead(
            target.repo,
            target.crewBranch,
            AbortSignal.timeout(20000),
          );
    if (current?.toLowerCase() !== head)
      throw new Refusal([
        { reason: "missing or moved ship head", fix: "verify the current commit" },
      ]);
  }
  const target = classified ?? null;
  const existing = deps.store.findShipAskForHead(
    captain.threadId,
    task.id,
    head,
    verdict,
    isAskOn(target),
  );
  if (existing !== null) return { target, existing, prepared: null };
  const prepared = await deps.run(
    deps.ship.prepare(deps, captain, {
      task,
      head,
      verdict,
      reason,
      classified,
    }),
  );
  if (!prepared.ok) throw new Refusal(prepared.blockers);
  if (verdict === "skipped" && prepared.summary.headMoved)
    throw new Refusal([{ reason: "ship head moved", fix: "verify the current commit" }]);
  if (verdict === "skipped")
    await deps.run(verifySkippedTip(deps.ship.provider, prepared.classified, head));
  return { target: prepared.classified, existing: null, prepared };
}

async function maybeAdvanceToReview(
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  field: VerdictField,
  value: string,
) {
  if (field !== "review" || !SHIP_READY_REVIEWS.has(value) || !BEFORE_REVIEW.has(task.status))
    return [];
  try {
    await tasksFor(deps.tasks, captain.threadId).updateTaskStatus({
      taskId: task.id,
      status: "in_review",
      authorName: `${captain.name} Captain`,
    });
    return [];
  } catch (error) {
    if (!(error instanceof TasksError)) throw error;
    return [`warning: ${task.key} not moved to in_review: ${error.message}`];
  }
}

async function applyVerdict(
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  args: {
    field: VerdictField;
    value: string;
    head: string | null;
    reason: string | null;
    shipPlan: ShipPlan | null;
    target: ShipRepo | null;
  },
): Promise<{ items: Item[]; notes: string[] }> {
  const { field, value, head, reason, shipPlan, target } = args;
  deps.issues.recordVerdict(task, field, value, head);
  const notes = await maybeAdvanceToReview(deps, captain, task, field, value);
  if (args.reason !== null) {
    const reason = withoutImages(args.reason);
    const body = `Verdict: ${field} ${value}${head === null ? "" : ` at ${head}`}. ${reason}`;
    const note = await deps.run(
      captainComment(deps, captain, task.id, body, {
        kind: "verdict",
        field,
        value,
        head,
        reason,
      }),
    );
    if (note !== null) notes.push(note);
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
  if (field === "review")
    notes.push(
      ...(await deps.run(supersedeShipAsks(deps, captain, task, { value, head, target }))),
    );
  if (shipPlan !== null && head !== null && isShipVerdict(value)) {
    const { existing, prepared } = shipPlan;
    const rawText = `Ship ${task.key}: ${task.title.replace(/\s+/gu, " ").trim()}`;
    const opened = await deps.run(
      openAsk(deps, captain, {
        kind: "ship",
        task,
        head,
        verdict: value,
        shipPath: prepared?.classified.path ?? existing?.shipPath ?? null,
        shipData: prepared === null ? null : JSON.stringify(prepared.summary),
        target,
        text:
          rawText.length <= ASK_TEXT_MAX
            ? rawText
            : `${rawText.slice(0, ASK_TEXT_MAX - 1).trimEnd()}…`,
        detail: prepared?.detail ?? existing?.detail ?? `Review ${value} at ${head}.`,
        options: [],
      }),
    );
    items.push(opened.item);
    notes.push(...opened.notes);
    if (existing !== null && reason !== null && reason !== shipReason(existing.detail))
      notes.push(
        `note: ${existing.id} keeps the reason it was asked with; the new --reason is on the task only. To replace it, ask the user to dismiss ${existing.id}, then run this again`,
      );
  }
  return { items, notes };
}

export function verdictCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Record a review or triage verdict after checking the crew's report",
    positionals: [
      TASK_KEY_POSITIONAL,
      { name: "role", required: true, description: "review or triage" },
      {
        name: "value",
        required: true,
        description:
          "review: findings, passed, skipped; triage: reproduced, not-reproduced, needs-info, duplicate, skipped",
      },
    ],
    options: {
      issue: ISSUE_OPTION,
      report: { type: "string", description: "Latest Review report token" },
      reason: {
        type: "string",
        placeholder: "why",
        description: `Required with skipped; posted on the task as a comment, and shown on the ship ask, in Markdown. With --ship: ${IMAGES_HELP}`,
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
          "Also open the task's ship ask; the user answers it Ship or Request changes. On Request changes send the feedback to Implement, review the new head and open a new ship ask, without asking whether to go on. Needs review passed or skipped, the full --head, and a classifiable ship path",
      },
      ...CAPTAIN_JSON_OPTIONS,
    },
    run: ({ positionals, options }, ctx) =>
      runCaptainCommand(deps, "captain verdict", ctx, options, async ({ captain }) => {
        const value = positionals.value.trim().toLowerCase();
        let reason = options.reason?.trim() || null;
        const rawHead = options.head?.trim() || null;
        const head = rawHead?.toLowerCase() ?? null;
        const field = parseVerdictField(positionals.role);
        const blockers = validateVerdictArgs(positionals, {
          value,
          field,
          reason,
          rawHead,
          head,
          ship: options.ship === true,
        });
        const resolved = await deps.run(
          tasksOrRefuse(resolveTask(deps, captain, positionals.task, options.issue)),
        );
        if ("blocker" in resolved) blockers.push(resolved.blocker);
        if (options.ship && field === "review" && "task" in resolved)
          blockers.push(...shipBlockers(resolved.task.key, value, isLocalReview(resolved.task)));
        if (blockers.length > 0 || field === null || !("task" in resolved))
          throw new Refusal(blockers);
        const { task } = resolved;
        if (options.ship && reason !== null)
          reason = await placeImages(deps, ctx, captain.threadId, reason);
        return deps.run(
          deps.taskGuard(task.id, () =>
            call(async () => {
              const record =
                field === "review" && value !== "skipped"
                  ? await deps.run(
                      verifyRound(deps, captain, task, head, value === "passed", options.report),
                    )
                  : null;

              // Classify and capture the snapshot BEFORE mutating Tasks, so an
              // unclassifiable or unpushed ship ask refuses cleanly without side effects.
              const shipPlan =
                options.ship && head !== null && isShipVerdict(value)
                  ? await prepareShipAsk(
                      deps,
                      captain,
                      task,
                      head,
                      value,
                      reason,
                      record?.classified,
                    )
                  : null;
              // An open ship ask for this very verdict stays, but only on the repo the task is in now.
              const stays = (ask: Ask) =>
                ask.kind === "ship" && ask.verdict === value && ask.head === head && head !== null;
              let target = shipPlan?.target ?? record?.classified ?? null;
              if (field === "review" && !record && !target)
                if (deps.store.openAsksOnTask(task.id).some(stays))
                  target = await deps.run(deps.ship.verifyTarget(deps, captain, task, head!));
              if (record) await deps.run(record.commit(shipPlan));
              const { items, notes } = await applyVerdict(deps, captain, task, {
                field,
                value,
                head,
                reason,
                shipPlan,
                target,
              });
              await recordOutcome(deps, captain.threadId, "verdict", deps.now(), task.id);
              return render(items, options.json, notes);
            }),
          ),
        );
      }),
  });
}
