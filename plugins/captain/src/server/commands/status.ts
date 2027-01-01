import { cliCommand } from "@get-bb/plugin-sdk";
import {
  joinCrew,
  listChildren,
  listCrew,
  listCrewMetadata,
  readInteractions,
  tasksOrRefuse,
  type CrewThread,
} from "../crew.ts";
import { refuseWith } from "../output.ts";
import { countsLine, decodeCursor, deriveStatus, rowLine } from "../status.ts";
import { CAPTAIN_JSON_OPTIONS, runCaptainCommand, type CommandDeps } from "./deps.ts";

export function statusCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "The rows that need action and a counts line; --since only what changed",
    options: {
      since: {
        type: "string",
        placeholder: "cursor",
        description:
          "Only rows whose sources changed after this cursor, plus every stalled, blocked and health row",
      },
      all: { type: "boolean", description: "Every row, archived crew included" },
      ...CAPTAIN_JSON_OPTIONS,
    },
    run(input, ctx) {
      const json = input.options.json;
      return runCaptainCommand(deps, "captain status", ctx, input.options, async ({ captain }) => {
        let since: number | null = null;
        if (input.options.since !== undefined) {
          since = decodeCursor(input.options.since);
          if (since === null) {
            refuseWith(
              `${JSON.stringify(input.options.since)} is not a status cursor`,
              "pass the cursor a previous bb captain status printed, such as c_815",
            );
          }
        }
        const all = input.options.all;
        const starts = deps.store.crewStarts(captain.threadId);
        // Step 1, the Captain's own thread for its health row, and step 4's
        // archived children only for --all.
        const [live, archived, own] = await Promise.all([
          deps.run(listCrew(deps.bb, captain.threadId)),
          all ? deps.run(listChildren(deps.bb, captain.threadId, true)) : Promise.resolve([]),
          deps.bb.sdk.threads.get({ threadId: captain.threadId }).catch(() => null),
        ]);
        // Every thread this Captain ever ran, so a ready task outlives its archived crew.
        const ids = new Set([
          ...live.map((thread) => thread.id),
          ...archived.map((thread) => thread.id),
          ...deps.store.crewRolesOf(captain.threadId).map((crew) => crew.threadId),
        ]);
        // Steps 2 and 3 in parallel: one crew read, interactions only for blocked crew.
        const [rows, interactions] = await Promise.all([
          deps.run(tasksOrRefuse(deps.issues.read([...ids], captain.threadId))),
          deps.run(
            readInteractions(
              deps,
              live.filter((thread) => thread.hasPendingInteraction).map((thread) => thread.id),
            ),
          ),
        ]);
        // Only an open start's row and its thread's need the metadata to be told apart.
        const meta = starts.length
          ? await deps
              .run(
                listCrewMetadata(
                  deps.bb,
                  captain.threadId,
                  live.map((thread) => thread.id),
                ),
              )
              .catch(() => undefined)
          : undefined;
        const crew: CrewThread[] = joinCrew(deps, live, rows, meta);
        const status = deriveStatus({
          now: deps.now(),
          captain: own,
          crew,
          archived: joinCrew(deps, archived, rows),
          interactions,
          heldComments: new Map(deps.store.heldComments().map((c) => [c.id, c.attempts])),
          asks: deps.store.asksOf(captain.threadId),
          starts,
          taskRows: rows,
          since,
          all,
        });
        if (json) {
          return {
            exitCode: 0,
            stdout: `${JSON.stringify({ ok: true, cursor: status.cursor, counts: status.counts, rows: status.rows })}\n`,
          };
        }
        const now = deps.now();
        const lines = [countsLine(status), ...status.rows.map((row) => rowLine(row, now))];
        return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
      });
    },
  });
}
