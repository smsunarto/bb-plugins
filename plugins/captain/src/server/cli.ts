import { ackCommand } from "./commands/ack.ts";
import { roundCommand } from "./commands/round.ts";
import { cutoverCommand, migrateCommand } from "./commands/migrate.ts";
import {
  decisionCommand,
  dropCommentCommand,
  maintenanceCommand,
  type Policy,
} from "./maintenance.ts";
import {
  roleShowCommand,
  roleSetCommand,
  roleImportCommand,
  roleRollbackCommand,
} from "./commands/role.ts";
import { guard, refuseWith } from "./output.ts";
import { switchModelCommand } from "./commands/switch-model.ts";
import { defineCli } from "@get-bb/plugin-sdk";
import { archiveCommand } from "./commands/archive.ts";
import { askBindCommand, askCommand, askResolveCommand, askShowCommand } from "./commands/ask.ts";
import { claimCommand, createCommand, releaseCommand } from "./commands/create.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { driveReadCommand, driveWriteCommand } from "./commands/drive.ts";
import { iconCommand } from "./commands/icon.ts";
import { newCommand } from "./commands/new.ts";
import { postClearCommand, postCommand } from "./commands/post.ts";
import { dispatchCommand } from "./commands/dispatch.ts";
import { milestoneCommand, reportCommand, reportShowCommand } from "./commands/report.ts";
import {
  repoListCommand,
  repoBindCommand,
  repoAddCommand,
  repoRemoveCommand,
} from "./commands/repo.ts";
import {
  routineAddCommand,
  routineFireCommand,
  routineListCommand,
  routinePauseCommand,
  routineRemoveCommand,
  routineResumeCommand,
  routineRunCommand,
  routineShowCommand,
  routineUpdateCommand,
} from "./commands/routine.ts";
import { statusCommand } from "./commands/status.ts";
import { taskListCommand, taskShowCommand, taskStatusCommand } from "./commands/task.ts";
import { tellCommand } from "./commands/tell.ts";
import { verdictCommand } from "./commands/verdict.ts";

/** `bb captain …`: text output ids first by default, one compact object with `--json`. */
export function captainCli(deps: CommandDeps) {
  const commands: Record<
    keyof typeof commandPolicies,
    import("@get-bb/plugin-sdk").PluginCliCommand
  > = {
    "migrate dry-run": migrateCommand(deps, false),
    "migrate inventory": cutoverCommand(deps, "inventory"),
    "migrate switch": cutoverCommand(deps, "switch"),
    "migrate canary": cutoverCommand(deps, "canary"),
    "migrate recover": cutoverCommand(deps, "recover"),
    "migrate rollback": cutoverCommand(deps, "rollback"),
    "migrate apply": migrateCommand(deps, true),
    "maintenance drop-comment": dropCommentCommand(deps),
    "maintenance decision open": decisionCommand(deps, "open"),
    "maintenance decision approve": decisionCommand(deps, "approve"),
    "maintenance decision reject": decisionCommand(deps, "reject"),
    "maintenance decision list": decisionCommand(deps, "list"),
    "maintenance status": maintenanceCommand(deps, "status"),
    "maintenance on": maintenanceCommand(deps, "on"),
    "maintenance off": maintenanceCommand(deps, "off"),
    "role show": roleShowCommand(deps),
    "role set": roleSetCommand(deps),
    "role import": roleImportCommand(deps),
    "role rollback": roleRollbackCommand(deps),
    new: newCommand(deps),
    "switch-model": switchModelCommand(deps),
    archive: archiveCommand(deps),
    "repo list": repoListCommand(deps),
    "repo bind": repoBindCommand(deps),
    "repo add": repoAddCommand(deps),
    "repo remove": repoRemoveCommand(deps),
    "drive read": driveReadCommand(deps),
    "drive write": driveWriteCommand(deps),
    create: createCommand(deps),
    claim: claimCommand(deps),
    release: releaseCommand(deps),
    dispatch: dispatchCommand(deps),
    "round show": roundCommand(deps, "show"),
    "round update": roundCommand(deps, "update"),
    "round rescope": roundCommand(deps, "rescope"),
    verdict: verdictCommand(deps),
    report: reportCommand(deps),
    "report show": reportShowCommand(deps),
    milestone: milestoneCommand(deps),
    "task list": taskListCommand(deps),
    "task show": taskShowCommand(deps),
    "task status": taskStatusCommand(deps),
    ack: ackCommand(deps),
    tell: tellCommand(deps),
    ask: askCommand(deps),
    "ask bind": askBindCommand(deps),
    "ask resolve": askResolveCommand(deps),
    "ask show": askShowCommand(deps),
    post: postCommand(deps),
    "post clear": postClearCommand(deps),
    status: statusCommand(deps),
    "routine add": routineAddCommand(deps),
    "routine list": routineListCommand(deps),
    "routine show": routineShowCommand(deps),
    "routine update": routineUpdateCommand(deps),
    "routine pause": routinePauseCommand(deps),
    "routine resume": routineResumeCommand(deps),
    "routine run": routineRunCommand(deps),
    "routine remove": routineRemoveCommand(deps),
    "routine fire": routineFireCommand(deps),
    icon: iconCommand(deps),
  };
  for (const [name, command] of Object.entries(commands)) {
    const run = command.run;
    const policy = commandPolicies[name as keyof typeof commands];
    command.run = (input, ctx) =>
      guard("captain " + name, Boolean(input.options.json), () =>
        deps.store.guarded(policy, () => {
          if (input.options.issue !== undefined && !deps.native)
            refuseWith("--issue is native mode only", "use a task key");
          return run(input, ctx);
        }),
      );
  }
  return defineCli({
    name: "captain",
    summary: "Run a Captain thread that directs crew threads across repos",
    commands,
  });
}
export const commandPolicies = {
  "migrate dry-run": "allow",
  "migrate inventory": "allow",
  "migrate switch": "allow",
  "migrate canary": "allow",
  "migrate recover": "allow",
  "migrate rollback": "allow",
  "migrate apply": "allow",
  "maintenance drop-comment": "freeze",
  "maintenance decision open": "allow",
  "maintenance decision approve": "allow",
  "maintenance decision reject": "allow",
  "maintenance decision list": "allow",
  "maintenance status": "allow",
  "maintenance on": "allow",
  "maintenance off": "allow",
  "role show": "allow",
  "role set": "freeze",
  "role import": "freeze",
  "role rollback": "freeze",
  new: "freeze",
  "switch-model": "freeze",
  archive: "freeze",
  "repo list": "allow",
  "repo bind": "freeze",
  "repo add": "freeze",
  "repo remove": "freeze",
  "drive read": "allow",
  "drive write": "allow",
  create: "freeze",
  claim: "freeze",
  release: "freeze",
  dispatch: "freeze",
  "round show": "allow",
  "round update": "freeze",
  "round rescope": "freeze",
  verdict: "freeze",
  report: "freeze",
  "report show": "allow",
  milestone: "freeze",
  "task list": "allow",
  "task show": "allow",
  "task status": "freeze",
  ack: "freeze",
  tell: "freeze",
  ask: "freeze",
  "ask bind": "allow",
  "ask resolve": "record",
  "ask show": "allow",
  post: "allow",
  "post clear": "allow",
  status: "allow",
  "routine add": "freeze",
  "routine list": "allow",
  "routine show": "allow",
  "routine update": "freeze",
  "routine pause": "freeze",
  "routine resume": "freeze",
  "routine run": "freeze",
  "routine remove": "freeze",
  "routine fire": "record",
  icon: "allow",
} satisfies Record<string, Policy>;
