import { cliCommand } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { blockOf } from "../../core/block.ts";
import type { Run } from "../services.ts";
import { SourceStore } from "../source/store.ts";

export const catalogCommand = (run: Run) =>
  cliCommand({
    summary:
      "Show the global cross-project skills, global docs, and sync conflicts in the source folder",
    options: { json: { type: "boolean", description: "Print the catalog as JSON" } },
    run: ({ options }) =>
      run(
        Effect.gen(function* () {
          const store = yield* SourceStore;
          yield* store.reload;
          const listing = store.source.listing();
          const { revision, sourcePath, conflicts, blocked, readOnly } = listing;
          const docs = listing.docs.map(({ id, name, enabled, characters }) => ({
            id,
            name,
            enabled,
            characters,
          }));
          // The listing leaves out the sizes and errors, which only this command shows.
          const skills = store.source
            .skills()
            .map(({ name, description, enabled, valid, error, files, treeSha }) => ({
              name,
              description,
              enabled,
              valid,
              error,
              files: files.length,
              bytes: files.reduce((sum, file) => sum + file.size, 0),
              treeSha,
            }));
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
          const off = (enabled: boolean) => (enabled ? "" : " [off]");
          const lines = [
            `Revision ${revision}  (${sourcePath})`,
            ...docs.map(
              (d) => `doc   ${d.id}  ${d.name}, ${d.characters} characters${off(d.enabled)}`,
            ),
            ...skills.map(
              (s) =>
                `skill ${s.name}  ${s.files} files, ${(s.bytes / 1024).toFixed(0)} KiB${off(s.enabled)}${s.error ? `  [invalid: ${s.error}]` : ""}`,
            ),
            ...conflicts.map((path) => `conflict  ${path}`),
          ];
          return { exitCode: 0, stdout: `${lines.join("\n")}\n`, ...note };
        }),
      ),
  });
