import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import type { CommandDeps } from "./commands/deps.ts";
import { listChildren, readCrew, type CrewThread } from "./crew.ts";
import { bodyHash, DEFAULT_ROUTINES } from "./default-routines.ts";
import { attempt, type Work } from "./effects.ts";
import { DETACHED, type CrewRow } from "./issues.ts";
import { crewState } from "./status.ts";

/**
 * Whether a default daily crew sweep has anything for the Captain to judge.
 * Only a clear no skips the wake: what to do about a row stays the Captain's
 * call, so each check errs towards sending.
 */

export type SweepDeps = Pick<CommandDeps, "store" | "issues" | "now"> & {
  bb: Pick<BbPluginApi, "sdk">;
  driveDir: (captainId: string) => string | null;
};

const finished = (row: CrewRow) => row.task.status === "done" || row.task.status === "canceled";

/**
 * Tasks leaves out a task it cannot load, such as one still warming or
 * archived in Linear, which must not read as finished.
 */
function requireAllRead(
  deps: SweepDeps,
  captainId: string,
  threadIds: readonly string[],
  rows: readonly CrewRow[],
) {
  const read = new Set(rows.map((row) => `${row.threadId} ${row.task.id}`));
  const missing = deps.store
    .issueThreadsOf(threadIds)
    .find(
      (link) =>
        link.captainId === captainId &&
        link.liveStatus !== DETACHED &&
        !read.has(`${link.threadId} ${link.taskId}`),
    );
  if (missing) throw new Error(`${missing.taskKey} not loaded`);
}

const crewNeedsCleanup = Effect.fnUntraced(function* (deps: SweepDeps, captainId: string) {
  const crew = yield* readCrew(deps, captainId);
  const ids = crew.map(({ thread }) => thread.id);
  yield* attempt(() =>
    requireAllRead(
      deps,
      captainId,
      ids,
      crew.flatMap(({ rows }) => rows),
    ),
  );
  const finals = new Set(
    deps.store
      .latestReports(ids)
      .filter(({ firstLine }) => firstLine?.startsWith("Final:"))
      .map(({ commentId }) => commentId),
  );
  const needsCaptain = (member: CrewThread) => {
    const row = member.rows[0];
    if (row !== undefined && finished(row)) return true;
    switch (crewState(member, deps.now())) {
      case "working":
      case "waiting":
      // The user's to continue.
      case "stopped":
        return false;
      case "idle":
        // A child on no task, such as a side chat, owes no report.
        return row !== undefined && !finals.has(row.lastNotifyingComment?.id ?? null);
      default:
        return true;
    }
  };
  return crew.some(needsCaptain);
});

/** A live checkout, or a task crew worked on that is not finished: its branch, PR or ship ask. */
const workCanLag = Effect.fnUntraced(function* (deps: SweepDeps, captainId: string) {
  if (yield* attempt(() => namesLiveCheckout(deps.driveDir(captainId)))) return true;
  const live = yield* listChildren(deps.bb, captainId, false);
  const ids = [
    ...new Set([
      ...live.map((thread) => thread.id),
      ...deps.store.crewRolesOf(captainId).map((crew) => crew.threadId),
    ]),
  ];
  const rows = yield* deps.issues.read(ids, captainId);
  yield* attempt(() => requireAllRead(deps, captainId, ids, rows));
  return rows.some((row) => !finished(row));
});

/** Any mention counts: a Captain may describe a live checkout without the `Live checkout:` line. */
function namesLiveCheckout(driveDir: string | null): boolean {
  if (driveDir === null) throw new Error("Drive unavailable");
  const dir = join(driveDir, "repos");
  if (!existsSync(dir)) return false;
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .some((name) => /live checkout/iu.test(readFileSync(join(dir, name), "utf8")));
}

const SWEEPS: Readonly<Record<string, (deps: SweepDeps, captainId: string) => Work<boolean>>> = {
  "stuck-crew-cleanup": crewNeedsCleanup,
  "rebase-crew-work": workCanLag,
};

/** The check for a routine still on a released default body; an edited or custom routine has none. */
export function sweepFor(instruction: string) {
  const hash = bodyHash(instruction);
  const spec = DEFAULT_ROUTINES.find(({ released }) => released.includes(hash));
  return spec && SWEEPS[spec.key];
}
