import { cliCommand } from "@get-bb/plugin-sdk";
import { CAPTAIN_JSON_OPTIONS, runCaptainCommand, type CommandDeps } from "./deps.ts";
import { ownerRoute } from "../crew.ts";
import { Refusal, refuseWith, render } from "../output.ts";
import { crewTag } from "../../contract/rpc.ts";
import { routinesTag } from "../../contract/routines.ts";
export function ackCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Record a silent outcome for a delivered report token or routine run",
    positionals: [
      { name: "kind", required: true, description: "report or routine" },
      { name: "id", required: true, description: "Report token or run ID" },
    ],
    options: { ...CAPTAIN_JSON_OPTIONS, note: { type: "string", description: "Outcome details" } },
    run: ({ positionals: { kind, id }, options }, ctx) =>
      runCaptainCommand(deps, "captain ack", ctx, options, async ({ captain: { threadId } }) => {
        const changed =
          kind === "report" || kind === "routine"
            ? deps.store.ackOutcome(threadId, kind, id, options.note ?? null, deps.now())
            : null;
        if (changed === null) {
          const ownerId =
            kind === "report" || kind === "routine" ? deps.store.outcomeOwner(kind, id) : null;
          const owner = ownerId && deps.registry.get(ownerId);
          if (owner && owner.threadId !== threadId) throw new Refusal([ownerRoute(owner)]);
          refuseWith(
            "No matching delivered wake",
            "Use the report token or routine run ID for this Captain",
          );
        }
        if (changed)
          deps.bb.rpc.experimental_invalidate([crewTag(threadId), routinesTag(threadId)]);
        return render([{ id, ok: true, state: "resolved" }], options.json);
      }),
  });
}
