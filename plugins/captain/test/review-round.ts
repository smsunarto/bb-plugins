import { execFileSync } from "node:child_process";
import { expect } from "vitest";
import type { BaseMove, BaseMoveResult } from "../src/server/base-move.ts";
import {
  captainSession,
  expectCliOk,
  makeShipProvider,
  writeDrive,
  SERVER_HOST,
} from "./test-host.ts";
export const key = "BBP-1",
  H1 = "a".repeat(40),
  H2 = "c".repeat(40);
export const checks = { checkEvidence: ["Captain ran tests against the reviewed head"] };
export const finding = (id: string) => ({
  id,
  severity: "high",
  blocker: true,
  detail: "repro " + id,
});
export async function setup(remote = "yes", stack?: "standalone" | "implement") {
  const parent = "scott/parent-branch";
  const live = {
    parent: "e".repeat(40) as string | null,
    head: H1,
    base: "b".repeat(40),
    pr: true,
    prHead: "",
    repo: "org/a",
    pushed: true,
    move: false,
    baseMove: "clean" as BaseMoveResult | Error,
    baseMoves: [] as BaseMove[],
  };
  const readPr = async () =>
    live.pr
      ? {
          number: 1,
          title: "review",
          url: "https://github.com/" + live.repo + "/pull/1",
          state: "draft" as const,
          baseBranch: "main",
          headSha: live.prHead || live.head,
        }
      : null;
  const s = await captainSession({
    tasks: [{ key, description: (stack ? "" : "Target branch: main\n") + "Remote: " + remote }],
    shipData: makeShipProvider({
      readBranchHead: async (_, b) =>
        b === parent ? live.parent : b === "main" ? live.base : live.pushed ? live.head : null,
      readBaseMove: async (_, move) => {
        live.baseMoves.push(move);
        if (live.baseMove instanceof Error) throw live.baseMove;
        return live.baseMove;
      },
      findPullRequestForHead: readPr,
      readPullRequest: readPr,
      readCompare: async (...args) => {
        if (live.move) live.head = H2;
        return makeShipProvider().readCompare(...args);
      },
    }),
  });
  const { host, captainId, as, run, dispatch } = s;
  const task = host.tasks.tasks[0]!;
  const branch = "feature";
  writeDrive(
    host,
    captainId,
    "repos/BBP.md",
    "Repo: " + (remote === "direct ship" ? "smsunarto/a" : "org/a"),
  );
  if (remote === "none") {
    const repo = localReviewRepo(s);
    live.base = repo.base;
    live.head = repo.head;
    live.pr = live.pushed = false;
  }
  const impl = await dispatch(
    key,
    "Implement",
    stack === "implement" ? ["--base-branch", parent] : [],
  );
  host.updateThread(impl, { environmentBranchName: branch });
  const rev = await dispatch(
    key,
    "Review",
    stack === "implement" ? [] : ["--base-branch", branch, "--baseline", stack ? parent : "main"],
  );
  const store = () => host.server.store;
  const round = () => store().reviewRound(captainId, task.id)!;
  const update = (data: unknown) =>
    as(["round", "update", key, "--head", round().currentSha, "--data", JSON.stringify(data)]);
  const updateOk = async (data: unknown) => expectCliOk(await update(data));
  const report = async (id = rev, extra = "", count = 0) => {
    expectCliOk(
      await run(
        ["report", key, "--body", "Final: " + count + " findings at " + live.head + extra],
        id,
      ),
    );
    return store().latestReviewReport(captainId, task.id, id)!.token!;
  };
  const pass = (token: string, ship = false, head = live.head) =>
    as([
      "verdict",
      key,
      "review",
      "passed",
      "--head",
      head,
      "--report",
      token,
      ...(ship ? ["--ship"] : []),
    ]);
  const tell = () => as(["tell", key, "--role", "Review", "--message", "IMPLEMENT CLAIM"]);
  const untouched = async () => {
    await host.reload();
    expect(store().verdictsOf([task.id]).get(task.id) ?? []).toEqual([]);
    expect(store().asksOf(captainId)).toEqual([]);
    expect(task.status).toBe("in_progress");
  };
  /** Commit on a branch of the `Remote: none` checkout, and return the new commit. */
  const commitOn = (name: string, ...args: string[]) => {
    const git = (...rest: string[]) =>
      execFileSync("git", rest, { cwd: host.storageRoot, encoding: "utf8" }).trim();
    git("switch", "--quiet", name);
    git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--quiet", ...args);
    return git("rev-parse", "HEAD");
  };
  return {
    ...s,
    commitOn,
    task,
    live,
    impl,
    rev,
    round,
    update,
    updateOk,
    report,
    pass,
    tell,
    untouched,
    store,
  };
}

export function localReviewRepo({ host, captainId }: Awaited<ReturnType<typeof captainSession>>) {
  const branch = "feature";
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: host.storageRoot, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  );
  git("switch", "-c", branch);
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "feature",
  );
  host.projectSources.set(host.server.registry.get(captainId)!.repos[0]!.bbProjectId, [
    { hostId: SERVER_HOST, isDefault: true, path: host.storageRoot },
  ]);
  return { git, base: git("rev-parse", "main"), head: git("rev-parse", "HEAD") };
}
