import { expect, test, vi } from "vite-plus/test";
import { checks, finding, H1, H2, key, setup } from "../../test/review-round.ts";
import {
  captainSession,
  deferred,
  expectCliOk,
  makeShipProvider,
  writeDrive,
  sentTexts,
  MAC_HOST,
  SERVER_HOST,
  sleep,
} from "../../test/test-host.ts";

const H3 = "e".repeat(40);
test("an old disposition cannot close a reopened blocker", async () => {
  const s = await setup();
  await s.report(s.rev, " F1", 1);
  await s.updateOk({ findings: [finding("F1")], dispositions: { F1: "fixed" } });
  s.live.head = H2;
  expectCliOk(await s.tell());
  await s.updateOk(checks);
  const token = await s.report(s.rev, " F1 regressed", 1);
  expect((await s.pass(token, true)).exitCode).toBe(1);
  await s.untouched();
  await s.updateOk({ findings: [{ ...finding("F1"), detail: "still broken" }] });
  await s.host.reload();
  expect(s.round().findings).toMatchObject([
    { id: "F1", detail: "still broken", introduced: 1, reopened: 2 },
  ]);
  expect(s.round().dispositions).toEqual({});
  expect((await s.pass(token)).stderr).toContain("F1");
  await s.updateOk({ dispositions: { F1: "retested and accepted" } });
  expectCliOk(await s.pass(token));
  expect(s.round().dispositions.F1).toEqual({
    reason: "retested and accepted",
    head: H2,
    round: 2,
  });
});
test("a serious final-round recurrence escalates even after a fresh disposition", async () => {
  const s = await setup();
  await s.report(s.rev, " F1", 1);
  await s.updateOk({ findings: [finding("F1")], dispositions: { F1: "fixed" } });
  s.live.head = H2;
  expectCliOk(await s.tell());
  await s.updateOk({ ...checks, finalRound: true });
  const token = await s.report(s.rev, " F1 regressed", 1);
  expect((await s.pass(token, true)).stderr).toContain("bb captain ask");
  await s.updateOk({ dispositions: { F1: "fixed again" } });
  expect((await s.pass(token, true)).stderr).toContain("bb captain ask");
  await s.untouched();
});
test("normalize canonical severities and refuse ambiguous updates atomically", async () => {
  const s = await setup();
  const before = s.round();
  const bad = await s.update({
    ...checks,
    findings: [{ ...finding("F2"), severity: "High (regression)" }],
  });
  expect(bad.exitCode).toBe(1);
  expect(bad.stderr).toContain("critical, high, serious, medium, low, info, p0, p1, p2, p3");
  expect(s.round()).toEqual(before);
  await s.updateOk({ findings: [{ ...finding("F2"), severity: "HiGh" }] });
  expect(s.round().findings[0]?.severity).toBe("high");
});
test("duplicate rescope and unreported intermediate heads keep the reviewed delta", async () => {
  const s = await setup();
  await s.report();
  const base = s.live.base;
  s.live.head = H2;
  s.live.base = "d".repeat(40);
  const rescope = ["round", "rescope", key, "--reason", "rebase"];
  expectCliOk(await s.as(rescope));
  const pinned = s.round();
  await s.host.reload();
  expectCliOk(await s.as(rescope));
  expect(s.round()).toEqual(pinned);
  expectCliOk(await s.tell());
  s.live.head = H3;
  expectCliOk(await s.tell());
  expect(s.round()).toMatchObject({ priorSha: H1, priorBase: base, currentSha: H3 });
  expect(sentTexts(s.host, s.rev).at(-1)).toContain(
    "git range-diff " + base + ".." + H1 + " " + s.live.base + ".." + H3,
  );
});
test("failed tell never commits the proposed scope", async () => {
  const s = await setup();
  await s.report();
  const before = s.round();
  s.live.head = H2;
  s.host.sendFails.add(s.rev);
  expect((await s.tell()).exitCode).toBe(1);
  s.host.sendFails.clear();
  await s.host.reload();
  expect(s.round()).toEqual(before);
  s.live.head = H3;
  expectCliOk(await s.tell());
  expect(s.round()).toMatchObject({ priorSha: H1, currentSha: H3, round: 2 });
});
test.each(["active", "idle"] as const)(
  "adopt %s Review only after scope resolves",
  async (status) => {
    const s = await captainSession({ tasks: [key] });
    const id = "thr_side";
    s.host.addThread({ id, status, environmentBranchName: "feature" });
    const cmd = ["dispatch", key, "--role", "Review", "--thread", id, "--baseline", "main"];
    const task = s.host.tasks.tasks[0]!;
    const store = s.host.server.store;
    expect((await s.as(cmd)).exitCode).toBe(1);
    expect(s.host.threads.get(id)?.parentThreadId).toBeNull();
    expect(store.crewRole(id)).toBeNull();
    expect(store.reviewRound(s.captainId, task.id)).toBeNull();
    expect(s.host.metadata.has(id + " crew")).toBe(false);
    expect(store.issueThreadsOf([id])).toEqual([]);
    writeDrive(s.host, s.captainId, "repos/BBP.md", "Repo: org/a");
    expectCliOk(await s.as(cmd));
    expect(store.reviewRound(s.captainId, task.id)).toMatchObject({
      reviewerThreadId: id,
      standaloneBaseline: "main",
      branch: "feature",
    });
    if (status === "idle")
      expectCliOk(await s.as(["tell", key, "--role", "Review", "--message", "recheck"]));
    expect(sentTexts(s.host, id).at(-1)).toContain("git diff " + "b".repeat(40) + "..." + H1);
  },
);
test.each([true, false])(
  "direct review verifies the pinned branch and base, standalone=%s",
  async (standalone) => {
    const s = await captainSession({
      tasks: [{ key, description: "Remote: direct ship" }],
      shipData: makeShipProvider({ readBranchHead: async (_, b) => (b === "feature" ? H1 : H2) }),
    });
    writeDrive(s.host, s.captainId, "repos/BBP.md", "Repo: smsunarto/a\nTarget branch: release");
    if (!standalone) {
      const impl = await s.dispatch(key, "Implement", ["--base-branch", "release"]);
      s.host.updateThread(impl, { environmentBranchName: "feature" });
    }
    const id = await s.dispatch(
      key,
      "Review",
      standalone ? ["--base-branch", "feature", "--baseline", "release"] : [],
    );
    const task = s.host.tasks.tasks[0]!;
    const store = s.host.server.store;
    expect(store.reviewRound(s.captainId, task.id)?.baseRef).toBe("release");
    const line = `Final: 0 findings at ${H1} on ${H2}`;
    expectCliOk(await s.run(["report", key, "--body", line], id));
    const token = store.latestReviewReport(s.captainId, task.id, id)!.token!;
    expectCliOk(
      await s.as(["round", "update", key, "--head", H1, "--data", JSON.stringify(checks)]),
    );
    const pass = ["verdict", key, "review", "passed", "--head", H1, "--report", token];
    expectCliOk(await s.as(pass));
    expectCliOk(await s.as([...pass, "--ship"]));
    expect(store.ask("a1")?.head).toBe(H1);
  },
);
test("Remote: none refuses a secondary host even with a matching primary checkout", async () => {
  const s = await setup("none");
  expect(s.round().hostId).toBe(SERVER_HOST);
  const before = s.round();
  const project = s.host.server.registry.get(s.captainId)!.repos[0]!.bbProjectId;
  s.host.connectedHosts.add(MAC_HOST);
  s.host.projectSources.set(project, [
    { hostId: MAC_HOST, isDefault: true, path: "/repo" },
    { hostId: SERVER_HOST, isDefault: false, path: s.host.storageRoot },
  ]);
  const result = await s.as([
    "dispatch",
    key,
    "--role",
    "Review",
    "--again",
    "--base-branch",
    "feature",
  ]);
  expect(result.exitCode).toBe(1);
  expect(result.stdout + result.stderr).toContain(
    "Remote: none requires the Review checkout to run on the server host",
  );
  expect(s.round()).toEqual(before);
  const token = await s.report();
  await s.updateOk(checks);
  s.host.updateThread(s.rev, { environmentHostId: MAC_HOST });
  expect((await s.pass(token)).stderr).toContain("server host");
  await s.untouched();
});
test("batch rechecks bound concurrency, coalesce shared bases and isolate a moved target", async () => {
  const keys = Array.from({ length: 7 }, (_, i) => "BBP-" + (i + 1));
  const s = await captainSession({ tasks: keys });
  writeDrive(s.host, s.captainId, "repos/BBP.md", "Repo: org/a");
  const ids = [];
  for (const [i, k] of keys.entries())
    ids.push(
      await s.dispatch(k, "Review", [
        "--base-branch",
        "feature" + i,
        "--baseline",
        i ? "main" : "release",
      ]),
    );
  const provider = s.host.server.ship.provider;
  const info = vi.spyOn(provider, "readRepoInfo");
  let inflight = 0,
    peak = 0;
  const read = vi.spyOn(provider, "readBranchHead").mockImplementation(async (_, ref) => {
    if (ref === "release") return H2;
    if (ref === "main") return "b".repeat(40);
    peak = Math.max(peak, ++inflight);
    await sleep(20);
    inflight--;
    if (ref === "feature1") throw new Error("offline");
    return H2;
  });
  const { result, json } = await s.asJson([
    "tell",
    ...keys,
    "--role",
    "Review",
    "--message",
    "recheck",
  ]);
  expect(result.exitCode).toBe(3);
  expect(json.results.map((x) => x["state"])).toEqual([
    "refused",
    "failed",
    ...Array(5).fill("told"),
  ]);
  expect(peak).toBeLessThanOrEqual(4);
  expect(peak).toBeGreaterThan(1);
  expect(info).toHaveBeenCalledTimes(1);
  expect(read.mock.calls.filter(([, b]) => b === "main")).toHaveLength(1);
  for (const [i, id] of ids.entries()) expect(sentTexts(s.host, id)).toHaveLength(i < 2 ? 0 : 1);
});
test("ship classifies once, refreshes only the three tips and refuses a moved PR", async () => {
  const s = await setup();
  const token = await s.report();
  await s.updateOk(checks);
  const p = s.host.server.ship.provider;
  const info = vi.spyOn(p, "readRepoInfo"),
    find = vi.spyOn(p, "findPullRequestForHead"),
    branch = vi.spyOn(p, "readBranchHead");
  const tip = vi.spyOn(p, "readPullRequest").mockResolvedValueOnce({
    number: 1,
    title: "moved",
    url: "https://github.com/org/a/pull/1",
    state: "draft",
    headSha: H2,
    baseBranch: "main",
  });
  expect((await s.pass(token, true)).exitCode).toBe(1);
  expect(info).toHaveBeenCalledTimes(1);
  expect(find).toHaveBeenCalledTimes(1);
  expect(tip).toHaveBeenCalledTimes(1);
  expect(branch.mock.calls.map(([, ref]) => ref).sort()).toEqual([
    "feature",
    "feature",
    "main",
    "main",
  ]);
  await s.untouched();
});

test("a fixed neighbor cannot cover a recurring finding in the batch count", async () => {
  const s = await setup();
  await s.report(s.rev, " F1 F2", 2);
  await s.updateOk({ findings: [finding("F1"), finding("F2")], dispositions: { F1: "fixed" } });
  s.live.head = H2;
  expectCliOk(await s.tell());
  const token = await s.report(s.rev, " F1 regressed, F2 fixed", 1);
  await s.updateOk({ ...checks, dispositions: { F2: "verified fixed" } });
  await s.host.reload();
  expect((await s.pass(token, true)).stderr).toContain("record all reported");
  await s.untouched();
  await s.updateOk({ findings: [finding("F1")], dispositions: { F1: "verified" } });
  expectCliOk(await s.pass(token));
});

test("a Final without a batch count leaves the previous reviewed head intact", async () => {
  const s = await setup();
  await s.report();
  s.live.head = H2;
  expectCliOk(await s.tell());
  expectCliOk(await s.run(["report", key, "--body", "Final: unable to review " + H2], s.rev));
  const { token } = s.store().latestReviewReport(s.captainId, s.task.id, s.rev)!;
  s.live.head = H3;
  expect((await s.tell()).stderr).toContain("cannot tell how many findings");
  await s.updateOk({ dispositions: { [token!]: "read, it found nothing" } });
  expectCliOk(await s.tell());
  await s.host.reload();
  expect(s.round().priorSha).toBe(H1);
  expect(sentTexts(s.host, s.rev).at(-1)).toContain("git diff " + H1 + ".." + H3);
});

test.each(["thread", "environment"])(
  "a matching branch in a foreign %s project cannot be adopted",
  async (mismatch) => {
    const s = await captainSession({ tasks: [key] });
    writeDrive(s.host, s.captainId, "repos/BBP.md", "Repo: org/a");
    const id = "thr_other";
    s.host.addThread({
      id: "thr_env",
      projectId: "proj_unrelated",
      environmentBranchName: "feature",
    });
    s.host.addThread({
      id,
      status: "idle",
      projectId: mismatch === "thread" ? "proj_unrelated" : "proj_plugins",
      environmentId: mismatch === "thread" ? "env_" + id : "env_thr_env",
      environmentBranchName: "feature",
    });
    const result = await s.as([
      "dispatch",
      key,
      "--role",
      "Review",
      "--thread",
      id,
      "--baseline",
      "main",
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr + result.stdout).toContain("project mismatch");
    expect(s.host.threads.get(id)?.parentThreadId).toBeNull();
    expect(s.host.server.store.crewRole(id)).toBeNull();
    expect(s.host.tasks.taskThreads).toHaveLength(0);
  },
);

test("a rejected shared base starts no branch reads", async () => {
  const keys = Array.from({ length: 6 }, (_, i) => "BBP-" + (i + 1));
  const s = await captainSession({ tasks: keys });
  writeDrive(s.host, s.captainId, "repos/BBP.md", "Repo: org/a");
  for (const [i, k] of keys.entries())
    await s.dispatch(k, "Review", ["--base-branch", "feature" + i, "--baseline", "main"]);
  const read = vi
    .spyOn(s.host.server.ship.provider, "readBranchHead")
    .mockRejectedValue(new Error("offline"));
  const result = await s.as(["tell", ...keys, "--role", "Review", "--message", "recheck"]);
  expect(result.exitCode).toBe(1);
  expect(read.mock.calls.map(([, ref]) => ref)).toEqual(["main"]);
});

/** A pull request at the reviewed head, into the reviewed target, that is not the one asked for. */
const OTHERS = {
  "another number": { number: 2, url: "https://github.com/org/a/pull/2" },
  "another repository": { number: 1, url: "https://github.com/org/b/pull/1" },
};
const otherPr = (which: keyof typeof OTHERS) => ({
  ...OTHERS[which],
  title: "review",
  state: "draft" as const,
  headSha: H1,
  baseBranch: "main",
});
test.each(Object.keys(OTHERS) as (keyof typeof OTHERS)[])(
  "neither a skipped nor a passed review ships on a read of %s",
  async (which) => {
    const s = await setup();
    const token = await s.report();
    await s.updateOk(checks);
    const read = vi
      .spyOn(s.host.server.ship.provider, "readPullRequest")
      .mockResolvedValue(otherPr(which));
    const passed = await s.pass(token, true);
    expect([passed.exitCode, read.mock.calls.length]).toEqual([1, 1]);
    expect(passed.stderr).toContain("review PR closed or missing");
    const args = ["verdict", key, "review", "skipped", "--reason", "docs", "--head", H1, "--ship"];
    const skipped = await s.as(args);
    expect([skipped.exitCode, read.mock.calls.length]).toEqual([1, 2]);
    expect(skipped.stderr).toContain("moved ship head");
    await s.untouched();
    // The same presses go through once it is the one that was reviewed.
    read.mockResolvedValue({
      ...otherPr(which),
      number: 1,
      url: "https://github.com/org/a/pull/1",
    });
    expectCliOk(await s.pass(token, true));
  },
);

test.each(["moved", "closed", "retargeted", "direct"])(
  "skipped ship rechecks the live tip after capture (%s)",
  async (change) => {
    const s = await setup(change === "direct" ? "direct ship" : "yes");
    if (change === "direct") s.live.pr = false;
    if (change === "moved" || change === "direct") s.live.move = true;
    else
      vi.spyOn(s.host.server.ship.provider, "readPullRequest").mockResolvedValue({
        number: 1,
        title: "docs",
        url: "https://github.com/org/a/pull/1",
        state: change === "closed" ? "closed" : "open",
        headSha: H1,
        baseBranch: change === "retargeted" ? "release" : "main",
      });
    const result = await s.as([
      "verdict",
      key,
      "review",
      "skipped",
      "--reason",
      "docs",
      "--head",
      H1,
      "--ship",
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("moved ship head");
    await s.untouched();
  },
);

test("conflicting duplicate findings reject the whole patch", async () => {
  const s = await setup();
  const before = s.round();
  const result = await s.update({
    ...checks,
    finalRound: true,
    findings: [finding("F1"), { ...finding("F1"), severity: "low", blocker: false }],
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("duplicate finding F1");
  await s.host.reload();
  expect(s.round()).toEqual(before);
});

test("Review tell holds the task guard through delivery and save before queued writers", async () => {
  const s = await setup();
  await s.report();
  s.live.head = H2;
  const held = deferred(),
    started = deferred();
  Object.defineProperty(s.host.threadHolds, "send", {
    configurable: true,
    get() {
      started.resolve();
      return held.promise;
    },
  });
  const tell = s.tell();
  await started.promise;
  const stale = s.update({ acceptedDecisions: ["stale"] });
  const fresh = s.as([
    "round",
    "update",
    key,
    "--head",
    H2,
    "--data",
    JSON.stringify({ acceptedDecisions: ["keep"] }),
  ]);
  const rescope = s.as(["round", "rescope", key, "--reason", "same scope"]);
  try {
    await sleep(20);
    expect(s.round()).toMatchObject({ currentSha: H1, acceptedDecisions: [] });
  } finally {
    held.resolve();
  }
  expectCliOk(await tell);
  expect((await stale).stderr).toContain("review head mismatch");
  expectCliOk(await fresh);
  expectCliOk(await rescope);
  expect(sentTexts(s.host, s.rev).at(-1)).toContain(H2);
  await s.host.reload();
  expect(s.round()).toMatchObject({
    round: 2,
    priorSha: H1,
    currentSha: H2,
    acceptedDecisions: ["keep"],
  });
});
