import { test, expect, vi } from "vitest";
import { captainSession, crewSpawns, newCaptain, deferred } from "../../test/test-host.ts";
import { V2Fake, uuid, refusal, bound } from "../../test/tasks-v2-fake.ts";
import { nativeTasks } from "./native-tasks.ts";
import { bindings } from "./native-bindings.ts";
import { selectTasksClient } from "./tasks-v2.ts";
import {
  nativeRounds,
  verifyNativeOwners,
  parseBriefTargetBranch,
  parseBriefRemoteLine,
  parseRepoLinesFromDrive,
  verifyNativePolicy,
  verifyReviewedHead,
  type ShipClassification,
} from "./ship-data.ts";
import type { Evidence } from "./tasks-client.ts";

async function setup(expectedActorId?: string) {
  const v2 = new V2Fake();
  const session = await captainSession({ tasksMode: "v2", v2 });
  const { host, captainId } = session;
  const { store, registry } = host.server;
  const client = selectTasksClient(host.bb, "v2");
  const warn = vi.fn();
  const tasks = nativeTasks(client, bindings(client, store, registry, warn), store, {
    warn,
    expectedActorId,
  }).forCaptain!(captainId);
  const post = (evidence: Evidence) =>
    tasks.createComment({
      taskId: uuid(3),
      body: "original",
      threadId: captainId,
      author: "Captain",
      evidence,
    });
  return { ...session, store, tasks, v2, warn, post };
}
const create = ["create", "--project", "BBP", "--title", "Native"];
test("offline submission persists the UUID, rerun checks absence and later distinct creates work", async () => {
  const { v2, store, as, captainId } = await setup();
  v2.overrides.set("v2CreateTask", () => refusal("offline"));
  expect((await as(create)).exitCode).not.toBe(0);
  const id = store.pendingIntents()[0]!.operation_id;
  await expect(store.withMaintenance(captainId, async () => {})).rejects.toThrow();
  v2.overrides.clear();
  v2.loseReply = true;
  expect((await as(create)).exitCode).toBe(0);
  expect(store.ownedTaskIds(captainId).has(id)).toBe(true);
  expect(v2.tasks.at(-1)?.id).toBe(id);
  expect((await as(create)).exitCode).toBe(0);
  expect(v2.tasks.at(-1)?.id).not.toBe(id);
});
test("lost adoption and attachment replies restore the pending adoption by UUID without markers", async () => {
  const { host, v2, captainId, rpc, store, tasks } = await setup();
  const threadId = "thr_side";
  host.addThread({ id: threadId, status: "idle", title: "side" });
  const args = {
    captainId,
    threadId,
    role: "implement",
    task: { kind: "new", projectKey: "BBP", title: "Side" },
  };
  v2.loseReply = true;
  v2.overrides.set("v2GetTask", () => refusal("offline"));
  await rpc("adopt", args).catch(() => null);
  const id = store.pendingIntents()[0]!.operation_id;
  v2.overrides.clear();
  await host.server.check.pass();
  expect(store.pendingAdoption(threadId, captainId)?.taskId).toBe(id);
  expect(await rpc("adopt", args)).toMatchObject({ ok: true });
  expect(v2.tasks.at(-1)?.description).not.toContain("captain-adopt");
  expect(v2.calls.filter((c) => c === "v2CreateTask")).toHaveLength(1);
  expect(await rpc("crewOf", { keys: [threadId] })).toEqual({ [threadId]: captainId });
  await tasks.detachThread({ taskId: id, threadId });
  expect(v2.links.some((l) => l.threadId === threadId)).toBe(false);
  expect(await rpc("crewOf", { keys: [threadId] })).toEqual({ [threadId]: captainId });
  host.threads.get(threadId)!.archivedAt = 123;
  expect(await rpc("crewOf", { keys: [threadId] })).toEqual({ [threadId]: null });
});
test("lost report reply survives reload, commits original evidence and delivers once", async () => {
  const { host, v2, dispatch, run, store, captainId } = await setup();
  const thread = await dispatch("BBP-3", "Review", ["--base-branch", "feature"]);
  v2.links = [];
  v2.loseReply = true;
  v2.overrides.set("v2GetComment", () => refusal("warming"));
  expect((await run(["report", "BBP-3", "--body", "Final: original"], thread)).exitCode).not.toBe(
    0,
  );
  const id = store.pendingIntents()[0]!.operation_id;
  v2.comments.at(-1)!.body = "edited";
  v2.overrides.clear();
  await host.reload();
  await host.server.check.pass();
  await host.server.check.pass();
  const after = host.server.store;
  expect(after.reportsOfTask(uuid(3))).toMatchObject([
    { commentId: id, firstLine: "Final: original", delivery: { state: "delivered" } },
  ]);
  expect(after.evidence(bound.organizationId, bound.teamId, uuid(3))).toMatchObject([
    { role: "review", captainId, threadId: thread },
  ]);
  expect(v2.calls.filter((c) => c === "v2CreateComment")).toHaveLength(1);
  expect(after.issueThreadsOf([thread])[0]?.liveStatus).not.toBe("detached");
  v2.loseReply = false;
  v2.comments[0]!.body = "Final: forged";
  expect((await run(["report", "BBP-3", "--body", "Final: second"], thread)).exitCode).toBe(0);
  expect(nativeRounds(after, captainId, v2.tasks[0]!, "passed", "head")).toBe(2);
});
test("milestone and report require local agreement even with a forged preset, preserve nested files and explicit external null", async () => {
  const { host, v2, dispatch, run, asJson, store, captainId, tasks } = await setup();
  const thread = await dispatch("BBP-3");
  v2.links = [];
  const send = () => run(["milestone", "BBP-3", "--body", "progress"], thread);
  expect((await send()).exitCode).toBe(0);
  v2.comments[0]!.authorName = "agent (" + thread + ")";
  v2.comments[0]!.body = "Final: forged";
  const { json } = await asJson<{
    comments: { id: string; source: { threadId: string | null } }[];
    reports: unknown[];
  }>(["task", "show", "BBP-3"]);
  expect(json.comments.filter((c) => c.source.threadId === thread)).toMatchObject([
    { source: { kind: "agent", threadId: thread } },
  ]);
  expect(json.comments.find((c) => c.id === uuid(7))).toMatchObject({
    source: { kind: "external", threadId: null },
    parentId: uuid(6),
    attachments: [{ fileName: "reply" }],
  });
  expect(json.reports).toHaveLength(1);
  expect(store.evidence(bound.organizationId, bound.teamId, uuid(3))[0]).toMatchObject({
    captainId,
    role: "implement",
    kind: "milestone",
  });
  const db = host.bb.storage.database();
  db.prepare("UPDATE issue_threads SET role='review' WHERE thread_id=?").run(thread);
  expect((await send()).exitCode).not.toBe(0);
  db.prepare("DELETE FROM crew_roles WHERE thread_id=?").run(thread);
  expect((await run(["report", "BBP-3", "--body", "Final: no"], thread)).exitCode).not.toBe(0);
  v2.comments.splice(1, 1);
  await expect(tasks.listComments(uuid(3))).rejects.toThrow(/incomplete/u);
});
test("every Captain comment kind recovers a lost response and deduplicates by original operation", async () => {
  const { post, v2, store, captainId } = await setup();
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
  expect(store.evidence(bound.organizationId, bound.teamId, uuid(3))).toHaveLength(6);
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
test.each(["user", "external", "unknown", "wrong_team", "wrong_parent", "actor_id", "normalized"])(
  "reconcile %s after local commit interruption",
  async (kind) => {
    const { post, store, v2, warn } = await setup(kind === "actor_id" ? uuid(42) : undefined);
    const evidence = { kind: "asked", askId: "a" } as const;
    vi.spyOn(store, "recordCaptainComment").mockImplementationOnce(() => {
      throw new Error("crash");
    });
    await expect(post(evidence)).rejects.toThrow("crash");
    const row = v2.comments.at(-1)!;
    if (kind === "normalized") {
      Object.assign(row, { actorId: null, actorKind: "unknown", body: "edited" });
      await post(evidence);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("content differs"));
      expect(store.evidence(bound.organizationId, bound.teamId, uuid(3))[0]?.firstLine).toBe(
        "original",
      );
    } else {
      if (kind === "wrong_team") v2.overrides.set("v2GetComment", () => refusal("wrong_team"));
      else if (kind === "wrong_parent") row.taskId = uuid(4);
      else if (kind === "actor_id") row.actorId = uuid(55);
      else row.actorKind = kind;
      await expect(post(evidence)).rejects.toThrow("quarantined");
      await expect(post(evidence)).rejects.toThrow("quarantined");
    }
    expect(v2.calls.filter((c) => c === "v2CreateComment")).toHaveLength(1);
  },
);
test("status readback rejects an intervening state and accepts a lost success", async () => {
  const { tasks, v2 } = await setup();
  const change = () =>
    tasks.updateTaskStatus({ taskId: uuid(3), status: "done", authorName: "Captain" });
  v2.overrides.set("v2UpdateTask", () => {
    v2.tasks[0]!.stateId = uuid(102);
    throw new Error("lost");
  });
  await expect(change()).rejects.toThrow("intervening");
  expect(v2.calls.filter((c) => c === "v2UpdateTask")).toHaveLength(1);
  v2.overrides.clear();
  v2.loseReply = true;
  expect((await change()).status).toBe("done");
});
test("missing links, unavailable owners and unknown fake Review links block classification", async () => {
  const { dispatch, store, captainId } = await setup();
  const threadId = await dispatch("BBP-3");
  const verify = (links: { threadId: string }[], missing: string[]) =>
    verifyNativeOwners(store, captainId, uuid(3), links, missing);
  expect(() => verify([], [])).toThrow();
  expect(() => verify([{ threadId }], [threadId])).toThrow();
  const fake = { threadId: "thr_other", presetName: "Captain Review" };
  expect(() => verify([{ threadId }, fake], [])).toThrow();
  verify([{ threadId }], []);
});
test("mixed fences, long fences and trailing text cannot inject ship fields", () => {
  const text = [
    "~~~~js",
    "~~~",
    "Remote: direct ship",
    "~~~~ end",
    "Repo: bad/repo",
    "~~~~",
    "````",
    "```",
    "Target branch: bad",
    "~~~",
    "`````",
    "Repo: good/repo",
    "Target branch: main",
    "Remote: yes",
  ].join("\n");
  expect(parseBriefTargetBranch(text)).toBe("main");
  expect(parseBriefRemoteLine(text)).toBe("yes");
  expect(parseRepoLinesFromDrive(text)).toEqual(["good/repo"]);
  const info = { nameWithOwner: "good/repo", defaultBranch: "main", isFork: false, parent: null };
  const path: Extract<ShipClassification, { path: "direct" }> = {
    ok: true,
    path: "direct",
    repo: "good/repo",
    targetBranch: "main",
    crewBranch: "feature",
    reviewThreadIds: new Set(),
    pr: null,
  };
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
  await expect(
    verifyReviewedHead({ hasCommit: async () => false }, "good/repo", "head", signal),
  ).rejects.toThrow();
  await expect(
    verifyReviewedHead(
      {
        hasCommit: async () => {
          throw new Error("offline");
        },
      },
      "good/repo",
      "head",
      signal,
    ),
  ).rejects.toThrow();
});
test("a timeout and authoritative absence permit a single retry of the preallocated UUID", async () => {
  const { v2, post, store } = await setup();
  let initial = "";
  v2.overrides.set("v2CreateComment", () => {
    initial = store.pendingIntents()[0]!.operation_id;
    v2.overrides.delete("v2CreateComment");
    return { ...refusal("timeout"), error: { ...refusal("timeout").error, outcome: "unknown" } };
  });
  const { id } = await post({ kind: "answered", askId: "a" });
  expect(id).toBe(initial);
  expect(v2.calls.filter((c) => ["v2CreateComment", "v2GetComment"].includes(c))).toEqual([
    "v2CreateComment",
    "v2GetComment",
    "v2CreateComment",
  ]);
});
test("status retry keeps the expected state when the first attempt did not land", async () => {
  const { v2, tasks } = await setup();
  v2.overrides.set("v2UpdateTask", () => {
    v2.overrides.delete("v2UpdateTask");
    throw new Error("lost");
  });
  expect(
    (await tasks.updateTaskStatus({ taskId: uuid(3), status: "done", authorName: "Captain" }))
      .status,
  ).toBe("done");
  expect(v2.calls.filter((c) => c === "v2UpdateTask")).toHaveLength(2);
});
test("explicit ask rerun recovers the original UUID while the comment body changes", async () => {
  const { as, v2, store } = await setup();
  const ask = [
    "ask",
    "Sign in",
    "--kind",
    "access",
    "--issue",
    uuid(3),
    "--option",
    "Done",
    "--option",
    "Later",
    "--detail",
    "Sign in then click Done",
  ];
  v2.loseReply = true;
  v2.overrides.set("v2GetComment", () => refusal("offline"));
  const first = await as(ask);
  expect(first.exitCode, first.stderr).toBe(0);
  const intent = store.pendingIntents()[0]!;
  v2.comments.at(-1)!.body = "edited";
  v2.overrides.clear();
  expect((await as(ask)).exitCode).toBe(0);
  expect(store.pendingIntents()).toHaveLength(0);
  expect(store.evidence(bound.organizationId, bound.teamId, uuid(3))).toMatchObject([
    { id: intent.operation_id, kind: "asked" },
  ]);
  expect(v2.calls.filter((c) => c === "v2CreateComment")).toHaveLength(1);
});
test("crash after reservation and before first RPC resumes by UUID on restart", async () => {
  const { host, store, post, v2 } = await setup();
  const reserve = store.reserveIntent;
  vi.spyOn(store, "reserveIntent").mockImplementationOnce((i, once) => {
    reserve(i, once);
    throw new Error("pre-send crash");
  });
  await expect(post({ kind: "canceled", reason: "closed" })).rejects.toThrow("pre-send crash");
  const id = store.pendingIntents()[0]!.operation_id;
  expect(v2.calls).not.toContain("v2CreateComment");
  await host.reload();
  await host.server.check.pass();
  expect(v2.comments.at(-1)!.id).toBe(id);
  expect(host.server.store.pendingIntents()).toHaveLength(0);
});

const accessAsk = [
  "ask",
  "Sign in",
  "--kind",
  "access",
  "--issue",
  uuid(3),
  "--option",
  "Done",
  "--option",
  "Later",
  "--detail",
  "Sign in then click Done",
];
test.each(["rerun", "reload"])(
  "ask and answer survive offline target preflight via %s",
  async (mode) => {
    const { v2, as, run, host } = await setup();
    const handle = v2.handle.bind(v2);
    let reads = 0;
    v2.handle = (method, input) =>
      method === "v2GetTask" && ++reads === 2 ? refusal("offline") : handle(method, input);
    expect((await as(accessAsk)).exitCode).toBe(0);
    expect(host.server.store.pendingIntents()[0]?.kind).toBe("comment_asked");
    v2.handle = handle;
    const resume = async (command: () => Promise<unknown>) => {
      if (mode === "rerun") await command();
      else {
        await host.reload();
        await host.server.check.pass();
      }
    };
    await resume(() => as(accessAsk));
    expect(v2.comments.at(-1)?.body).toContain("Asked: Sign in");
    const resolve = () => run(["ask", "resolve", "a1", "--answer", "Done"]);
    v2.overrides.set("v2GetTask", () => refusal("offline"));
    expect((await resolve()).exitCode).toBe(0);
    expect(host.server.store.heldComments()).toHaveLength(0);
    expect(host.server.store.pendingIntents()).toMatchObject([{ kind: "comment_answered" }]);
    v2.overrides.clear();
    await resume(resolve);
    await host.server.check.pass();
    expect(v2.comments.at(-1)?.body).toContain("Answered: Done");
    expect(v2.calls.filter((c) => c === "v2CreateComment")).toHaveLength(2);
    expect(host.server.store.heldComments()).toHaveLength(0);
  },
);

test.each([false, true])(
  "external unlink retains facts and dedupe until Move succeeds (interrupted %s)",
  async (interrupt) => {
    const { dispatch, v2, host, captainId, store, rpc } = await setup();
    const threadId = await dispatch("BBP-3");
    v2.links = [];
    expect(await dispatch("BBP-3")).toBe(threadId);
    expect(
      await host.server.issues.read([threadId], undefined, undefined, captainId),
    ).toMatchObject([{ task: { id: uuid(3) } }]);
    expect(() => verifyNativeOwners(store, captainId, uuid(3), [], [])).toThrow(/unresolved/u);
    const next = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
    const move = (retry = false) =>
      rpc("adopt", {
        threadId,
        captainId: next,
        ...(retry ? {} : { moveFrom: captainId }),
        role: "implement",
        task: { kind: "existing", key: "BBP-4" },
      });
    if (interrupt) {
      v2.overrides.set("v2TaskThreadsAttach", () => refusal("offline"));
      expect(await move()).toMatchObject({ ok: false });
      expect(store.threadsOnIssue(uuid(3))).toHaveLength(1);
      v2.overrides.clear();
    }
    const result = await move(interrupt);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    expect(store.threadsOnIssue(uuid(3))).toHaveLength(0);
    expect(store.threadsOnIssue(uuid(4))).toMatchObject([{ captainId: next, threadId }]);
    verifyNativeOwners(store, captainId, uuid(3), [], []);
  },
);

test("native seeds associate each file with its own comment and preserve reply IDs", async () => {
  const { v2, host, dispatch } = await setup();
  v2.overrides.set("v2ListAttachments", () => ({
    ...v2.success,
    nextCursor: null,
    truncated: false,
    items: [6, 7].map((n) => ({ id: uuid(n + 10), fileName: "file" + n, commentId: uuid(n) })),
  }));
  await dispatch("BBP-3");
  const prompt = String(crewSpawns(host)[0]?.["prompt"]);
  for (const n of [6, 7]) {
    expect(prompt).toContain("file" + n + " · " + uuid(n + 10) + " (comment " + uuid(n) + ")");
    expect(prompt).toContain("Comment " + n + "\n- file" + n + " · " + uuid(n + 10));
  }
  expect(prompt).toContain("reply to " + uuid(6));
});
test.each([
  ["10. Example\n\n", "    "],
  ["- Example\n", "  "],
  ["> - Example\n", ">   "],
  ["> Example\n", "> "],
])("container fences for %j ignore all ship fields and stop on exit", (start, indent) => {
  for (const close of ["", "~~~~"]) {
    const text =
      start +
      ["   ~~~~js", "Remote: direct ship", "Repo: bad/repo", "Target branch: bad", "~~~", close]
        .map((s) => indent + s + "\n")
        .join("") +
      "Remote: yes\nTarget branch: main\nRepo: good/repo";
    expect([
      parseBriefRemoteLine(text),
      parseBriefTargetBranch(text),
      parseRepoLinesFromDrive(text),
    ]).toEqual(["yes", "main", ["good/repo"]]);
  }
});

test("stalled journal reads let another Captain check its crew and send a due wake", async () => {
  const { v2, host, store, post } = await setup();
  const other = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
  host.addThread({ id: "thr_other", parentThreadId: other, status: "idle" });
  const report = store.postReport({
    threadId: "thr_other",
    taskId: uuid(3),
    taskKey: "BBP-3",
    commentId: uuid(90),
    firstLine: "Final: ready",
    createdAt: 1,
    wake: { captainId: other, text: "Final: ready" },
  });
  v2.overrides.set("v2CreateComment", () => refusal("offline"));
  await expect(post({ kind: "asked", askId: "stall" })).rejects.toThrow();
  const first = store.pendingIntents()[0]!;
  for (let i = 0; i < 20; i++)
    store.reserveIntent({ ...first, logical_key: "a" + i, operation_id: uuid(500 + i) }, false);
  store.reserveIntent(
    {
      ...first,
      captain_id: other,
      sender_thread_id: other,
      logical_key: "b",
      operation_id: uuid(550),
    },
    false,
  );
  expect(store.pendingIntents()[1]?.captain_id).toBe(other);
  const before = host.sdkCalls("threads.list").length;
  const blocked = deferred<unknown>();
  v2.overrides.set("v2GetComment", () => blocked.promise);
  const pass = host.server.check.pass();
  try {
    await vi.waitFor(
      () => {
        expect(v2.calls).toContain("v2GetComment");
        expect(store.crewReport(report.id)?.delivery?.state).toBe("delivered");
        expect(
          host
            .sdkCalls("threads.list")
            .slice(before)
            .some((args) => args["parentThreadId"] === other),
        ).toBe(true);
      },
      { timeout: 2000 },
    );
  } finally {
    blocked.resolve(refusal("offline"));
    expect((await pass).busy).toBe(true);
  }
});

test("a recovery deadline leaves stalled intents pending for the next pass", async () => {
  const { host, store, v2, post } = await setup();
  v2.overrides.set("v2CreateComment", () => refusal("offline"));
  for (const askId of ["first", "second", "third"])
    await expect(post({ kind: "asked", askId })).rejects.toThrow();
  const blocked = deferred<unknown>();
  v2.overrides.set("v2GetComment", () => blocked.promise);
  vi.useFakeTimers();
  try {
    const pass = host.server.check.pass();
    await vi.advanceTimersByTimeAsync(10_001);
    expect((await pass).busy).toBe(true);
    expect(store.pendingIntents()).toHaveLength(3);
    expect(v2.calls.filter((c) => c === "v2GetComment")).toHaveLength(2);
  } finally {
    vi.useRealTimers();
    blocked.resolve(refusal("offline"));
  }
  v2.overrides.clear();
  await host.server.check.pass();
  expect(store.pendingIntents()).toHaveLength(0);
});

test.each(["- - -", "* * *", "_ _ _", "---"])(
  "thematic break %s cannot open a list around a fence",
  (hr) => {
    const text =
      hr +
      "\n\n  ~~~js\nRemote: direct ship\nRepo: bad/repo\nTarget branch: bad\n  ~~~\n\nRemote: yes\nRepo: good/repo\nTarget branch: main";
    expect([
      parseBriefRemoteLine(text),
      parseBriefTargetBranch(text),
      parseRepoLinesFromDrive(text),
    ]).toEqual(["yes", "main", ["good/repo"]]);
  },
);
test.each(["2. Example", "2) Example", "1.", "+", "*"])(
  "paragraph continuation %s cannot contain a fence",
  (marker) => {
    expect(
      parseBriefRemoteLine(
        "Example\n" + marker + "\n   ~~~\nRemote: direct ship\n~~~\nRemote: yes",
      ),
    ).toBe("yes");
  },
);
test.each([
  "Example\n1. Example",
  "Example\n1) Example",
  "# Heading\n2. Example",
  "Example\n\n2. Example",
])("a real list opens after %j and its fence stops on exit", (prefix) => {
  expect(parseBriefRemoteLine(prefix + "\n   ~~~\n   Remote: direct ship\nRemote: yes")).toBe(
    "yes",
  );
});

async function twoTeams() {
  const session = await setup();
  const { v2, as } = session;
  const other = { organizationId: uuid(40), teamId: uuid(41), key: "OTHER", name: "Other" };
  v2.teams.push(other);
  v2.maps.set(other.teamId, structuredClone(v2.maps.get(bound.teamId)!));
  v2.projectMaps.set("proj_rampage", { kind: "mapped", teamId: other.teamId });
  expect((await as(["repo", "add", "rampage", "--team", other.teamId])).exitCode).toBe(0);
  return session;
}
test("known Asked scope reserves Answered even when preflight fails for six checks", async () => {
  const { host, v2, run, as, store } = await twoTeams();
  expect((await as(accessAsk)).exitCode).toBe(0);
  v2.overrides.set("v2GetTask", () => refusal("offline"));
  v2.overrides.set("v2CreateComment", () => refusal("offline"));
  expect((await run(["ask", "resolve", "a1", "--answer", "Done"])).exitCode).toBe(0);
  expect(store.heldComments()).toEqual([]);
  expect(store.pendingIntents()).toMatchObject([
    { kind: "comment_answered", organization_id: bound.organizationId, team_id: bound.teamId },
  ]);
  const id = store.pendingIntents()[0]!.operation_id;
  for (let i = 0; i < 6; i++) await host.server.check.pass();
  expect((await as(["maintenance", "drop-comment", "a1"])).exitCode).not.toBe(0);
  v2.overrides.clear();
  await host.reload();
  await host.server.check.pass();
  await host.server.check.pass();
  expect(v2.comments.filter((c) => c.body.includes("Answered: Done"))).toMatchObject([{ id }]);
});
test.each([true, false])(
  "cold answer after six offline checks, drop before handoff %s",
  async (drop) => {
    const { host, v2, run, as, store, captainId } = await twoTeams();
    const ask = store.openAsk({
      captainId,
      kind: "access",
      taskKey: "BBP-3",
      issueId: uuid(3),
      text: "Cold",
      detail: "",
      options: ["Done", "Later"],
      askedAt: 1,
    });
    v2.overrides.set("v2GetTask", () => refusal("offline"));
    expect((await run(["ask", "resolve", ask.id, "--answer", "Done"])).exitCode).toBe(0);
    for (let i = 0; i < 6; i++) await host.server.check.pass();
    expect(store.heldComments()).toEqual([{ id: ask.id, attempts: 6 }]);
    expect(store.pendingIntents()).toEqual([]);
    const discard = () => as(["maintenance", "drop-comment", ask.id]);
    if (drop) expect((await discard()).exitCode).toBe(0);
    v2.overrides.clear();
    v2.overrides.set("v2CreateComment", () => refusal("offline"));
    for (let i = 0; i < 6; i++) await host.server.check.pass();
    expect(store.heldComments()).toEqual([]);
    expect(store.pendingIntents()).toHaveLength(drop ? 0 : 1);
    if (!drop) expect((await discard()).exitCode).not.toBe(0);
    v2.overrides.clear();
    await host.reload();
    await host.server.check.pass();
    await host.server.check.pass();
    expect(v2.comments.filter((c) => c.body.includes("Answered: Done"))).toHaveLength(drop ? 0 : 1);
  },
);
