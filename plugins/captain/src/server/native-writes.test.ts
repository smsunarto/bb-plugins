import { run } from "../../test/run.ts";
import { expect, test, vi } from "vite-plus/test";
import { writeDrive, crewSpawns, newCaptain, png, runPass } from "../../test/test-host.ts";
import { bound, openTestAsk, refusal, uuid, v2Session } from "../../test/tasks-v2-fake.ts";
import {
  nativeRounds,
  verifyNativeOwners,
  verifyNativePolicy,
  verifyReviewedHead,
  type ShipClassification,
} from "./ship-data.ts";
import { parseBriefRemoteLine, parseBriefTargetBranch, readRepoLines } from "../core/brief.ts";
import type { Evidence } from "./tasks-client.ts";

const create = "create --project BBP --title Native";
const accessAsk = [
  "ask",
  "Sign in",
  ...`--kind access --issue ${uuid(3)} --option Done --option Refuse --detail`.split(" "),
  "Sign in then click Done",
];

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

test.each([
  ["plugin_not_found", "the Linear Agent plugin (linear-agent) is not installed"],
  ["plugin_not_running", "the Linear Agent plugin (linear-agent) is not running"],
])(
  "a write bb refuses with %s is reported as not made, and a retry makes it once",
  async (code, reason) => {
    const { v2, store, tasks, ok, fail } = await setup();
    const refuse = () => {
      throw Object.assign(new Error("HTTP 503"), { code });
    };
    const before = v2.tasks.length;
    v2.overrides.set("v2CreateTask", refuse);
    const created = (await fail(create)).stderr;
    expect(created).toContain(reason);
    expect(created).not.toMatch(/pending|repo list/u);
    v2.overrides.clear();
    // The minute's check replays pending writes; this one must not come back beside the retry.
    expect(store.pendingIntents()).toEqual([]);
    await tasks.recoverWrites();
    await ok(create);
    expect(v2.tasks).toHaveLength(before + 1);

    v2.overrides.set("v2UpdateTask", refuse);
    const moved = (await fail("task status BBP-3 done")).stderr;
    expect(moved).toContain(reason);
    expect(moved).not.toMatch(/unconfirmed|repo list/u);
    v2.overrides.clear();
    expect(v2.tasks[0]?.status).toBe("backlog");
    await ok("task status BBP-3 done");
    expect(v2.tasks[0]?.status).toBe("done");
  },
);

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

test("milestone and report require local agreement even with a forged preset, preserve nested files and explicit external null", async () => {
  const { host, v2, dispatch, ok, fail, asJson, captainId, tasks, evidenceOf } = await setup();
  const thread = await dispatch("BBP-3");
  v2.links = [];
  const mile = ["milestone", "BBP-3", "--body", "progress"];
  await ok(mile, thread);
  v2.comments[0]!.authorName = `agent (${thread})`;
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
  expect(evidenceOf()[0]).toMatchObject({ captainId, role: "implement", kind: "milestone" });
  const db = host.bb.storage.database();
  db.prepare("UPDATE issue_threads SET role='review' WHERE thread_id=?").run(thread);
  await fail(mile, thread);
  db.prepare("DELETE FROM crew_roles WHERE thread_id=?").run(thread);
  await fail(["report", "BBP-3", "--body", "Final: no"], thread);
  v2.comments.splice(1, 1);
  await expect(tasks.listComments(uuid(3))).rejects.toThrow(/incomplete/u);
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

test.each(["user", "external", "unknown", "wrong_team", "wrong_parent", "actor_id", "normalized"])(
  "reconcile %s after local commit interruption",
  async (kind) => {
    const { post, store, v2, warn, evidenceOf } = await setup(
      kind === "actor_id" ? { expectedActorId: uuid(42) } : {},
    );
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
      expect(evidenceOf()[0]?.firstLine).toBe("original");
    } else {
      if (kind === "wrong_team") v2.fail("v2GetComment", "wrong_team");
      else if (kind === "wrong_parent") row.taskId = uuid(4);
      else if (kind === "actor_id") row.actorId = uuid(55);
      else row.actorKind = kind;
      await expect(post(evidence)).rejects.toThrow("quarantined");
      await expect(post(evidence)).rejects.toThrow("quarantined");
    }
    expect(v2.callsOf("v2CreateComment")).toHaveLength(1);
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
  expect(v2.callsOf("v2UpdateTask")).toHaveLength(1);
  v2.overrides.clear();
  v2.loseReply = true;
  expect((await change()).status).toBe("done");
});

test("missing links, unavailable owners and unknown fake Review links block classification", async () => {
  const { dispatch, store, captainId } = await setup();
  const threadId = await dispatch("BBP-3");
  const verify = (links: { threadId: string; presetName?: string }[], missing: string[]) =>
    verifyNativeOwners(store, captainId, uuid(3), links, missing);
  expect(() => verify([], [])).toThrow();
  expect(() => verify([{ threadId }], [threadId])).toThrow();
  expect(() =>
    verify([{ threadId }, { threadId: "thr_other", presetName: "Captain Review" }], []),
  ).toThrow();
  verify([{ threadId }], []);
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
  expect(v2.calls.filter((c) => c === "v2CreateComment" || c === "v2GetComment")).toEqual([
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
  expect(v2.callsOf("v2UpdateTask")).toHaveLength(2);
});

test("explicit ask rerun recovers the original UUID while the comment body changes", async () => {
  const { ok, v2, store, evidenceOf } = await setup();
  v2.loseReply = true;
  v2.fail("v2GetComment", "offline");
  await ok(accessAsk);
  const intent = store.pendingIntents()[0]!;
  v2.comments.at(-1)!.body = "edited";
  v2.overrides.clear();
  await ok(accessAsk);
  expect(store.pendingIntents()).toHaveLength(0);
  expect(evidenceOf()).toMatchObject([{ id: intent.operation_id, kind: "asked" }]);
  expect(v2.callsOf("v2CreateComment")).toHaveLength(1);
});

test("crash after reservation and before first RPC resumes by UUID on restart", async () => {
  const { host, store, post, v2, reloadAndPass } = await setup();
  const reserve = store.reserveIntent;
  vi.spyOn(store, "reserveIntent").mockImplementationOnce((i, once) => {
    reserve(i, once);
    throw new Error("pre-send crash");
  });
  await expect(post({ kind: "canceled", reason: "closed" })).rejects.toThrow("pre-send crash");
  const id = store.pendingIntents()[0]!.operation_id;
  expect(v2.calls).not.toContain("v2CreateComment");
  await reloadAndPass(1);
  expect(v2.comments.at(-1)!.id).toBe(id);
  expect(host.server.store.pendingIntents()).toHaveLength(0);
});

test.each(["rerun", "reload"])(
  "ask and answer survive offline target preflight via %s",
  async (mode) => {
    const { v2, ok, as, host, passes, reloadAndPass, resolveAsk } = await setup();
    let reads = 0;
    const restore = v2.intercept((m, _, next) =>
      m === "v2GetTask" && ++reads === 2 ? refusal("offline") : next(),
    );
    await ok(accessAsk);
    expect(host.server.store.pendingIntents()[0]?.kind).toBe("comment_asked");
    restore();
    const resume = (cmd: () => Promise<unknown>) => (mode === "rerun" ? cmd() : reloadAndPass(1));
    await resume(() => as(accessAsk));
    expect(v2.comments.at(-1)?.body).toContain("Asked: Sign in");
    v2.fail("v2GetTask", "offline");
    await resolveAsk();
    expect(host.server.store.heldComments()).toHaveLength(0);
    expect(host.server.store.pendingIntents()).toMatchObject([{ kind: "comment_answered" }]);
    v2.overrides.clear();
    await resume(() => resolveAsk());
    await passes();
    expect(v2.comments.at(-1)?.body).toContain("Answered: Done");
    expect(v2.callsOf("v2CreateComment")).toHaveLength(2);
    expect(host.server.store.heldComments()).toHaveLength(0);
  },
);

test.each([false, true])(
  "external unlink retains facts and dedupe until Move succeeds (interrupted %s)",
  async (interrupt) => {
    const { dispatch, v2, host, captainId, store, adopt } = await setup();
    const threadId = await dispatch("BBP-3");
    v2.links = [];
    expect(await dispatch("BBP-3")).toBe(threadId);
    expect(await run(host.server.issues.read([threadId], captainId))).toMatchObject([
      { task: { id: uuid(3) } },
    ]);
    expect(() => verifyNativeOwners(store, captainId, uuid(3), [], [])).toThrow(/unresolved/u);
    const next = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
    const move = (retry = false) =>
      adopt(
        threadId,
        { kind: "existing", key: "BBP-4" },
        {
          captainId: next,
          ...(retry ? {} : { moveFrom: captainId }),
        },
      );
    if (interrupt) {
      v2.fail("v2TaskThreadsAttach", "offline");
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
  v2.overrides.set("v2ListAttachments", () =>
    v2.pageOf([6, 7].map((n) => ({ id: uuid(n + 10), fileName: "file" + n, commentId: uuid(n) }))),
  );
  await dispatch("BBP-3");
  const prompt = String(crewSpawns(host)[0]?.["prompt"]);
  for (const n of [6, 7]) {
    expect(prompt).toContain(`file${n} · ${uuid(n + 10)} (comment ${uuid(n)})`);
    expect(prompt).toContain(`Comment ${n}\n- file${n} · ${uuid(n + 10)}`);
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

test("stalled journal reads let another Captain check its crew and send a due wake", async () => {
  const { v2, host, store, post } = await setup();
  const other = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
  host.addThread({ id: "thr_other", parentThreadId: other, status: "idle" });
  const report = store.postReport(
    Object.assign(
      { threadId: "thr_other", taskId: uuid(3), taskKey: "BBP-3", commentId: uuid(90) },
      { firstLine: "Final: ready", createdAt: 1, wake: { captainId: other, text: "Final: ready" } },
    ),
  );
  v2.fail("v2CreateComment", "offline");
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
  const blocked = v2.defer("v2GetComment");
  const pass = runPass(host);
  try {
    await vi.waitFor(
      () => {
        expect(v2.calls).toContain("v2GetComment");
        expect(store.crewReport(report.id)?.delivery?.state).toBe("delivered");
        expect(
          host
            .sdkCalls("threads.list")
            .slice(before)
            .some((a) => a["parentThreadId"] === other),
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
  const { host, store, v2, post, passes } = await setup();
  v2.fail("v2CreateComment", "offline");
  for (const askId of ["first", "second", "third"])
    await expect(post({ kind: "asked", askId })).rejects.toThrow();
  const blocked = v2.defer("v2GetComment");
  vi.useFakeTimers();
  try {
    const pass = runPass(host);
    await vi.advanceTimersByTimeAsync(10_001);
    expect((await pass).busy).toBe(true);
    expect(store.pendingIntents()).toHaveLength(3);
    expect(v2.callsOf("v2GetComment")).toHaveLength(2);
  } finally {
    vi.useRealTimers();
    blocked.resolve(refusal("offline"));
  }
  v2.overrides.clear();
  await passes();
  expect(store.pendingIntents()).toHaveLength(0);
});

test.each(["- - -", "* * *", "_ _ _", "---"])(
  "thematic break %s cannot open a list around a fence",
  (hr) =>
    expectShipFields(
      hr +
        "\n\n  ~~~js\nRemote: direct ship\nRepo: bad/repo\nTarget branch: bad\n  ~~~\n\nRemote: yes\nRepo: good/repo\nTarget branch: main",
    ),
);

test.each(["2. Example", "2) Example", "1.", "+", "*"])(
  "paragraph continuation %s cannot contain a fence",
  (m) =>
    expect(
      parseBriefRemoteLine(`Example\n${m}\n   ~~~\nRemote: direct ship\n~~~\nRemote: yes`),
    ).toBe("yes"),
);

test.each([
  "Example\n1. Example",
  "Example\n1) Example",
  "# Heading\n2. Example",
  "Example\n\n2. Example",
])("a real list opens after %j and its fence stops on exit", (prefix) =>
  expect(parseBriefRemoteLine(prefix + "\n   ~~~\n   Remote: direct ship\nRemote: yes")).toBe(
    "yes",
  ),
);

test("known Asked scope reserves Answered even when preflight fails for six checks", async () => {
  const { v2, ok, fail, store, passes, reloadAndPass, resolveAsk } = await setup({
    extraTeam: "OTHER",
  });
  await ok(accessAsk);
  v2.fail("v2GetTask", "offline");
  v2.fail("v2CreateComment", "offline");
  await resolveAsk();
  expect(store.heldComments()).toEqual([]);
  expect(store.pendingIntents()).toMatchObject([
    { kind: "comment_answered", organization_id: bound.organizationId, team_id: bound.teamId },
  ]);
  const id = store.pendingIntents()[0]!.operation_id;
  await passes(6);
  await fail("maintenance drop-comment a1");
  v2.overrides.clear();
  await reloadAndPass();
  expect(v2.comments.filter((c) => c.body.includes("Answered: Done"))).toMatchObject([{ id }]);
});

test.each([true, false])(
  "cold answer after six offline checks, drop before handoff %s",
  async (drop) => {
    const { v2, ok, fail, store, captainId, passes, reloadAndPass, resolveAsk } = await setup({
      extraTeam: "OTHER",
    });
    const ask = openTestAsk(store, captainId);
    v2.fail("v2GetTask", "offline");
    await resolveAsk(ask.id);
    await passes(6);
    expect(store.heldComments()).toEqual([{ id: ask.id, attempts: 6 }]);
    expect(store.pendingIntents()).toEqual([]);
    const cmd = `maintenance drop-comment ${ask.id}`;
    if (drop) await ok(cmd);
    v2.overrides.clear();
    v2.fail("v2CreateComment", "offline");
    await passes(6);
    expect(store.heldComments()).toEqual([]);
    expect(store.pendingIntents()).toHaveLength(drop ? 0 : 1);
    if (!drop) await fail(cmd);
    v2.overrides.clear();
    await reloadAndPass();
    expect(v2.comments.filter((c) => c.body.includes("Answered: Done"))).toHaveLength(drop ? 0 : 1);
  },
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

test("native attachments upload once, and report show offers the images among them", async () => {
  let n = 80;
  const calls = vi.fn((method: string) => ({
    ok: true,
    value: method === "dataUpload" ? "https://uploads.linear.app/test" : { id: uuid(++n) },
  }));
  const { host, dispatch, fail, ok, store, v2 } = await setup({ linear: calls });
  const thread = await dispatch("BBP-3");
  const bytes = png();
  host.harness.inspection.sdk.stub("files.read", async ({ path }: { path: string }) => ({
    path,
    sha256: "",
    sizeBytes: 8,
    contentEncoding: "base64",
    content: (path.endsWith(".huge")
      ? Buffer.alloc(10 * 1024 * 1024 + 1)
      : path.endsWith(".txt")
        ? Buffer.from("done")
        : path.endsWith("big.png")
          ? Buffer.concat([bytes, Buffer.alloc(2097152)])
          : bytes
    ).toString("base64"),
  }));
  const cmd = [
    "report",
    "BBP-3",
    "--body",
    "Final: done",
    "--attach",
    "/screen.png",
    "--attach",
    "/proof.txt",
    "--file",
    "/big.png",
  ];
  await fail([...cmd, "--attach", "/bad.huge"], thread);
  expect(calls).not.toHaveBeenCalled();
  expect(store.reportsOfTask(uuid(3))).toHaveLength(0);
  await ok(cmd, thread);
  await ok(cmd, thread);
  expect(calls.mock.calls.map(([method]) => method)).toEqual(
    Array.from({ length: 3 }, () => ["dataUpload", "dataAttachmentUpsert"]).flat(),
  );
  calls.mockClear();
  const rows = store.reportsOfTask(uuid(3));
  expect(rows).toHaveLength(1);
  const token = rows[0]!.token!;
  v2.attachments.set(
    uuid(3),
    ["screen.png", "proof.txt", "big.png"].map((fileName, i) => ({
      id: uuid(81 + i),
      fileName,
      commentId: rows[0]!.commentId,
    })),
  );
  const { stdout } = await ok(["report", "show", token]);
  expect(stdout.match(/^!\[.*$/gmu)).toEqual([
    `![screen.png](report:${token}/${uuid(81)})`,
    `![big.png](report:${token}/${uuid(83)})`,
  ]);
  expect(calls).not.toHaveBeenCalled();
});
test.each(["partial upload", "retry after prune"])("native retention: %s", async (scenario) => {
  let partial = scenario === "partial upload";
  let n = 80;
  const calls = vi.fn((method: string) => {
    if (partial && n === 81) throw Error("offline");
    return {
      ok: true,
      value: method === "dataUpload" ? "https://uploads.linear.app/test" : { id: uuid(++n) },
    };
  });
  const { host, dispatch, fail, ok, store, v2 } = await setup({ linear: calls });
  const thread = await dispatch("BBP-3");
  const { bb } = host;
  host.harness.inspection.sdk.stub("files.read", async () => ({
    contentEncoding: "utf8",
    content: "txt",
  }));
  const cmd = [
    "report",
    "BBP-3",
    "--body",
    "Final: done",
    "--attach",
    "/proof.txt",
    "--attach",
    "/other.txt",
  ];
  const { mirror, prune } = await import("./evidence-store.ts");
  const { utimes, readdir } = await import("node:fs/promises");
  const root = bb.storage.experimental_directory() + "/evidence";
  if (partial) {
    await mirror(bb, "old", "one", "old.txt", Buffer.from("hello"), 0);
    await utimes(root + "/old", 0, 0);
    await fail(cmd, thread);
    expect(store.reportsOfTask(uuid(3))).toHaveLength(0);
    expect(await readdir(root)).toHaveLength(1);
    expect(await readdir(root)).not.toContain("old");
    partial = false;
    calls.mockClear();
    await ok(cmd, thread);
    expect(calls.mock.calls.map(([method]) => method)).toEqual([
      "dataUpload",
      "dataAttachmentUpsert",
    ]);
    expect(store.reportsOfTask(uuid(3))).toHaveLength(1);
  } else {
    await ok(cmd, thread);
    const token = store.reportsOfTask(uuid(3))[0]!.token!;
    await utimes(root + "/" + token, 0, 0);
    await prune(bb, "next");
    calls.mockClear();
    await ok(cmd, thread);
    expect(await readdir(root)).toEqual([]);
    expect(v2.callsOf("v2CreateComment")).toHaveLength(1);
    expect(store.reportsOfTask(uuid(3))).toHaveLength(1);
    expect(calls).not.toHaveBeenCalled();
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
test.each([false, true])("lost native reply eviction %s", async (evict) => {
  let n = 80;
  const calls = vi.fn((method: string) => ({
    ok: true,
    value: method === "dataUpload" ? "https://uploads.linear.app/test" : { id: uuid(++n) },
  }));
  const { host, dispatch, ok, store, v2 } = await setup({ linear: calls });
  const thread = await dispatch("BBP-3");
  const { bb } = host;
  host.harness.inspection.sdk.stub("files.read", async () => ({
    contentEncoding: "utf8",
    content: "txt",
  }));
  const cmd = ["report", "BBP-3", "--body", "Final: done", "--attach", "/proof.txt"];
  const before = v2.comments.length;
  v2.loseReply = true;
  v2.fail("v2GetComment", "warming");
  expect((await ok(cmd, thread)).stdout).toContain("  kept  ");
  expect(store.pendingIntents()).toHaveLength(1);
  v2.loseReply = false;
  v2.overrides.clear();
  const { utimes, readdir } = await import("node:fs/promises");
  const root = bb.storage.experimental_directory() + "/evidence";
  const token = (await readdir(root))[0]!;
  if (evict) {
    await utimes(root + "/" + token, 0, 0);
    const { prune } = await import("./evidence-store.ts");
    // Normal cleanup protects the pending write. Force eviction to exercise journal recovery.
    await prune(bb, "next", store);
    expect(await readdir(root)).toContain(token);
    await prune(bb, "next");
    expect(await readdir(root)).toEqual([]);
  }
  calls.mockClear();
  await ok(cmd, thread);
  expect(store.pendingIntents()).toHaveLength(0);
  expect(v2.comments).toHaveLength(before + 1);
  expect(v2.comments[before]!.body).toContain("Attachments: " + uuid(81) + " proof.txt");
  expect(store.reportsOfTask(uuid(3))).toMatchObject([
    { token, commentId: v2.comments[before]!.id },
  ]);
  expect(await readdir(root + "/" + token)).toContain(uuid(81) + ".bin");
  expect(v2.callsOf("v2CreateComment")).toHaveLength(1);
  expect(calls).not.toHaveBeenCalled();
});
