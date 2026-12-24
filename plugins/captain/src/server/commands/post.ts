import {
  recordOutcome,
  ISSUE_OPTION,
  requireTask,
  CAPTAIN_JSON_OPTIONS,
  runCaptainCommand,
  textOption,
  type CommandDeps,
} from "./deps.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import { NOTE_KINDS, type NoteKind } from "../../contract/queue.ts";
import { IMAGES_HELP, placeImages } from "../item-images.ts";
import { ACTION_OPTIONS, actionFlags, parseAction, refuseActionOn } from "../links.ts";
import { dismissNote, noteCliItem, postNote } from "../notes.ts";
import { render } from "../output.ts";

export const detailOptions = (description: string) =>
  ({
    detail: { type: "string", stdin: true, placeholder: "text", description },
    "detail-file": {
      type: "string",
      placeholder: "path",
      description: "Read the detail from this UTF-8 file on the invoking machine",
    },
  }) as const;

export function parseScopedAction(
  deps: CommandDeps,
  captainId: string,
  options: Parameters<typeof actionFlags>[0],
  kind: string,
  allowed: Parameters<typeof refuseActionOn>[2],
) {
  const flags = actionFlags(options);
  refuseActionOn(flags, kind, allowed);
  return parseAction(deps.bb, captainId, flags, deps.now());
}

export function postCommand(deps: CommandDeps) {
  return cliCommand({
    summary:
      "Post a note to the user's Needs you banner: an answer, a result or a blocker, with no buttons",
    positionals: [
      {
        name: "text",
        required: true,
        description: 'One line of at most 80 characters, such as "The share button shipped"',
      },
    ],
    options: {
      issue: ISSUE_OPTION,
      kind: {
        type: "enum",
        values: NOTE_KINDS,
        required: true,
        description:
          "answer (to the user's question), result (finished work) or blocker (a stop the user clears: by hand, from --url or --browser-session, or by dismissing it). Answers and results leave the banner 24 hours after posting or 1 hour after the user opens them; a blocker stays until dismissed or cleared. Posting a line still on the banner again updates its detail",
      },
      task: {
        type: "string",
        placeholder: "key",
        description: "The task it is about, shown on the note; optional",
      },
      ...detailOptions(
        `The full note, in Markdown; the banner shows it under the line, expandable. ${IMAGES_HELP}`,
      ),
      ...ACTION_OPTIONS,
      ...CAPTAIN_JSON_OPTIONS,
    },
    constraints: [{ kind: "at-most-one", options: ["detail", "detail-file"] }],
    run(input, ctx) {
      return runCaptainCommand(deps, "captain post", ctx, input.options, async ({ captain }) => {
        const task =
          deps.native && (input.options.task !== undefined || input.options.issue !== undefined)
            ? await requireTask(deps, captain, input.options.task ?? "", input.options.issue)
            : null;
        const action = await parseScopedAction(
          deps,
          captain.threadId,
          input.options,
          input.options.kind,
          { kind: "blocker", noun: "a blocker note" },
        );
        const detail = await placeImages(
          deps,
          ctx,
          captain.threadId,
          await textOption(
            deps,
            ctx,
            input.options.detail,
            input.options["detail-file"],
            "--detail-stdin",
          ),
        );
        const { note, state } = postNote(deps, captain.threadId, {
          kind: input.options.kind as NoteKind,
          text: input.positionals.text,
          taskKey: task?.key ?? input.options.task ?? null,
          issueId: task?.id ?? null,
          detail,
          ...action,
        });
        if (state !== "exists")
          await recordOutcome(
            deps,
            captain.threadId,
            "post",
            deps.now(),
            task?.id,
            undefined,
            input.options.task,
          );
        return render([noteCliItem(note, state)], input.options.json);
      });
    },
  });
}

export function postClearCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Take a note off the user's banner, such as a blocker that cleared",
    positionals: [{ name: "id", required: true, description: "The note id, such as n3" }],
    options: CAPTAIN_JSON_OPTIONS,
    run(input, ctx) {
      return runCaptainCommand(
        deps,
        "captain post clear",
        ctx,
        input.options,
        async ({ captain }) => {
          const { note, changed } = dismissNote(
            deps,
            captain.threadId,
            input.positionals.id,
            "captain",
          );
          return render(
            [noteCliItem(note, changed ? "cleared" : "already-gone")],
            input.options.json,
          );
        },
      );
    },
  });
}
