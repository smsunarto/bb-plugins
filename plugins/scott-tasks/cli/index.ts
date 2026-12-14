import { nativeCli } from "./native";
import type { Cache } from "../v2/cache";
import { cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { registerHandlers, type TasksApiStore } from "../api";
import { attachmentCommands } from "./attachments";
import { dispatchCommands } from "./dispatch";
import { folderCommands } from "./folders";
import { detail } from "./format";
import { labelCommands } from "./labels";
import { presetCommands } from "./presets";
import { projectCommands } from "./projects";
import { seedDemo } from "./seed";
import { CliError, JSON_OPTION, guard, type CliDeps } from "./shared";
import { taskCommands } from "./tasks";

interface PluginStatus {
  name: string;
  version: string;
}

export function registerTasksCli(
  bb: BbPluginApi,
  store: TasksApiStore,
  status: PluginStatus,
  current: () => Cache | undefined = () => undefined,
): void {
  const deps: CliDeps = { bb, store, domain: registerHandlers(bb, store) };
  const local = defineCli({
    name: "tasks",
    summary: "Create and manage task-tracker projects, tasks, labels, and comments",
    description:
      "Tasks are addressed by key (ABC-12) or ULID. --project takes a tracker project prefix or id, never a bb project id (proj_...).",
    commands: {
      status: cliCommand({
        summary: "Show the Tasks plugin name and version",
        description:
          "Plugin health only. To filter tasks by workflow status run bb tasks list --status <status>; to change one run bb tasks update <key-or-id> --status <status>.",
        options: { json: JSON_OPTION },
        run(input) {
          return {
            exitCode: 0,
            stdout: input.options.json
              ? JSON.stringify(status)
              : `${status.name} ${status.version}`,
          };
        },
      }),
      ...projectCommands(deps),
      ...folderCommands(deps),
      ...taskCommands(deps),
      ...labelCommands(deps),
      ...attachmentCommands(deps),
      ...presetCommands(deps),
      ...dispatchCommands(deps),
      "seed-demo": cliCommand({
        summary: "Create sample folders, projects, labels, tasks, and comments",
        options: {
          yes: {
            type: "boolean",
            description: "Confirm writing sample data into this workspace",
          },
          json: JSON_OPTION,
        },
        run(input, ctx) {
          return guard(async () => {
            if (!input.options.yes) {
              throw new CliError("seed-demo creates sample data; re-run with --yes", {
                code: "confirmation_required",
              });
            }
            const result = await seedDemo(deps.domain, ctx.projectId);
            return input.options.json
              ? JSON.stringify(result)
              : detail([
                  ["Folders", result.foldersCreated],
                  ["Projects", result.projectsCreated],
                  ["Labels", result.labelsCreated],
                  ["Tasks", result.tasksCreated],
                  ["Comments", result.commentsCreated],
                  ["BB project", result.linkedBbProjectId ?? "-"],
                ]);
          });
        },
      }),
    },
  });
  const native = nativeCli(bb, deps.domain, current);
  bb.cli.register({
    ...local,
    run(argv, ctx) {
      return (current() && argv[0] !== "status" ? native : local).run(argv, ctx);
    },
  });
}
