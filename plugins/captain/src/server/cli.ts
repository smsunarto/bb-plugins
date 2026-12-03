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
import { milestoneCommand, reportCommand } from "./commands/report.ts";
import { repoAddCommand, repoRemoveCommand } from "./commands/repo.ts";
import { migrateCommand } from "./commands/migrate.ts";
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
import type { Owners } from "./overview.ts";

/** `bb captain …`: text output ids first by default, one compact object with `--json`. */
export function captainCli(deps: CommandDeps, owners: Owners) {
  return defineCli({
    name: "captain",
    summary: "Run a Captain thread that directs crew threads across repos",
    commands: {
      new: newCommand(deps),
      archive: archiveCommand(deps),
      "repo add": repoAddCommand(deps),
      "repo remove": repoRemoveCommand(deps),
      migrate: migrateCommand(deps),
      "drive read": driveReadCommand(deps),
      "drive write": driveWriteCommand(deps),
      create: createCommand(deps),
      claim: claimCommand(deps),
      release: releaseCommand(deps),
      dispatch: dispatchCommand(deps),
      verdict: verdictCommand(deps),
      report: reportCommand(deps),
      milestone: milestoneCommand(deps),
      "task list": taskListCommand(deps, owners),
      "task show": taskShowCommand(deps),
      "task status": taskStatusCommand(deps),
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
    },
  });
}
