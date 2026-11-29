import { cliCommand } from "@get-bb/plugin-sdk";
import { handlers as delegationHandlers } from "../delegate";
import { PARENT_NOTIFICATIONS } from "../delegate/contract";
import { table } from "./format";
import {
  CliError,
  JSON_OPTION,
  KEY_POSITIONAL,
  guard,
  listPresets,
  resolveInvokingThreadId,
  resolvePreset,
  resolveTask,
  type CliDeps,
} from "./shared";

export function dispatchCommands({ bb, store, domain }: CliDeps) {
  return {
    dispatch: cliCommand({
      summary: "Dispatch a task to a new agent thread",
      aliases: ["delegate"],
      suggestFor: ["start", "run", "spawn"],
      positionals: [KEY_POSITIONAL],
      options: {
        preset: {
          type: "string",
          required: true,
          placeholder: "name-or-id",
          description: "Dispatch preset name or id; run bb tasks preset list to see them",
        },
        instructions: {
          type: "string",
          placeholder: "text",
          aliases: ["extra-instructions"],
          description: "Extra instructions for this dispatch only",
        },
        "parent-thread": {
          type: "string",
          placeholder: "thread-id",
          description:
            "Spawn the thread as this thread's child, so bb reports its turns there, as in --parent-thread $BB_THREAD_ID",
        },
        "parent-notifications": {
          type: "enum",
          values: PARENT_NOTIFICATIONS,
          description:
            "Which child turns bb reports to the parent: auto (every turn), stuck (only when it needs help) or off; needs --parent-thread",
        },
        "base-branch": {
          type: "string",
          placeholder: "branch",
          description:
            "Start a new worktree from this branch, overriding the preset's environment for this dispatch",
        },
        json: JSON_OPTION,
      },
      run(input) {
        return guard(async () => {
          const parentThreadId = input.options["parent-thread"];
          if (input.options["parent-notifications"] !== undefined && parentThreadId === undefined) {
            throw new CliError("--parent-notifications requires --parent-thread", {
              code: "missing_required",
            });
          }
          if (parentThreadId !== undefined && !parentThreadId.startsWith("thr_")) {
            throw new CliError('parentThreadId: must start with "thr_"', {
              code: "invalid_thread_id",
            });
          }
          const rawBaseBranch = input.options["base-branch"];
          const baseBranch = rawBaseBranch === undefined ? undefined : rawBaseBranch.trim();
          if (rawBaseBranch !== undefined && !baseBranch) {
            throw new CliError("baseBranch: must not be blank");
          }
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const preset = resolvePreset(await listPresets(domain), input.options.preset);
          const result = await delegationHandlers(bb, store).delegate({
            taskId: task.id,
            presetId: preset.id,
            extraInstructions: input.options.instructions,
            parentThreadId,
            parentNotifications: input.options["parent-notifications"],
            baseBranch,
          });
          return input.options.json ? JSON.stringify({ task, preset, ...result }) : result.threadId;
        });
      },
    }),

    attach: cliCommand({
      summary: "Attach an existing agent thread to a task",
      positionals: [KEY_POSITIONAL],
      options: {
        thread: {
          type: "string",
          placeholder: "thread-id",
          aliases: ["thread-id"],
          description: "Thread to attach; defaults to the invoking thread",
        },
        json: JSON_OPTION,
      },
      run(input, ctx) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const threadId = resolveInvokingThreadId(input.options.thread, ctx);
          const result = await delegationHandlers(bb, store).taskThreadsAttach({
            taskId: task.id,
            threadId,
          });
          return input.options.json
            ? JSON.stringify({ task, ...result })
            : `Attached ${result.threadId} to ${task.key}`;
        });
      },
    }),

    detach: cliCommand({
      summary: "Detach an agent thread from a task",
      positionals: [KEY_POSITIONAL],
      options: {
        thread: {
          type: "string",
          placeholder: "thread-id",
          aliases: ["thread-id"],
          description: "Thread to detach; defaults to the invoking thread",
        },
        json: JSON_OPTION,
      },
      run(input, ctx) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const threadId = resolveInvokingThreadId(input.options.thread, ctx);
          const result = await delegationHandlers(bb, store).taskThreadsDetach({
            taskId: task.id,
            threadId,
          });
          return input.options.json
            ? JSON.stringify({ task, ...result })
            : `Detached ${result.threadId} from ${task.key}`;
        });
      },
    }),

    threads: cliCommand({
      summary: "List agent threads attached to a task",
      positionals: [KEY_POSITIONAL],
      options: { json: JSON_OPTION },
      run(input) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const result = await domain.listTaskThreads({ taskId: task.id });
          return input.options.json
            ? JSON.stringify({ task, taskThreads: result.taskThreads })
            : table(
                ["THREAD", "STATUS", "PRESET", "TITLE"],
                result.taskThreads.map((thread) => [
                  thread.threadId,
                  thread.liveStatus,
                  thread.presetName,
                  thread.title,
                ]),
                "No attached threads.",
              );
        });
      },
    }),
  };
}
