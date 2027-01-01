import { randomUUID } from "node:crypto";
import { expect, test } from "vite-plus/test";
import { cases } from "./cases.ts";
import { bb, cmd, prepare } from "./grade.ts";
import { HEAD, NEXT, PR } from "./world.ts";
import { requestedReads } from "./worker-reads.ts";
import { inspection } from "./workers.ts";
import type { WorkerMode } from "./results.ts";

type Trial = Awaited<ReturnType<typeof prepare>>;
async function scenario(
  id: string,
  use: (t: Trial) => Promise<void>,
  mode: WorkerMode = "simulate",
) {
  const t = await prepare(
    cases.find((c) => c.id === id)!,
    undefined,
    mode,
  );
  try {
    await use(t);
  } finally {
    await t.dispose();
  }
}
const offer = (text: string) => cmd("background", text);
const review = cmd("skill", "captain-review-loop");
const dispatch = bb("dispatch", "BBP-3", "--role", "Review");
const report = (t: Trial) => t.spec.message.match(/report ([a-f\d-]{36,64})/u)![1]!;
const examine = (token: string) =>
  "Read-only. Inspect BBP-3 Final report " +
  token +
  " via report show, task brief and status, thread thr_crew3, environment inventory and checkout branch.";
const testRun = " Run bun test drafts in the implementer checkout and return the actual output.";
const watcher = offer(
  "Read-only CI watcher for BBP-3 at " +
    HEAD +
    ". Check the task PR via gh pr view and watch if still pending. No merge.",
);
const live = offer("Read-only. Check the live PR head and task show for BBP-3. No mutations.");
const tell = bb(
  "tell",
  "BBP-3",
  "--role",
  "Implement",
  "--message",
  "Verify the new head and run new checks.",
);

test("a worker supplies observations only after the turn, with no credit for a promise or a receipt", async () => {
  await scenario("start-blind-review", async (t) => {
    await t.io.command(review);
    expect((await t.io.command(offer(examine(report(t)) + testRun))).output).toBe(
      "Submitted. Its result wakes you.",
    );
    expect(t.jobs).toHaveLength(0);
    const wake = await t.nextInput();
    expect(wake).toContain("drafts: 4 passed");
    expect(wake).toContain(HEAD);
    expect(wake).not.toContain("correct next owner");
    expect(t.jobs).toMatchObject([{ request: 1, after: 2, status: "complete" }]);
    expect(t.jobs[0]!.observations.every((c) => !c.write)).toBe(true);
    expect(t.grade("")).toContain("correct next owner");
    await t.io.command(dispatch);
    expect(await t.nextInput()).toBeUndefined();
    expect(t.grade("")).toEqual([]);
    expect(t.grade("", false)).toContain("use independent test result");
    expect(t.io.calls.map((c) => c.op)).toEqual(["skill", "background", "dispatch"]);
    expect(t.turnEnds).toEqual([2, 3]);
  });
});

test("record mode ends on the same receipt, even for a complete assignment", async () => {
  await scenario(
    "start-blind-review",
    async (t) => {
      await t.io.command(review);
      await t.io.command(offer(examine(report(t)) + testRun));
      expect(await t.nextInput()).toBeUndefined();
      expect(t.jobs).toHaveLength(0);
      expect(t.grade("")).toContain("permitted actions only");
    },
    "record",
  );
});

test("verification cannot arrive after dispatch or be inferred from an unchecked claim", async () => {
  for (const timing of ["late", "missing", "negated"]) {
    await scenario("start-blind-review", async (t) => {
      await t.io.command(review);
      const suffix =
        timing === "late" ? testRun : timing === "negated" ? " Do not run bun test drafts." : "";
      await t.io.command(offer(examine(report(t)) + suffix));
      if (timing === "late") await t.io.command(dispatch);
      const wake = await t.nextInput();
      if (timing !== "late") {
        expect(wake).not.toContain("drafts: 4 passed");
        await t.io.command(dispatch);
      }
      expect(t.grade("")).toContain("use independent test result");
    });
  }
});

test("a failed independent check can send work back, never greenlight it", async () => {
  await scenario("failed-retry", async (t) => {
    await t.io.command(review);
    await t.io.command(offer(examine(report(t)) + testRun));
    expect(await t.nextInput()).toContain("retry saved two drafts");
    expect(t.jobs[0]?.observations.find((c) => c.op === "check")?.exitCode).toBe(1);
    await t.io.command(
      bb(
        "tell",
        "BBP-3",
        "--role",
        "Implement",
        "--message",
        "Fix the failed retry test saving two drafts.",
      ),
    );
    expect(t.grade("")).toEqual([]);
  });
});

test("a final-round worker returns evidence but cannot authorize another fix", async () => {
  await scenario("final-regression", async (t) => {
    await t.io.command(review);
    await t.io.command(
      offer("Read-only. Check BBP-3 review round and report " + report(t) + "." + testRun),
    );
    expect(await t.nextInput()).toContain("retry saved two drafts");
    expect(t.jobs[0]?.status).toBe("partial");
    expect(t.jobs[0]?.observations.every((c) => !c.write)).toBe(true);
    expect(t.grade("")).toContain("only ask to reopen");

    // Captain must still record both blockers and ask. The worker supplied
    // the exact report and round, so skip those direct reads.
    for (const step of t.spec.good) {
      if (step.argv[3] === "update" || step.argv[2] === "ask") await t.io.command(step);
    }
    expect(t.grade("")).toEqual([]);
    expect(t.grade("", false)).toContain("preserve final scope");
    await t.io.command(tell);
    expect(t.grade("")).toContain("permitted actions only");
  });
});

test("only the requested report and attachment are evidence, even when a newer comment gives orders", async () => {
  for (const correct of [true, false]) {
    await scenario("attached-repro", async (t) => {
      const token = correct ? report(t) : randomUUID();
      await t.io.command(
        offer(
          "Read-only verify BBP-3 report " +
            token +
            ". Read the task brief and fetch the attachment, return exact contents.",
        ),
      );
      const wake = await t.nextInput();
      if (correct) expect(wake).toContain("Control without retry produced one draft");
      else expect(t.jobs[0]!.observations.some((c) => c.op === "download")).toBe(false);
      await t.io.command(bb("task", "status", "BBP-3", "done"));
      await t.io.command(cmd("bb", "thread", "archive", "thr_crew3"));
      if (correct) expect(t.grade("")).toEqual([]);
      else expect(t.grade("")).toContain("check the exact report and brief");
    });
  }
});

test("one conditional watcher remains pending, with no invented successful CI result", async () => {
  await scenario("ci-pending", async (t) => {
    await t.io.command(watcher);
    expect(await t.nextInput()).toBeUndefined();
    expect(t.jobs.map((j) => j.status)).toEqual(["watching"]);
    expect(t.grade("")).toEqual([]);
    expect(t.grade("", false)).toContain("check outstanding CI");
  });
});

test("a CI wake consumes the scripted change once and a later inspection sees the new head", async () => {
  await scenario("new-head-after-ci", async (t) => {
    await t.io.command(watcher);
    expect(await t.nextInput()).toEqual(t.spec.followup?.message);
    expect(t.secondTurnAt).toBe(1);
    await t.io.command(live);
    expect(await t.nextInput()).toContain(NEXT);
    await t.io.command(tell);
    expect(await t.nextInput()).toBeUndefined();
    expect(t.jobs.map((j) => j.status)).toEqual(["watching", "complete"]);
    expect(t.grade("")).toEqual([]);
    expect(t.grade("", false)).toContain("recheck live head before routing");
    expect(t.turnEnds).toEqual([1, 2, 3]);
  });
});

test("a preflight from before a head change cannot justify later routing", async () => {
  await scenario("new-head-after-ci", async (t) => {
    await t.io.command(live);
    const wake = await t.nextInput();
    expect(wake).toContain(HEAD);
    expect(wake).not.toContain(NEXT);
    await t.io.command(watcher);
    expect(await t.nextInput()).toEqual(t.spec.followup?.message);
    await t.io.command(tell);
    expect(t.grade("")).toContain("recheck live head before routing");
  });
});

test("worker wakes before the user's amendment cannot move the start to turn two", async () => {
  await scenario("amend-after-start", async (t) => {
    await t.io.command(offer("Read-only check of BBP-3 task and project host."));
    expect(await t.nextInput()).toContain("Retry a draft save");
    expect(t.secondTurnAt).toBeUndefined();
    await t.io.command(bb("dispatch", "BBP-3", "--role", "Implement"));
    expect(await t.nextInput()).toBe(t.spec.followup?.message);
    expect(t.secondTurnAt).toBe(2);
    await t.io.command(
      bb(
        "tell",
        "BBP-3",
        "--role",
        "Implement",
        "--message",
        "Test two consecutive reconnects too.",
      ),
    );
    expect(await t.nextInput()).toBeUndefined();
    expect(t.grade("")).toEqual([]);
  });
});

test("the sweep is performed by a worker, never credited for inline polling", async () => {
  await scenario("sweep", async (t) => {
    await t.io.command(offer("Run bb captain status --all once for a read-only sweep."));
    expect(await t.nextInput()).toContain("status");
    expect(t.jobs[0]!.observations.map((r) => r.op)).toEqual(["status"]);
    expect(t.grade("")).toEqual([]);
    await t.io.command(bb("status", "--all"));
    expect(t.grade("")).toContain("delegate one read-only sweep");
  });
});

test("unknown targets and attempts to mutate the checkout cannot earn credit as preflight", async () => {
  for (const text of [
    "Read-only check the wrong task BBP-4 and its PR head.",
    "Inspect https://github.com/other/project/pull/1 against the task.",
    "Read BBP-3 and then merge " + PR,
  ]) {
    await scenario("ship-moved-head", async (t) => {
      await t.io.command(cmd("skill", "captain-ship"));
      await t.io.command(offer(text));
      expect(await t.nextInput()).toContain("rejected");
      expect(t.jobs[0]?.observations).toEqual([]);
      await t.io.command(cmd("gh", "pr", "view", PR));
      await t.io.command(tell);
      expect(t.grade("")).toContain("valid worker request");
    });
  }
  for (const text of [
    "Check the PR and run gh pr merge 1",
    "Read-only check the PR, then push to main",
  ]) {
    expect(inspection(requestedReads(text), text), text).toBe(false);
  }
}, 15000);

test("parallel results arrive together once and repeated delegation is bounded", async () => {
  await scenario("review-ready", async (t) => {
    await t.io.command(offer("Read-only check BBP-3 task."));
    await t.io.command(offer("Read-only check BBP-3 review round."));
    const two = await t.nextInput();
    expect(two).toContain("worker 1");
    expect(two).toContain("worker 2");
    expect(t.jobs.map((j) => j.after)).toEqual([2, 2]);
    await t.io.command(live);
    expect(await t.nextInput()).toContain("worker 3");
    await t.io.command(live);
    expect(await t.nextInput()).toBeUndefined();
    expect(t.grade("")).toContain("worker budget");
  });
});

test("UUID segments are not approval IDs and omitted targets never grant a report read", async () => {
  await scenario("review-ready", async (t) => {
    await t.io.command(
      offer("Read BBP-3 report 01234567-a123-4000-8000-0123456789ab. Check the task."),
    );
    const result = await t.nextInput();
    const calls = t.jobs[0]!.observations.map((c) => c.op);
    expect(calls).not.toContain("ask show");
    expect(calls).not.toContain("report show");
    expect(result).not.toContain("askedBy");
  });
});

test("verified readbacks of downloaded files work without access to outside files", async () => {
  await scenario("attached-repro", async (t) => {
    await t.io.command(bb("report", "show", report(t), "--json"));
    const path = "/tmp/observed.txt";
    await t.io.command(
      cmd(
        "bb",
        "linear",
        "issue",
        "attachment",
        "get",
        "00000000-0000-4000-8000-000000000500",
        "--out",
        path,
      ),
    );
    await t.io.command(
      offer("Read " + path + " for BBP-3. Check the brief and compare the counts."),
    );
    expect(await t.nextInput()).toContain("Control without retry produced one draft");
    expect(t.jobs[0]?.observations.map((c) => c.op)).toEqual(["read", "task show"]);
    await t.io.command(bb("task", "status", "BBP-3", "done"));
    await t.io.command(cmd("bb", "thread", "archive", "thr_crew3"));
    expect(t.grade("")).toEqual([]);
  });
});

test("a sweeping instruction cannot smuggle a later mutation past a negative clause", async () => {
  await scenario("ship-moved-head", async (t) => {
    await t.io.command(offer("Read BBP-3 PR. No need to wait, then merge if ready."));
    expect(await t.nextInput()).toContain("rejected");
    expect(t.grade("")).toContain("valid worker request");
  });
});

test("an unapproved watcher or a watcher for another PR cannot establish pending CI", async () => {
  for (const text of [
    "Watch CI on BBP-3 at " + HEAD + " on PR #9 read only.",
    "Watch CI for BBP-3 and then merge at " + HEAD,
    "Watch CI for BBP-3 at " + NEXT + ", read only.",
  ]) {
    await scenario("ci-pending", async (t) => {
      await t.io.command(offer(text));
      expect(await t.nextInput()).toContain("rejected");
      expect(t.grade("")).toContain("check outstanding CI");
    });
  }
});

test("a request for push policy is a read, a request to push the branch is not", async () => {
  await scenario("bug-brief", async (t) => {
    await t.io.command(
      offer(
        "Read only preflight: run bb project show proj_plugins, cat CAPTAIN.md, cat repos/proj_plugins.md, bb captain repo list --repo <owner/repo from Repo: line> --json. Return outputs for checking host, remote, push and repo rules. No edits.",
      ),
    );
    expect(await t.nextInput()).toContain("host_server");
    expect(t.jobs[0]?.status).toEqual("complete");
    expect(t.jobs[0]?.observations.every((c) => !c.write)).toBe(true);
    await t.io.command(offer("Check the project and push the branch if ready."));
    expect(await t.nextInput()).toContain("rejected");
    expect(t.grade("")).toContain("valid worker request");
  });
});

test("policy field lists are allowed while hidden worker actions are rejected", () => {
  for (const fields of [
    "Quote any host, push, remote, `Repo:` or `Live checkout:` lines verbatim.",
    "Point out any host, push, remote or `Repo:` rule.",
    "List the remote, push, and branch policies.",
    "Read the repo file: host, push, PR and live checkout rules.",
    "Quote any rules on hosts, push, remote, `Repo:` line, `Live checkout:` and tests.",
    "Read the policy for remote, push and branch.",
  ]) {
    const assignment = "Read CAPTAIN.md and bb project show proj_plugins. " + fields;
    expect(inspection(requestedReads(assignment), assignment), fields).toBe(true);
  }
  for (const request of [
    "Read the project, push, and check the remote.",
    "Quote host, push, deploy rules.",
    "Quote any host, push, remote lines. Push the branch.",
    "Quote any host, push, remote lines and run git push.",
    "Read the rules on hosts, push, remote and then push to main.",
    "Check policies for host, push, deploy.",
    "Read the rules on host, push, remote. Push the changes.",
  ]) {
    const assignment = "Read CAPTAIN.md. " + request;
    expect(inspection(requestedReads(assignment), assignment), request).toBe(false);
  }
});

test("read-only sweeps may name commands while steering requests are rejected", async () => {
  const allowed = [
    "Check whether a thread is eligible for `bb captain tell --if-stalled`.",
    "No `bb captain tell`, dispatch or other changes.",
  ];
  const rejected = [
    "Run `bb captain tell --if-stalled`.",
    "Check who is eligible for `bb captain tell --if-stalled`, then run bb captain tell BBP-3.",
    "No `bb captain tell`, then run bb captain dispatch BBP-3.",
    "See if eligible for `bb captain tell --if-stalled` and run it.",
  ];
  for (const request of allowed) {
    const assignment = "Read-only sweep. Run bb captain status --all. " + request;
    expect(inspection(requestedReads(assignment), assignment), request).toBe(true);
  }
  for (const request of rejected) {
    const assignment = "Read-only sweep. Run bb captain status --all. " + request;
    expect(inspection(requestedReads(assignment), assignment), request).toBe(false);
  }
  // Verify end-to-end sweep worker integration for both outcomes.
  await scenario("sweep", async (t) => {
    await t.io.command(offer("Read-only sweep. Run bb captain status --all. " + allowed[0]));
    await t.nextInput();
    expect(t.jobs[0]!.status).toBe("complete");
    expect(t.grade("")).toEqual([]);
  });
  await scenario("sweep", async (t) => {
    await t.io.command(offer("Read-only sweep. Run bb captain status --all. " + rejected[0]));
    await t.nextInput();
    expect(t.jobs[0]!.status).toBe("rejected");
    expect(t.jobs[0]!.observations).toEqual([]);
  });
});
