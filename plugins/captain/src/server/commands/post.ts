import { cliCommand } from "@get-bb/plugin-sdk";
import { actingFor } from "../caller.ts";
import { NOTE_KINDS, type NoteKind } from "../../contract/queue.ts";
import { dismissNote, noteCliItem, postNote } from "../notes.ts";
import { guard, render } from "../output.ts";
import { textOption } from "./ask.ts";
import { CAPTAIN_OPTION, JSON_OPTION, type CommandDeps } from "./deps.ts";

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
      kind: {
        type: "enum",
        values: NOTE_KINDS,
        required: true,
        description:
          "answer (to the user's question), result (finished work) or blocker (stopped, nothing to click). Answers and results leave the banner 24 hours after posting or 1 hour after the user sees them; a blocker stays until dismissed or cleared",
      },
      task: {
        type: "string",
        placeholder: "key",
        description: "The task it is about, shown on the note; optional",
      },
      detail: {
        type: "string",
        stdin: true,
        placeholder: "text",
        description: "The full note, in Markdown; the banner shows it under the line, expandable",
      },
      "detail-file": {
        type: "string",
        placeholder: "path",
        description: "Read the detail from this UTF-8 file on the invoking machine",
      },
      captain: CAPTAIN_OPTION,
      json: JSON_OPTION,
    },
    constraints: [{ kind: "at-most-one", options: ["detail", "detail-file"] }],
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain post", json, async () => {
        const { captain } = await actingFor(deps, ctx, { captain: input.options.captain });
        const detail = await textOption(
          deps,
          ctx,
          input.options.detail,
          input.options["detail-file"],
          "--detail-stdin",
        );
        const { note, state } = postNote(deps, captain.threadId, {
          kind: input.options.kind as NoteKind,
          text: input.positionals.text,
          taskKey: input.options.task ?? null,
          detail,
        });
        return render([noteCliItem(note, state)], json);
      });
    },
  });
}

export function postClearCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Take a note off the user's banner, such as a blocker that cleared",
    positionals: [{ name: "id", required: true, description: "The note id, such as n3" }],
    options: { captain: CAPTAIN_OPTION, json: JSON_OPTION },
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain post clear", json, async () => {
        const { captain } = await actingFor(deps, ctx, { captain: input.options.captain });
        const before = deps.notes.note(input.positionals.id.trim().toLowerCase());
        const note = dismissNote(deps, captain.threadId, input.positionals.id, "captain");
        const state = before?.dismissedAt == null ? "cleared" : "already-gone";
        return render([noteCliItem(note, state)], json);
      });
    },
  });
}
