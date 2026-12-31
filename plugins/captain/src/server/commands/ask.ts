import {
  recordOutcome,
  ISSUE_OPTION,
  CAPTAIN_JSON_OPTIONS,
  JSON_OPTION,
  runCaptainCommand,
  textOption,
  type CommandDeps,
} from "./deps.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import {
  ASK_OPTION_COLUMNS,
  askItem,
  askOrRefuse,
  askState,
  checkAsk,
  openAsk,
  resolveAsk,
  splitOptions,
} from "../asks.ts";
import { resolveTask, tasksBlocker } from "../crew.ts";
import { DRIVE_REF, readDriveText } from "./drive.ts";
import { IMAGES_HELP, readImages } from "../item-images.ts";
import { ACTION_OPTIONS } from "../links.ts";
import { Refusal, render, refuseWith } from "../output.ts";
import { parseSteps, stepsReport } from "../steps.ts";
import { bindSecretStep } from "../secret-steps.ts";
import { destination } from "../../core/steps.ts";
import { answerLine, PLAN_FEEDBACK_MAX, PLAN_MAX_BYTES } from "../../core/ask-answer.ts";
import { ASK_KINDS, type AskKind } from "../../core/queue.ts";
import { TasksError } from "../tasks-client.ts";
import { detailOptions, parseScopedAction } from "./post.ts";

function checkAskKindFlags(
  kind: AskKind,
  options: { task?: string; detail?: string; "detail-file"?: string; "plan-file"?: string },
) {
  if (kind === "ship") {
    // A ship ask must name the head its review judged, which only verdict records.
    refuseWith(
      "a ship ask opens only with the review verdict that names its head",
      `once Review has passed: bb captain verdict ${options.task?.trim().toUpperCase() || "<task>"} review passed --head <sha> --ship`,
    );
  }
  // A plan ask takes its plan from --plan-file alone, and --plan-file opens only a plan ask.
  if (kind === "plan" && (options.detail !== undefined || options["detail-file"] !== undefined)) {
    refuseWith(
      "a plan ask's detail is its plan",
      "pass the plan as Markdown with --plan-file <path>, and drop --detail and --detail-file",
    );
  }
  if (kind !== "plan" && options["plan-file"] !== undefined)
    refuseWith("--plan-file opens a plan ask", "add --kind plan, or pass --detail-file");
}

/** What `run` gives, or the refusal it throws, to be told with the draft's other blockers. */
const caught = <T>(run: () => Promise<T>): Promise<T | Refusal> =>
  run().catch((error: unknown) => {
    if (error instanceof Refusal) return error;
    throw error;
  });

export function askCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Open an ask: a decision for the user, answered with one click",
    positionals: [
      {
        name: "text",
        required: true,
        description:
          'One imperative line of at most 80 characters, such as "Pick the Unity account for cloud crew"',
      },
    ],
    options: {
      issue: ISSUE_OPTION,
      kind: {
        type: "enum",
        values: ASK_KINDS,
        default: "decision",
        description:
          "decision, access, improve or plan; a plan ask reads its plan from --plan-file and answers Approve, Request changes or Hold; a ship ask opens only through bb captain verdict --ship, and on Request changes its feedback goes to Implement, then to Review, then into a new ship ask, with no question in between",
      },
      task: {
        type: "string",
        placeholder: "key",
        description: "The task it blocks; required for decision and plan asks",
      },
      option: {
        type: "string",
        repeatable: true,
        placeholder: "answer",
        description: `A button label of ≤${ASK_OPTION_COLUMNS} columns (wide characters count 2) with no ⭐ or other marker, the recommended one first; repeat it. Remind me later, Other… and Dismiss are always there, so never offer one. A decision ask needs two or more; a plan ask takes none. Add a one-line detail after |, as "Studio | Uses a team seat"; only the label counts toward the columns`,
      },
      ...detailOptions(
        `What is blocked and why you recommend the first option, in Markdown. ${IMAGES_HELP}`,
      ),
      "plan-file": {
        type: "string",
        placeholder: "path",
        description: `A plan ask's plan: a Markdown file of at most ${PLAN_MAX_BYTES / 1024} KB on the invoking machine; only with --kind plan, in place of --detail`,
      },
      "steps-file": { type: "string", placeholder: "path", description: STEPS_FILE_HELP },
      ...ACTION_OPTIONS,
      ...CAPTAIN_JSON_OPTIONS,
    },
    constraints: [{ kind: "at-most-one", options: ["detail", "detail-file", "plan-file"] }],
    run: ({ positionals, options }, ctx) =>
      runCaptainCommand(deps, "captain ask", ctx, options, async ({ captain }) => {
        const kind = options.kind as AskKind;
        checkAskKindFlags(kind, options);
        const seen = deps.store.openAskIds(captain.threadId, kind, positionals.text.trim());
        const stepsFile = options["steps-file"];
        const [action, images, steps] = await Promise.all([
          caught(async () =>
            parseScopedAction(deps, captain.threadId, options, kind, {
              kind: "access",
              noun: "an access ask",
            }),
          ),
          caught(async () => {
            const file = options["detail-file"] ?? options["plan-file"];
            const text = await textOption(deps, ctx, options.detail, file, "--detail-stdin");
            return readImages(deps, ctx, captain.threadId, text);
          }),
          caught(async () => {
            if (stepsFile === undefined) return null;
            return parseSteps(
              stepsFile.startsWith(DRIVE_REF)
                ? await readDriveText(deps, captain.threadId, stepsFile.slice(DRIVE_REF.length))
                : await textOption(deps, ctx, undefined, stepsFile, "--steps-file"),
            );
          }),
        ]);
        const taskKey = options.task?.trim().toUpperCase() || null;
        const resolved =
          taskKey === null && options.issue === undefined
            ? { task: null }
            : await deps
                .run(resolveTask(deps, captain, taskKey ?? "", options.issue))
                .catch((e: unknown) => {
                  if (e instanceof TasksError) return { blocker: tasksBlocker(e) };
                  throw e;
                });
        const { options: labels, optionDetails } = splitOptions(options.option);
        const draft = {
          kind,
          task: "task" in resolved ? resolved.task : resolved.blocker,
          text: positionals.text,
          detail: images instanceof Refusal ? images : images.text,
          options: labels,
          optionDetails,
          ...(action instanceof Refusal ? {} : action),
          steps: steps instanceof Refusal ? null : steps,
          refused: [action, steps].flatMap((r) => (r instanceof Refusal ? r.blockers : [])),
          seen,
        };
        // Everything is checked before an image is stored, and again as the ask is.
        checkAsk(deps, captain, draft);
        if (!(images instanceof Refusal)) await images.store();
        const { item, notes, changed } = await deps.run(openAsk(deps, captain, draft));
        if (changed)
          await recordOutcome(
            deps,
            captain.threadId,
            "ask",
            deps.now(),
            "task" in resolved ? resolved.task?.id : undefined,
          );
        return render([item], options.json, notes);
      }),
  });
}

const STEPS_FILE_HELP = [
  "A manual task as steps the banner walks one at a time, for an access ask: a path read on the invoking machine, or drive:<path> read from the Captain's Drive, such as drive:crew/KEY-steps.json.",
  'JSON: {"steps": [{"title": "…", "body": "Markdown, optional", "action": {…}}]}, 1 to 12 steps, each with one action:',
  '{"kind": "link", "url": "https://…", "label": "Open dashboard", "bbBrowser": false} opens a page (https only, no spaces);',
  '{"kind": "secret", "name": "CONVEX_DEPLOY_KEY", "env": ".env.local"} hands the value from a masked box to the one `bb secret request` bound to the step: run that request for the one variable in the background from the checkout root of the Captain or the task\'s crew thread, then `bb captain ask bind aN --step N` from that thread; the agent that ran the request checks its result for the write;',
  '{"kind": "confirm", "label": "Done"} is a Done button; {"kind": "choice", "options": ["EU", "US"]} picks one of 2 to 4 options.',
  'Finish answers the ask with one line, such as "Finished 3 steps: 1 done · 2 chose EU · 3 CONVEX_DEPLOY_KEY sent"; nothing else answers it.',
].join(" ");

const ASK_ID = { name: "id", required: true, description: "The ask id, such as a7" } as const;

export function askBindCommand(deps: CommandDeps) {
  return cliCommand({
    summary:
      "Bind a steps ask's secret step to the bb secret request it fills, and print where the value goes; the banner hands the value to that request only",
    positionals: [ASK_ID],
    options: {
      step: {
        type: "string",
        required: true,
        placeholder: "n",
        description: "The secret step's number, from 1",
      },
      interaction: {
        type: "string",
        required: false,
        placeholder: "id",
        description:
          "The request's interaction id, pending or already submitted in bb's own form (the step then reads sent); omit it to bind the one pending request in the thread that fits the step",
      },
      thread: {
        type: "string",
        required: false,
        placeholder: "thread-id",
        description:
          "The thread holding the request, the Captain's or the task's crew thread; defaults to the calling thread",
      },
      json: JSON_OPTION,
    },
    run: async ({ positionals, options }, ctx) => {
      const step = Number(options.step);
      if (!Number.isInteger(step) || step < 1)
        refuseWith("--step is not a step number", "pass --step 2");
      const bound = await bindSecretStep(deps, {
        address: positionals.id,
        step,
        caller: ctx.threadId ?? null,
        thread: options.thread,
        interaction: options.interaction,
      });
      return render(
        [
          {
            id: bound.ask.id,
            ok: true,
            state: bound.submitted ? "sent" : "bound",
            detail: `step ${bound.step} → ${bound.binding.interaction} in ${bound.binding.threadId}; goes to ${destination(bound.binding)}${bound.submitted ? "; already submitted through bb's form, so the step reads sent" : ""}`,
            data: { step: bound.step, submitted: bound.submitted, ...bound.binding },
          },
        ],
        options.json,
      );
    },
  });
}

export function askResolveCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Answer an ask; the answer is posted on its task and sent to the Captain",
    positionals: [ASK_ID],
    options: {
      answer: {
        type: "string",
        required: false,
        placeholder: "words",
        description:
          "The answer, usually one of the ask's options; a plan ask takes Approve, Request changes or Hold; a ship ask Ship or Request changes; omit it to send the recorded answer again",
      },
      feedback: {
        type: "string",
        placeholder: "text",
        description: `What to change, with a plan or ship ask's Request changes, which needs it; at most ${PLAN_FEEDBACK_MAX} characters`,
      },
      json: JSON_OPTION,
    },
    run: async ({ positionals, options }, ctx) => {
      const { ask, state, notes } = await deps.run(
        resolveAsk(
          deps,
          positionals.id,
          options.answer ?? null,
          ctx.threadId ?? null,
          options.feedback ?? null,
        ),
      );
      return render([askItem(ask, state)], options.json, notes);
    },
  });
}

export function askShowCommand(deps: CommandDeps) {
  return cliCommand({
    summary:
      "Print one ask's record: its kind, task, head, detail, answer, feedback and who answered it",
    positionals: [ASK_ID],
    options: { json: JSON_OPTION },
    run: async ({ positionals, options }) => {
      const ask = askOrRefuse(deps.store, positionals.id);
      const item = askItem(ask, askState(ask));
      const by = ask.answer === null ? null : `by ${ask.answeredBy ?? "unknown"}`;
      const steps = ask.steps === null ? null : stepsReport(ask.steps, ask.stepProgress);
      const detail = [item.detail, by, steps === null ? null : `\n${steps.join("\n")}`]
        .filter((p) => p !== null)
        .join("  ");
      const data = {
        ...item.data,
        detail: ask.detail,
        answeredAt: ask.answeredAt,
        ...(steps === null ? {} : { stepOutcomes: steps }),
      };
      const result = render([{ ...item, detail, data }], options.json);
      // The line previews a long answer; the whole answer follows it.
      return options.json || ask.answer === null || answerLine(ask.answer).full
        ? result
        : { ...result, stdout: `${result.stdout}\n${ask.answer}\n` };
    },
  });
}
