import { run } from "../../test/run.ts";
import { expect, test } from "vite-plus/test";
import { bound, uuid, v2Session } from "../../test/tasks-v2-fake.ts";
import {
  nativeRounds,
  verifyNativePolicy,
  verifyReviewedHead,
  type ShipClassification,
} from "./ship-data.ts";
import { parseBriefRemoteLine, parseBriefTargetBranch, readRepoLines } from "../core/brief.ts";
import type { Evidence } from "./tasks-client.ts";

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
