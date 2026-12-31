import { cliCommand } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { Hosts } from "../hosts.ts";
import { DevinPublisher } from "../publish/devin.ts";
import type { Run } from "../services.ts";
import { SourceStore } from "../source/store.ts";
import { MirrorSync } from "../sync/mirror-sync.ts";

export const syncCommand = (run: Run) =>
  cliCommand({
    summary: "Reconcile the server source folder with connected host editable mirrors",
    options: {
      host: {
        type: "string",
        placeholder: "host-id",
        description: "Reconcile only this connected remote host (defaults to all connected hosts)",
      },
      json: { type: "boolean", description: "Print the sync status as JSON" },
    },
    run: ({ options }) =>
      run(
        Effect.gen(function* () {
          const { source } = yield* SourceStore;
          const sync = yield* MirrorSync;
          const devin = yield* DevinPublisher;
          const { primaryId } = yield* Hosts;
          const hosts = yield* sync.syncNow(options.host);
          // The server's own Devin config syncs here only when this run covered it.
          if (options.host === undefined || options.host === (yield* primaryId)) yield* devin.run;
          const conflicts = source.conflicts();
          const exitCode = hosts.some((host) => host.lastError !== null) ? 1 : 0;
          if (options.json) {
            const body = { sourcePath: source.sourceDir, hosts, conflicts };
            return { exitCode, stdout: `${JSON.stringify(body, null, 2)}\n` };
          }
          const none = options.host
            ? `Mirrors: host ${options.host} is not a connected remote host`
            : "Mirrors: no connected remote hosts";
          const lines = [
            `Source: ${source.sourceDir}`,
            ...(hosts.length === 0 ? [none] : []),
            ...hosts.map(
              ({ hostName, hostId, lastError, mirrorDir }) =>
                `Mirror ${hostName} (${hostId}): ${lastError ? `error — ${lastError}` : (mirrorDir ?? "synced")}`,
            ),
            ...(conflicts.length > 0 ? [`Conflicts (${conflicts.length}):`] : []),
            ...conflicts.map((path) => `  ${path}`),
          ];
          return { exitCode, stdout: `${lines.join("\n")}\n` };
        }),
      ),
  });
