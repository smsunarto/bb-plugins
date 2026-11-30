import { cliCommand } from "@get-bb/plugin-sdk";
import type { AgentInstructionsContext } from "../lib/context.ts";
import { callerHost } from "../lib/targets.ts";

export function pathCommand(ctx: AgentInstructionsContext) {
  return cliCommand({
    summary: "Print the editable agent-instructions folder path on this machine (or --host)",
    options: {
      host: {
        type: "string",
        placeholder: "host-id",
        description: "Target host id. Defaults to the calling thread's host, or the server host",
      },
      json: { type: "boolean", description: "Print the result as JSON" },
    },
    async run({ options }, context) {
      const hostId = options.host ?? (await callerHost(ctx.bb, context.threadId));
      const resolved = await ctx.sync.editablePathForHost(hostId);
      // Edits made while migration is blocked are neither published nor synced, and could
      // stand in for a source/ that still awaits restore from a backup.
      const blocked = ctx.store.migrationBlocked();
      // Backups and folders set aside by a restore are never deleted for the operator; name them
      // beside the server's source/ they belong to.
      const { backups, strays } =
        resolved.role === "server" ? await ctx.store.leftovers() : { backups: [], strays: [] };
      const notes = [
        ...(blocked === null ? [] : [`Warning: do not edit this folder yet. ${blocked}`]),
        ...(backups.length === 0 ? [] : [`Migration backups beside it: ${backups.join(", ")}`]),
        ...(strays.length === 0
          ? []
          : [`Folders set aside by a restore beside it: ${strays.join(", ")}`]),
      ];
      const warning = notes.length === 0 ? {} : { stderr: `${notes.join("\n")}\n` };
      if (options.json) {
        const body = {
          ...resolved,
          ...(blocked === null ? {} : { blocked }),
          ...(backups.length === 0 ? {} : { backups }),
          ...(strays.length === 0 ? {} : { strays }),
        };
        return { exitCode: 0, stdout: `${JSON.stringify(body, null, 2)}\n`, ...warning };
      }
      return { exitCode: 0, stdout: `${resolved.path}\n`, ...warning };
    },
  });
}
