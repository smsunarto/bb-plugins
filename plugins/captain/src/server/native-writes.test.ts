import { run } from "../../test/run.ts";
import { expect, test, vi } from "vite-plus/test";
import { writeDrive } from "../../test/test-host.ts";
import { bound, uuid, v2Session } from "../../test/tasks-v2-fake.ts";
import {
  nativeRounds,
  verifyNativePolicy,
  verifyReviewedHead,
  type ShipClassification,
} from "./ship-data.ts";
import { parseBriefRemoteLine, parseBriefTargetBranch, readRepoLines } from "../core/brief.ts";
import type { Evidence } from "./tasks-client.ts";

const create = "create --project BBP --title Native";

async function setup(opts: Parameters<typeof v2Session>[0] = {}) {
  const s = await v2Session(opts);
  const post = (evidence: Evidence) =>
    s.tasks.createComment({
      taskId: uuid(3),
      body: "original",
      threadId: s.captainId,
      author: "Captain",
      evidence,
    });
  const evidenceOf = (st = s.host.server.store) =>
    st.evidence(bound.organizationId, bound.teamId, uuid(3));
  const resolveAsk = (id = "a1") => s.ok(["ask", "resolve", id, "--answer", "Done"]);
  return { ...s, post, evidenceOf, resolveAsk };
}

const expectShipFields = (text: string) =>
  expect([
    parseBriefRemoteLine(text),
    parseBriefTargetBranch(text),
    readRepoLines(text).repos,
  ]).toEqual(["yes", "main", ["good/repo"]]);

test("offline submission persists the UUID, rerun checks absence and later distinct creates work", async () => {
  const { v2, store, ok, fail, captainId } = await setup();
  v2.fail("v2CreateTask", "offline");
  await fail(create);
  const id = store.pendingIntents()[0]!.operation_id;
  await expect(store.withMaintenance(captainId, 0, async () => {})).rejects.toThrow();
  v2.overrides.clear();
  v2.loseReply = true;
  await ok(create);
  expect(store.ownedTaskIds(captainId).has(id)).toBe(true);
  expect(v2.tasks.at(-1)?.id).toBe(id);
  await ok(create);
  expect(v2.tasks.at(-1)?.id).not.toBe(id);
});

test("a write that fails any other way stays unconfirmed", async () => {
  const { v2, store, stderr } = await setup();
  const drop = () => {
    throw new Error("socket closed");
  };
  v2.overrides.set("v2CreateTask", drop);
  v2.overrides.set("v2UpdateTask", drop);
  await stderr(create, "write still pending");
  expect(store.pendingIntents()).toHaveLength(1);
  await stderr("task status BBP-3 done", "status change unconfirmed");
});

test("lost adoption and attachment replies restore the pending adoption by UUID without markers", async () => {
  const { host, v2, captainId, rpc, adopt, store, tasks, passes } = await setup();
  const threadId = "thr_side";
  host.addThread({ id: threadId, status: "idle", title: "side" });
  const ref = { kind: "new", projectKey: "BBP", title: "Side" };
  v2.loseReply = true;
  v2.fail("v2GetTask", "offline");
  await adopt(threadId, ref).catch(() => null);
  const id = store.pendingIntents()[0]!.operation_id;
  v2.overrides.clear();
  await passes();
  expect(store.pendingAdoption(threadId, captainId)?.taskId).toBe(id);
  expect(await adopt(threadId, ref)).toMatchObject({ ok: true });
  expect(v2.tasks.at(-1)?.description).not.toContain("captain-adopt");
  expect(v2.callsOf("v2CreateTask")).toHaveLength(1);
  expect(await rpc("crewOf", { keys: [threadId] })).toEqual({ [threadId]: captainId });
  await tasks.detachThread({ taskId: id, threadId });
  expect(v2.links.some((l) => l.threadId === threadId)).toBe(false);
  expect(await rpc("crewOf", { keys: [threadId] })).toEqual({ [threadId]: captainId });
  host.threads.get(threadId)!.archivedAt = 123;
  expect(await rpc("crewOf", { keys: [threadId] })).toEqual({ [threadId]: null });
});

test("lost report reply survives reload, commits original evidence and delivers once", async () => {
  const { host, v2, dispatch, ok, store, captainId, evidenceOf, reloadAndPass } = await setup();
  writeDrive(host, captainId, "repos/BBP.md", "Repo: org/a");
  const thread = await dispatch("BBP-3", "Review", ["--base-branch", "feature"]);
  v2.links = [];
  v2.loseReply = true;
  v2.fail("v2GetComment", "warming");
  const kept = await ok(["report", "BBP-3", "--body", "Final: original"], thread);
  expect(kept.stdout).toContain("  kept  ");
  const id = store.pendingIntents()[0]!.operation_id;
  v2.comments.at(-1)!.body = "edited";
  v2.overrides.clear();
  await reloadAndPass();
  const after = host.server.store;
  expect(after.reportsOfTask(uuid(3))).toMatchObject([
    { commentId: id, firstLine: "Final: original", delivery: { state: "delivered" } },
  ]);
  expect(evidenceOf(after)).toMatchObject([{ role: "review", captainId, threadId: thread }]);
  expect(v2.callsOf("v2CreateComment")).toHaveLength(1);
  expect(after.issueThreadsOf([thread])[0]?.liveStatus).not.toBe("detached");
  v2.loseReply = false;
  v2.comments[0]!.body = "Final: forged";
  await ok(["report", "BBP-3", "--body", "Final: second"], thread);
  expect(nativeRounds(after, captainId, v2.tasks[0]!, "passed", "head")).toBe(1);
});

test("every Captain comment kind recovers a lost response and deduplicates by original operation", async () => {
  const { post, v2, store, captainId, evidenceOf } = await setup();
  v2.loseReply = true;
  const evidence: Evidence[] = [
    { kind: "asked", askId: "a" },
    { kind: "answered", askId: "a" },
    { kind: "superseded", askId: "a" },
    { kind: "done", reason: "ok" },
    { kind: "canceled", reason: "no" },
    { kind: "verdict", field: "review", value: "findings", head: null, reason: "fix" },
  ];
  for (const e of evidence) {
    const { id } = await post(e);
    v2.comments.at(-1)!.body = "changed";
    expect((await post(e)).id).toBe(id);
  }
  expect(evidenceOf()).toHaveLength(6);
  expect(nativeRounds(store, captainId, v2.tasks[0]!, "passed", "head")).toBe(2);
  store.putVerdict(
    {
      taskId: uuid(3),
      taskKey: "BBP-3",
      field: "review",
      value: "passed",
      head: "prior",
      writtenAt: new Date().toISOString(),
    },
    1,
  );
  expect(nativeRounds(store, captainId, v2.tasks[0]!, "passed", "head")).toBe(3);
  expect(nativeRounds(store, captainId, v2.tasks[0]!, "passed", "prior")).toBe(2);
});

test("mixed fences, long fences and trailing text cannot inject ship fields", () => {
  expectShipFields(
    "~~~~js\n~~~\nRemote: direct ship\n~~~~ end\nRepo: bad/repo\n~~~~\n````\n```\nTarget branch: bad\n~~~\n`````\nRepo: good/repo\nTarget branch: main\nRemote: yes",
  );
  const info = { nameWithOwner: "good/repo", defaultBranch: "main", isFork: false, parent: null };
  const path: Extract<ShipClassification, { path: "direct" }> = Object.assign(
    {
      ok: true as const,
      path: "direct" as const,
      repo: "good/repo",
      targetBranch: "main",
      several: false,
    },
    { crewBranch: "feature", reviewThreadIds: new Set<string>(), pr: null },
  );
  const policy = "Repo: good/repo\nRemote: direct ship\nTarget branch: main";
  const verify = (brief: string, repo = "good/repo") =>
    verifyNativePolicy(brief, policy, repo, info, path);
  expect(() => verify("")).not.toThrow();
  expect(() => verify("Target branch: other")).toThrow(/Target branch disagrees/u);
  expect(() => verify("Remote: yes")).toThrow(/Remote disagrees/u);
  expect(() => verify("", "other/repo")).toThrow(/Repo disagrees/u);
  expect(() => verify("Repo: other/repo")).toThrow(/Repo disagrees/u);
});

test("missing reviewed commit and failed reads block shipping", async () => {
  const signal = new AbortController().signal;
  for (const hasCommit of [
    async () => false,
    async () => {
      throw new Error("offline");
    },
  ])
    await expect(
      run(verifyReviewedHead({ hasCommit }, "good/repo", "head"), signal),
    ).rejects.toThrow();
});

test.each([
  ["10. Example\n\n", "    "],
  ["- Example\n", "  "],
  ["> - Example\n", ">   "],
  ["> Example\n", "> "],
])("container fences for %j ignore all ship fields and stop on exit", (start, indent) => {
  for (const close of ["", "~~~~"]) {
    const body = [
      "   ~~~~js",
      "Remote: direct ship",
      "Repo: bad/repo",
      "Target branch: bad",
      "~~~",
      close,
    ];
    expectShipFields(
      start +
        body.map((s) => `${indent}${s}\n`).join("") +
        "Remote: yes\nTarget branch: main\nRepo: good/repo",
    );
  }
});

test.each(["2. Example", "2) Example", "1.", "+", "*"])(
  "paragraph continuation %s cannot contain a fence",
  (m) =>
    expect(
      parseBriefRemoteLine(`Example\n${m}\n   ~~~\nRemote: direct ship\n~~~\nRemote: yes`),
    ).toBe("yes"),
);

test("native retries keep the token until tell and verify exact attachment ownership", async () => {
  const { host, dispatch, ok, fail, v2, reloadAndPass } = await setup();
  const crew = await dispatch("BBP-3");
  const a = { id: uuid(77), fileName: "photo.png", commentId: null };
  v2.attachments.set(uuid(3), [a]);
  const cmd = ["report", "BBP-3", "--body", "Final: ready\nAttachments: " + a.id + " photo.png"];
  await ok(cmd, crew);
  await reloadAndPass();
  await ok(cmd, crew);
  const reports = () => host.server.store.reportsOfTask(uuid(3));
  expect(reports()).toHaveLength(1);
  const show = ["report", "show", reports()[0]!.token!, "--json"];
  await ok(show);
  await ok(["tell", crew, "--message", "Repeat"]);
  await ok(cmd, crew);
  expect(new Set(reports().map((r) => r.token)).size).toBe(2);
  expect(v2.callsOf("v2CreateComment")).toHaveLength(2);
  for (const commentId of [reports()[1]!.commentId, uuid(99)]) {
    v2.attachments.set(uuid(3), [{ ...a, commentId }]);
    await fail(show);
  }
});
test("a refused file upload is told in words, and the rerun uploads no file twice", async () => {
  let refuse: string | null = "rate_limited";
  let n = 80;
  const calls = vi.fn((method: string) =>
    method === "dataAttachmentUpsert" && n === 81 && refuse !== null
      ? { ok: false, code: refuse, retryable: true, retryAfterMs: 900 }
      : {
          ok: true,
          value: method === "dataUpload" ? "https://uploads.linear.app/test" : { id: uuid(++n) },
        },
  );
  const { host, dispatch, fail, ok, store } = await setup({ linear: calls });
  const thread = await dispatch("BBP-3");
  host.harness.inspection.sdk.stub("files.read", async () => ({
    contentEncoding: "utf8",
    content: "txt",
  }));
  const files = ["--attach", "/one.txt", "--attach", "/two.txt"];
  const cmd = ["report", "BBP-3", "--body", "Final: done", ...files];
  const limited = await fail(cmd, thread);
  expect(limited.stderr).toContain("not posted to BBP-3, its files go to Linear first: ");
  expect(limited.stderr).toContain("Linear is limiting how often bb may ask (rate_limited)");
  expect(limited.stderr).toContain("retry after 900 ms; then rerun the same command");
  refuse = "missing_grant";
  expect((await fail(cmd, thread)).stderr).toContain("Linear refuses bb access (missing_grant)");
  const uploads = () => calls.mock.calls.filter(([method]) => method === "dataUpload").length;
  expect(uploads()).toBe(2);
  // Refused for good, or kept damaged: that one file is uploaded anew.
  refuse = "rejected";
  expect((await fail(cmd, thread)).stderr).toContain("Linear did not take two.txt: rejected");
  refuse = "offline";
  await fail(cmd, thread);
  expect(uploads()).toBe(3);
  const { readdir, writeFile } = await import("node:fs/promises");
  const root = host.bb.storage.experimental_directory() + "/evidence";
  const [token] = await readdir(root);
  await writeFile(`${root}/${token}/1.url`, "");
  refuse = null;
  await ok(cmd, thread);
  expect(uploads()).toBe(4);
  expect(store.reportsOfTask(uuid(3))).toHaveLength(1);
});
