import { blockOf } from "../../shared/block.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import type { AgentInstructionsContext } from "../lib/context.ts";

export function catalogCommand(ctx: AgentInstructionsContext) {
  return cliCommand({
    summary:
      "Show the global cross-project skills, global docs, and sync conflicts in the source folder",
    options: { json: { type: "boolean", description: "Print the catalog as JSON" } },
    async run({ options }) {
      await ctx.store.reloadFromDisk("disk");
      const listing = ctx.store.listing();
      const { revision, sourcePath, conflicts, blocked, readOnly } = listing;
      const docs = listing.docs.map(({ id, name, enabled, characters }) => ({
        id,
        name,
        enabled,
        characters,
      }));
      // `skills()` adds validity and sizes that the listing leaves to the app.
      const skills = ctx.store.skills();
      const note = blocked === undefined ? {} : { stderr: `Blocked: ${blocked}\n` };
      if (options.json) {
        const body = {
          ...blockOf({ blocked, readOnly }),
          revision,
          sourcePath,
          docs,
          skills,
          conflicts,
        };
        return { exitCode: 0, stdout: `${JSON.stringify(body, null, 2)}\n`, ...note };
      }
      if (skills.length === 0 && docs.length === 0 && conflicts.length === 0)
        return { exitCode: 0, stdout: "The catalog is empty\n", ...note };
      const lines = [
        `Revision ${revision}  (${sourcePath})`,
        ...docs.map(
          (d) => `doc   ${d.id}  ${d.name}, ${d.characters} characters${d.enabled ? "" : " [off]"}`,
        ),
        ...skills.map(
          (s) =>
            `skill ${s.name}  ${s.files} files, ${(s.bytes / 1024).toFixed(0)} KiB${s.enabled ? "" : " [off]"}${s.error ? `  [invalid: ${s.error}]` : ""}`,
        ),
        ...conflicts.map((c) => `conflict  ${c}`),
      ];
      return { exitCode: 0, stdout: `${lines.join("\n")}\n`, ...note };
    },
  });
}
