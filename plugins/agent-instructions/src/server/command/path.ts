import { cliCommand } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import type { Run } from "../services.ts";
import { SourceStore } from "../source/store.ts";
import { MirrorSync } from "../sync/mirror-sync.ts";
import { Targets } from "../targets.ts";

export const pathCommand = (run: Run) =>
  cliCommand({
    summary: "Print the editable agent-instructions folder path on this machine (or --host)",
    options: {
      host: {
        type: "string",
        placeholder: "host-id",
        description: "Target host id. Defaults to the calling thread's host, or the server host",
      },
      json: { type: "boolean", description: "Print the result as JSON" },
    },
    run: ({ options }, { threadId }) =>
      run(
        Effect.gen(function* () {
          const { source } = yield* SourceStore;
          const targets = yield* Targets;
          const sync = yield* MirrorSync;
          const hostId = options.host ?? (yield* targets.callerEnvironment(threadId))?.hostId;
          const editable = yield* sync.editablePath(hostId);
          // Edits made while the source guard blocks boot are neither published nor synced.
          const blocked = source.blocked();
          const warning =
            blocked === null
              ? {}
              : { stderr: `Warning: do not edit this folder yet. ${blocked}\n` };
          if (options.json) {
            const body = { ...editable, ...(blocked === null ? {} : { blocked }) };
            return { exitCode: 0, stdout: `${JSON.stringify(body, null, 2)}\n`, ...warning };
          }
          return { exitCode: 0, stdout: `${editable.path}\n`, ...warning };
        }),
      ),
  });
