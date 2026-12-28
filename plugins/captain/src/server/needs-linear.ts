import type { BbPluginApi, ExperimentalPluginRpcHandlersWithContext } from "@get-bb/plugin-sdk";
import { captainContract } from "../contract/rpc.ts";
import { refuse, type Blocker } from "./output.ts";

/** The last Captain that can move local tasks to Linear, and its instructions for the move. */
const LAST_WITH_MOVE = "b9eb54e457af2fcc08e3b3a2e429124da0f3e35d";
const MOVE_GUIDE = `https://github.com/smsunarto/bb-plugins/blob/${LAST_WITH_MOVE}/plugins/captain/docs/linear-cutover-checklist.md`;

/**
 * All that Captain is on a bb whose Captains still keep their tasks in local
 * Tasks: every command, and Captain settings in the app, says why and how to go on.
 * It writes nothing, so an older Captain finds its data as it left it.
 */
export function registerNeedsLinear(bb: BbPluginApi): void {
  const blocker: Blocker = {
    reason:
      "This version of Captain needs Linear, and the Captains on this bb still keep their tasks in local Tasks. Nothing was changed or deleted",
    fix: `install Captain from commit ${LAST_WITH_MOVE.slice(0, 10)} and move the tasks to Linear with ${MOVE_GUIDE}, then update again; or, to start over on Linear, stop bb and move ${bb.storage.database().name} to another folder`,
  };
  const text = `${blocker.reason}. To go on: ${blocker.fix}`;
  bb.log.warn(text);
  bb.status.needsConfiguration(text);
  bb.cli.register({
    name: "captain",
    summary: "Needs Linear; run any command to see how to go on",
    run: (argv) => refuse("captain", [blocker], argv.includes("--json")),
  });
  const handlers = Object.fromEntries(
    Object.keys(captainContract).map((method) => [
      method,
      () => {
        if (method === "linearProblem") return blocker;
        if (method === "newCaptain" || method === "adopt")
          return { ok: false, blockers: [blocker] };
        // The app shows `linearProblem` in full beside whatever could not load.
        throw new Error(
          "this version needs Linear; Captain settings, Crew models, says how to go on",
        );
      },
    ]),
  );
  bb.rpc.register(
    captainContract,
    handlers as unknown as ExperimentalPluginRpcHandlersWithContext<typeof captainContract>,
  );
}
