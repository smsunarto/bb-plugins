import { defineCli } from "@get-bb/plugin-sdk";
import { archiveCommand } from "./commands/archive.ts";
import { askCommand, askLinkCommand, askResolveCommand, askShowCommand } from "./commands/ask.ts";
import { claimCommand, createCommand, releaseCommand } from "./commands/create.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { driveReadCommand, driveWriteCommand } from "./commands/drive.ts";
import { iconCommand } from "./commands/icon.ts";
import { newCommand } from "./commands/new.ts";
import { dispatchCommand } from "./commands/dispatch.ts";
import { repoAddCommand, repoRemoveCommand } from "./commands/repo.ts";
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
import { tellCommand } from "./commands/tell.ts";
import { verdictCommand } from "./commands/verdict.ts";

/** `bb captain …`: text output ids first by default, one compact object with `--json`. */
export function captainCli(deps: CommandDeps) {
  return defineCli({
    name: "captain",
    summary: "Run a Captain thread that directs crew threads across repos",
    commands: {
      new: newCommand(deps),
      archive: archiveCommand(deps),
      "repo add": repoAddCommand(deps),
      "repo remove": repoRemoveCommand(deps),
      "drive read": driveReadCommand(deps),
      "drive write": driveWriteCommand(deps),
      create: createCommand(deps),
      claim: claimCommand(deps),
      release: releaseCommand(deps),
      dispatch: dispatchCommand(deps),
      verdict: verdictCommand(deps),
      tell: tellCommand(deps),
      ask: askCommand(deps),
      "ask link": askLinkCommand(deps),
      "ask resolve": askResolveCommand(deps),
      "ask show": askShowCommand(deps),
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
