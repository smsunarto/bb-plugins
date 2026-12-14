import { migrate, operation, type Action } from "../cutover.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import { readCallerFile } from "../caller.ts";
import { render, refuseWith } from "../output.ts";
import { JSON_OPTION, type CommandDeps } from "./deps.ts";

export function migrateCommand(deps: CommandDeps, apply: boolean) {
  return cliCommand({
    summary: apply
      ? "Apply verified Captain references"
      : "Audit Captain references without writing",
    options: {
      manifest: {
        type: "string",
        required: true,
        placeholder: "path",
        description: "Version 1 JSON manifest",
      },
      export: {
        type: "string",
        required: true,
        placeholder: "path",
        description: "Sealed NDJSON export",
      },
      json: JSON_OPTION,
    },
    async run(input, ctx) {
      const [manifest, raw] = await Promise.all([
        readCallerFile(deps.bb, ctx, input.options.manifest, Infinity),
        readCallerFile(deps.bb, ctx, input.options.export, Infinity),
      ]);
      try {
        const data = await deps.store.cutover.exclusive(() => migrate(deps, manifest, raw, apply));
        return render(
          [
            {
              id: "migration",
              ok: true,
              state: apply ? "applied" : "verified",
              detail: JSON.stringify(data),
              data,
            },
          ],
          input.options.json,
        );
      } catch (error) {
        refuseWith(String(error), "check the frozen export, manifest and local references");
      }
    },
  });
}

export function cutoverCommand(d: CommandDeps, action: Action) {
  return cliCommand({
    summary: "Cutover " + action,
    options: {
      json: JSON_OPTION,
      ...(action === "switch"
        ? { mode: { type: "string" as const, required: true, description: "v1 or v2" } }
        : {}),
    },
    async run(input) {
      try {
        const data = await d.store.cutover.exclusive(() =>
          operation(d, action, String(input.options.mode)),
        );
        return {
          exitCode: 0,
          stdout: JSON.stringify(data, null, input.options.json ? 0 : 2) + "\n",
        };
      } catch (error) {
        refuseWith(String(error), "inspect bb captain migrate inventory and maintenance status");
      }
    },
  });
}
