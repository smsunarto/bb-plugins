import { cliCommand, type PluginCliContext } from "@get-bb/plugin-sdk";
import { askAdvice } from "../ask-advice.ts";
import {
  ASK_OPTION_COLUMNS,
  askItem,
  askState,
  askOrRefuse,
  openAsk,
  resolveAsk,
  splitOptions,
} from "../asks.ts";
import { actingFor, readCallerFile } from "../caller.ts";
import { resolveTask, tasksBlocker } from "../crew.ts";
import { DRIVE_FILE_MAX_BYTES } from "../drive.ts";
import { DRIVE_REF, readDriveText } from "./drive.ts";
import { ACTION_OPTIONS, actionFlags, parseAction, refuseActionOn } from "../links.ts";
import { guard, Refusal, render } from "../output.ts";
import { parseSteps, stepsReport } from "../steps.ts";
import { bindSecretStep } from "../secret-steps.ts";
import { destination } from "../../contract/steps.ts";
import { answerLine } from "../../contract/ask-answer.ts";
import { PLAN_FEEDBACK_MAX, PLAN_MAX_BYTES } from "../../contract/plan.ts";
import { ASK_KINDS, type AskKind } from "../../contract/queue.ts";
import { TasksError } from "../tasks-client.ts";
import { CAPTAIN_OPTION, JSON_OPTION, type CommandDeps } from "./deps.ts";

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
      kind: {
        type: "enum",
        values: ASK_KINDS,
        default: "decision",
        description:
          "decision, access, improve or plan; a plan ask reads its plan from --plan-file and answers Approve, Request changes or Hold; a ship ask opens only through bb captain verdict --ship",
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
        description: `A button label of ≤${ASK_OPTION_COLUMNS} columns (wide characters count 2) with no ⭐ or other marker, the recommended one first; repeat it. A decision ask needs two or more; a plan ask takes none. Add a one-line detail after |, as "Studio | Uses a team seat"; only the label counts toward the columns`,
      },
      detail: {
        type: "string",
        stdin: true,
        placeholder: "text",
        description: "What is blocked and why you recommend the first option",
      },
      "detail-file": {
        type: "string",
        placeholder: "path",
        description: "Read the detail from this UTF-8 file on the invoking machine",
      },
      "plan-file": {
        type: "string",
        placeholder: "path",
        description: `A plan ask's plan: a Markdown file of at most ${PLAN_MAX_BYTES / 1024} KB on the invoking machine; only with --kind plan, in place of --detail`,
      },
      "steps-file": {
        type: "string",
        placeholder: "path",
        description: STEPS_FILE_HELP,
      },
      ...ACTION_OPTIONS,
      captain: CAPTAIN_OPTION,
      json: JSON_OPTION,
    },
    constraints: [{ kind: "at-most-one", options: ["detail", "detail-file", "plan-file"] }],
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain ask", json, async () => {
        const { captain } = await actingFor(deps, ctx, {
          captain: input.options.captain,
        });
        const kind = input.options.kind as AskKind;
        if (kind === "ship") {
          // A ship ask must name the head its review judged, which only verdict records.
          const key = input.options.task?.trim().toUpperCase() || "<task>";
          throw new Refusal([
            {
              reason: "a ship ask opens only with the review verdict that names its head",
              fix: `once Review has passed: bb captain verdict ${key} review passed --head <sha> --ship`,
            },
          ]);
        }
        refusePlanFlags(kind, input.options);
        const flags = actionFlags(input.options);
        refuseActionOn(flags, kind, { kind: "access", noun: "an access ask" });
        const action = await parseAction(deps.bb, captain.threadId, flags, deps.now());
        const detail = await textOption(
          deps,
          ctx,
          input.options.detail,
          input.options["detail-file"] ?? input.options["plan-file"],
          "--detail-stdin",
        ).catch((error: unknown) => {
          if (error instanceof Refusal) return error;
          throw error;
        });
        const stepsFile = input.options["steps-file"];
        const steps =
          stepsFile === undefined
            ? null
            : parseSteps(
                stepsFile.startsWith(DRIVE_REF)
                  ? await readDriveText(deps, captain.threadId, stepsFile.slice(DRIVE_REF.length))
                  : await textOption(deps, ctx, undefined, stepsFile, "--steps-file"),
              );
        const taskKey = input.options.task?.trim().toUpperCase() || null;
        const resolved =
          taskKey === null
            ? { task: null }
            : await resolveTask(deps, captain, taskKey).catch((error: unknown) => {
                if (error instanceof TasksError) return { blocker: tasksBlocker(error) };
                throw error;
              });
        const { options, optionDetails } = splitOptions(input.options.option);
        const { item, notes } = await openAsk(deps, captain, {
          kind,
          task: "task" in resolved ? resolved.task : resolved.blocker,
          text: input.positionals.text,
          detail,
          options,
          optionDetails,
          ...action,
          steps,
        });
        // Advice for a new ask only; a rerun keeps the ask as first written.
        const tip =
          item.state === "open" && typeof detail === "string" && kind !== "plan"
            ? askAdvice(input.positionals.text, detail, options, { steps: steps !== null })
            : null;
        return render([item], json, tip === null ? notes : [...notes, `tip: ${tip}`]);
      });
    },
  });
}

/** A plan ask takes its plan from --plan-file alone, and --plan-file opens only a plan ask. */
function refusePlanFlags(
  kind: AskKind,
  options: {
    detail?: string | undefined;
    "detail-file"?: string | undefined;
    "plan-file"?: string | undefined;
  },
): void {
  if (kind === "plan" && (options.detail !== undefined || options["detail-file"] !== undefined)) {
    throw new Refusal([
      {
        reason: "a plan ask's detail is its plan",
        fix: "pass the plan as Markdown with --plan-file <path>, and drop --detail and --detail-file",
      },
    ]);
  }
  if (kind !== "plan" && options["plan-file"] !== undefined) {
    throw new Refusal([
      { reason: "--plan-file opens a plan ask", fix: "add --kind plan, or pass --detail-file" },
    ]);
  }
}

const STEPS_FILE_HELP = [
  "A manual task as steps the banner walks one at a time, for an access ask: a path read on the invoking machine, or drive:<path> read from the Captain's Drive, such as drive:crew/KEY-steps.json.",
  'JSON: {"steps": [{"title": "…", "body": "Markdown, optional", "action": {…}}]}, 1 to 12 steps, each with one action:',
  '{"kind": "link", "url": "https://…", "label": "Open dashboard", "bbBrowser": false} opens a page (https only, no spaces);',
  '{"kind": "secret", "name": "CONVEX_DEPLOY_KEY", "env": ".env.local"} hands the value from a masked box to the one `bb secret request` bound to the step: run that request for the one variable in the background from the checkout root of the Captain or the task\'s crew thread, then `bb captain ask bind aN --step N` from that thread; the agent that ran the request checks its result for the write;',
  '{"kind": "confirm", "label": "Done"} is a Done button; {"kind": "choice", "options": ["EU", "US"]} picks one of 2 to 4 options.',
  'Finish answers the ask with one line, such as "Finished 3 steps: 1 done · 2 chose EU · 3 CONVEX_DEPLOY_KEY sent"; nothing else answers it.',
].join(" ");

export function askBindCommand(deps: CommandDeps) {
  return cliCommand({
    summary:
      "Bind a steps ask's secret step to the bb secret request it fills, and print where the value goes; the banner hands the value to that request only",
    positionals: [{ name: "id", required: true, description: "The ask id, such as a7" }],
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
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain ask bind", json, async () => {
        const step = Number(input.options.step);
        if (!Number.isInteger(step) || step < 1) {
          throw new Refusal([{ reason: "--step is not a step number", fix: "pass --step 2" }]);
        }
        const bound = await bindSecretStep(deps, {
          address: input.positionals.id,
          step,
          caller: ctx.threadId ?? null,
          thread: input.options.thread,
          interaction: input.options.interaction,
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
          json,
        );
      });
    },
  });
}

export function askResolveCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Answer an ask; the answer is posted on its task and sent to the Captain",
    positionals: [{ name: "id", required: true, description: "The ask id, such as a7" }],
    options: {
      answer: {
        type: "string",
        required: false,
        placeholder: "words",
        description:
          "The answer, usually one of the ask's options; a plan ask takes Approve, Request changes or Hold; omit it to send the recorded answer again",
      },
      feedback: {
        type: "string",
        placeholder: "text",
        description: `What to change, with a plan ask's Request changes, which needs it; at most ${PLAN_FEEDBACK_MAX} characters`,
      },
      json: JSON_OPTION,
    },
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain ask resolve", json, async () => {
        const { ask, state, notes } = await resolveAsk(
          deps,
          input.positionals.id,
          input.options.answer ?? null,
          ctx.threadId ?? null,
          input.options.feedback ?? null,
        );
        return render([askItem(ask, state)], json, notes);
      });
    },
  });
}

export function askShowCommand(deps: CommandDeps) {
  return cliCommand({
    summary:
      "Print one ask's record: its kind, task, head, detail, answer, feedback and who answered it",
    positionals: [{ name: "id", required: true, description: "The ask id, such as a7" }],
    options: { json: JSON_OPTION },
    run(input) {
      const json = input.options.json;
      return guard("captain ask show", json, async () => {
        const ask = askOrRefuse(deps.store, input.positionals.id);
        const state = askState(ask);
        const item = askItem(ask, state);
        const by = ask.answer === null ? null : `by ${ask.answeredBy ?? "unknown"}`;
        const steps = ask.steps === null ? null : stepsReport(ask.steps, ask.stepProgress);
        const result = render(
          [
            {
              ...item,
              detail: [item.detail, by, steps === null ? null : `\n${steps.join("\n")}`]
                .filter((part) => part !== null)
                .join("  "),
              data: {
                ...item.data,
                detail: ask.detail,
                answeredAt: ask.answeredAt,
                ...(steps === null ? {} : { stepOutcomes: steps }),
              },
            },
          ],
          json,
        );
        // The line previews a long answer; the whole answer follows it.
        if (json || ask.answer === null || answerLine(ask.answer).full) return result;
        return { ...result, stdout: `${result.stdout}\n${ask.answer}\n` };
      });
    },
  });
}

/** An inline text option or a file on the invoking machine; `-` is not stdin here. */
export async function textOption(
  deps: CommandDeps,
  ctx: PluginCliContext,
  inline: string | undefined,
  file: string | undefined,
  stdinFlag: string,
): Promise<string> {
  if (file === undefined) {
    const text = inline ?? "";
    if (Buffer.byteLength(text) > DRIVE_FILE_MAX_BYTES) {
      throw new Refusal([
        {
          reason: `the text is over ${DRIVE_FILE_MAX_BYTES} bytes`,
          fix: "shorten it; put the long part in a Drive file and name its path",
        },
      ]);
    }
    return text;
  }
  if (file.trim() === "-") {
    throw new Refusal([
      {
        reason: "a file option cannot read stdin here",
        fix: `write the text to a file and pass its path; ${stdinFlag} takes one line only`,
      },
    ]);
  }
  return await readCallerFile(deps.bb, ctx, file);
}
