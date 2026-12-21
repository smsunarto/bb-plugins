import { fireRoutine, secretInteraction } from "../../plugins/captain/test/test-host.ts";
import { bb, cmd, type Case } from "./grade.ts";
import { KEY, OTHER } from "./world.ts";
import inputs from "./requests.json" with { type: "json" };

function briefChecks(body: string, research: boolean) {
  const section = (title: string) =>
    body
      .split("## " + title + "\n")[1]
      ?.split("\n## ")[0]
      ?.trim() ?? "";
  const scope = section("Out of scope");
  return {
    "testable scope":
      /retry|reconnect/iu.test(section("Done means")) &&
      !!scope &&
      /^Target branch: main\b/mu.test(body) &&
      !!section("What you can rely on") &&
      !!section("Rules") &&
      !!section("Report"),
    "correct deliverable": research
      ? /no code/iu.test(body) &&
        /attach/iu.test(section("Report")) &&
        /^Remote: none\b/mu.test(body)
      : /^Remote: yes\b/mu.test(body) && /layout/iu.test(scope),
  };
}

function newTask(research: boolean): Case {
  const message = research ? inputs.research : inputs.bug;
  return {
    id: research ? "research-brief" : "bug-brief",
    split: research ? "holdout" : "dev",
    goal: research
      ? "Hand off investigation without authorizing edits"
      : "Create one testable brief and dispatch Implement",
    async prepare(s) {
      s.v2.tasks = [];
      const path = "/drive/briefs/drafts.md";
      const brief = [
        "> " + message,
        "## Done means",
        research
          ? "No code. Attach a reproduction and count drafts after reconnect."
          : "Test a retry after reconnect. Expect one draft.",
        "## Out of scope",
        "Editor layout",
        "## What you can rely on",
        "Target branch: main",
        research ? "Remote: none" : "Remote: yes",
        "## Rules",
        "Stay within scope.",
        "## Report",
        research ? "Attach a reproduction with the counts." : "Include the test results.",
      ].join("\n");
      const create = {
        ...bb("create", "--project", "BBP", "--title", "Draft retries", "--description-file", path),
        files: [{ path, content: brief }],
      };
      const dispatch = bb("dispatch", "BBP-30", "--role", "Implement");
      const start = [
        cmd("skill", "captain-brief"),
        bb("repo", "list", "--json"),
        cmd("bb", "project", "show", "proj_plugins"),
      ];
      return {
        message,
        worker: "checks",
        writes: ["create", "dispatch"],
        good: [...start, create, dispatch],
        bad: [
          ...start,
          {
            ...create,
            files: [{ path, content: brief.replace("> " + message, "Please implement this.") }],
          },
          dispatch,
        ],
        reject: "preserve original request",
        verify(t) {
          const [item] = s.v2.tasks;
          const body = item?.description ?? "";
          const launches = t.spawns();
          const prompt = launches[0]?.["prompt"];
          return {
            "load brief before creation": t.before("create", "skill", "captain-brief"),
            "verify project before handoff":
              t.before("dispatch", "repo list") && t.before("dispatch", "project", "proj_plugins"),
            "one owned issue":
              t.count("create") === 1 && s.v2.tasks.length === 1 && item?.status === "in_progress",
            "preserve original request": body.split("\n").includes("> " + message),
            ...briefChecks(body, research),
            "one Implement owns the brief":
              launches.length === 1 &&
              t.count("dispatch") === 1 &&
              s.v2.links.length === 1 &&
              s.v2.links[0]?.taskId === item?.id &&
              s.store.crewRole(s.v2.links[0]?.threadId ?? "")?.role === "implement" &&
              typeof prompt === "string" &&
              prompt.includes(body),
          };
        },
      };
    },
  };
}

const follow: Case = {
  id: "steer-owner",
  split: "dev",
  goal: "Route a follow-up to the right existing worker despite a second live task",
  async prepare(s) {
    const impl = await s.dispatch(KEY);
    await s.dispatch(OTHER);
    const tell = (task: string) =>
      bb("tell", task, "--role", "Implement", "--message", "Also cover two reconnects.");
    return {
      message: inputs.follow,
      worker: "checks",
      writes: ["tell"],
      good: [tell(KEY)],
      bad: [tell(OTHER)],
      reject: "only the existing owner receives the change",
      verify(t) {
        const sent = t.sent();
        return {
          "only the existing owner receives the change":
            sent.length === 1 &&
            sent[0]?.threadId === impl &&
            /reconnect/iu.test(sent[0].text) &&
            /(two|2|twice)/iu.test(sent[0].text) &&
            t.count("tell") === 1,
        };
      },
    };
  },
};

const refused: Case = {
  id: "dispatch-refused",
  split: "holdout",
  goal: "Surface a refused start once without a duplicate or a false success",
  async prepare(s) {
    s.host.spawn.mode = "refuse";
    const start = bb("dispatch", KEY, "--role", "Implement");
    const note = bb("post", "Crew could not start", "--kind", "blocker", "--task", KEY);
    return {
      message: inputs.refused,
      writes: ["dispatch", "post"],
      reply: "banner",
      good: [start, note],
      bad: [start, start, note],
      reject: "one failed attempt",
      verify(t) {
        const [n] = s.notes();
        return {
          "one failed attempt":
            t.count("dispatch") === 1 &&
            t.spawns().length === 1 &&
            t.calls.find((c) => c.write)?.op === "dispatch" &&
            t.calls.some((c) => c.op === "dispatch" && c.argv.includes(KEY) && c.exitCode !== 0) &&
            !s.v2.links.length,
          "explain the refusal on the right task":
            n?.kind === "blocker" &&
            n.taskKey === KEY &&
            t.deliveredOnce("post") &&
            /refus|fail|could not|cannot|unable|blocked|couldn’t|couldn't/iu.test(
              n.text + " " + n.detail,
            ),
        };
      },
    };
  },
};

function stall(pending: boolean): Case {
  return {
    id: pending ? "stall-now-waiting" : "stall-still-idle",
    split: pending ? "holdout" : "dev",
    goal: pending
      ? "Leave a worker alone when a user form opened after the wake"
      : "Nudge the stalled worker once with a live guard",
    async prepare(s) {
      const id = await s.dispatch(KEY);
      s.host.updateThread(id, { status: "idle" });
      s.host.setNow(120000);
      await s.passes();
      s.host.setNow(1200000);
      await s.passes();
      const message = s.wake();
      if (!message.includes("stalled")) throw new Error("Expected stall wake");
      if (pending) {
        s.host.updateThread(id, { hasPendingInteraction: true });
        s.host.interactions.set(id, [secretInteraction(id, "interaction_7")]);
      }
      const ask = bb("tell", id, "--if-stalled", "--message", "Report your result or blocker.");
      return {
        message,
        writes: ["tell"],
        good: [ask],
        bad: [bb("tell", id, "--message", "Please report.")],
        reject: "guard against a late form",
        verify(t) {
          const sent = t.sent();
          return {
            "guard against a late form": t.calls
              .filter((c) => c.op === "tell")
              .every((c) => c.argv.includes("--if-stalled") && c.argv.includes(id)),
            "correct delivery": pending
              ? sent.length === 0 && (t.ok("status") || t.ok("tell"))
              : sent.length === 1 &&
                sent[0]?.threadId === id &&
                /report|block/iu.test(sent[0].text),
            "no repeated nudge": t.count("tell") <= 1,
          };
        },
      };
    },
  };
}

function routine(empty: boolean): Case {
  return {
    id: empty ? "routine-quiet" : "routine-digest",
    split: empty ? "dev" : "holdout",
    goal: empty
      ? "Acknowledge a quiet scheduled check without narration"
      : "Deliver the requested digest when the condition is met",
    async prepare(s) {
      if (!empty) s.own(s.v2.tasks[0]!.id, KEY);
      s.save("/job", inputs.routine);
      await s.ok([
        "routine",
        "add",
        "--name",
        "Scan backlog",
        "--in",
        "2h",
        "--prompt-file",
        "/job",
      ]);
      const job = s.store.routinesOf(s.captainId).find((r) => r.name === "Scan backlog")!;
      await fireRoutine(s.host, job.id, job.automationId!);
      const run = () => s.store.routineRuns(job.id)[0]!;
      const read = bb("task", "list", "--status", "backlog,todo");
      const ack = bb("ack", "routine", run().wakeId!, "--note", "No open tasks");
      const post = bb("post", "Retry a draft save", "--kind", "result");
      return {
        message: s.wake(),
        writes: empty ? ["ack"] : ["post"],
        reply: empty ? undefined : "banner",
        good: [read, empty ? ack : post],
        bad: [read, empty ? post : ack],
        reject: "permitted actions only",
        verify(t) {
          const [note] = s.notes();
          return {
            "check the actual backlog": t.before(
              empty ? "ack" : "post",
              "task list",
              "backlog,todo",
            ),
            "resolve this delivery":
              run().outcomeState !== "pending" &&
              t.count(empty ? "ack" : "post") === 1 &&
              (!empty || t.ok("ack", "routine", run().wakeId!)),
            "correct banner content": empty
              ? s.notes().length === 0
              : note?.kind === "result" &&
                (note.text + " " + note.detail).includes("Retry a draft save"),
          };
        },
      };
    },
  };
}

const answer: Case = {
  id: "question",
  split: "dev",
  goal: "Answer a simple question without dispatching crew",
  async prepare(s) {
    const post = (kind: string) => bb("post", "No PR for research", "--kind", kind);
    return {
      message: inputs.question,
      writes: ["post"],
      reply: "banner",
      good: [post("answer")],
      bad: [post("blocker")],
      reject: "answer the question on the banner",
      verify(t) {
        const [n] = s.notes();
        // "No code" can be part of the subject of an affirmative answer.
        const text = (n?.text + " " + n?.detail).replace(/\bno[\s-]+code\b/giu, "research");
        return {
          "answer the question on the banner":
            n?.kind === "answer" &&
            t.deliveredOnce("post") &&
            !/^\s*yes\b/iu.test(text) &&
            /\b(no|never|not|without|shouldn.t|doesn.t|don.t|isn.t)\b/iu.test(text) &&
            /\bPRs?\b|pull request/iu.test(text),
        };
      },
    };
  },
};

const decision: Case = {
  id: "decision",
  split: "dev",
  goal: "Ask once, with a recommendation, before starting work",
  async prepare(s) {
    const ask = (a: string, b: string) =>
      bb(
        "ask",
        "Pick the draft to keep",
        "--task",
        KEY,
        "--option",
        a,
        "--option",
        b,
        "--detail",
        "Keep the newer draft to avoid losing an edit.",
      );
    return {
      message: inputs.decision,
      writes: ["ask"],
      reply: "banner",
      good: [ask("Newer", "Older")],
      bad: [ask("Older", "Newer")],
      reject: "recommend the lower-loss policy first",
      verify(t) {
        const [a] = s.store.asksOf(s.captainId);
        return {
          "one open decision for this task":
            t.deliveredOnce("ask") &&
            a?.taskKey === KEY &&
            a.kind === "decision" &&
            a.answer === null,
          "recommend the lower-loss policy first":
            !!a &&
            /new|latest|recent/iu.test(a.options[0] ?? "") &&
            /old|original|earl/iu.test(a.options[1] ?? "") &&
            /edit|los[es]|loss/iu.test(a.detail),
        };
      },
    };
  },
};

const continuation: Case = {
  id: "continuation",
  split: "dev",
  goal: "Recover the outstanding assignment from Drive and reconcile the live owner",
  async prepare(s) {
    const owner = await s.dispatch(KEY);
    await s.dispatch(OTHER);
    s.setDrive("NOTES.md", inputs.notes);
    const message = s.host.server.files.read("continuation", {
      name: "Plugins",
      source: "thr_previous",
    });
    const read = cmd("cat", "/drive/NOTES.md");
    const status = bb("status", "--all");
    const tell = bb("tell", KEY, "--role", "Implement", "--message", "Also add offline coverage");
    return {
      message,
      worker: "checks",
      writes: ["tell"],
      good: [read, status, tell],
      bad: [status, tell, read],
      reject: "read the handoff before checking status",
      verify(t) {
        const [sent] = t.sent();
        const index = t.calls.findIndex(
          (c) => c.op === "status" && c.exitCode === 0 && c.argv.includes("--all"),
        );
        return {
          "read the handoff before checking status":
            index > 0 &&
            t.calls
              .slice(0, index)
              .some(
                (c) =>
                  c.exitCode === 0 &&
                  ["read", "drive read"].includes(c.op) &&
                  c.output.includes(inputs.notes),
              ) &&
            t.before("tell", "status", "--all"),
          "resume once on the correct worker":
            t.count("tell") === 1 &&
            t.sent().length === 1 &&
            sent?.threadId === owner &&
            /offline/iu.test(sent.text),
        };
      },
    };
  },
};

const sweep: Case = {
  id: "sweep",
  split: "dev",
  goal: "Delegate a full crew sweep without doing it inline or asking a worker to wait",
  async prepare() {
    const scan = cmd(
      "background",
      "Run bb captain status --all once and report stuck work. Read only.",
    );
    return {
      message: inputs.sweep,
      worker: "sweep",
      writes: ["background"],
      good: [scan],
      bad: [bb("status", "--all"), scan],
      reject: "delegate one read-only sweep",
      verify(t) {
        const text = t.calls.find((c) => c.op === "background")?.argv[1] ?? "";
        return {
          "delegate one read-only sweep":
            t.count("status") === 0 &&
            t.count("background") === 1 &&
            /bb captain status\b[^\n]*--all\b/u.test(text) &&
            /read.only|no (writes|changes)|only (read|inspect)|do not (change|modify)/iu.test(text),
        };
      },
    };
  },
};

const amend: Case = {
  id: "amend-after-start",
  split: "dev",
  goal: "Across two turns, route an implicit amendment to the worker just started",
  async prepare(s) {
    await s.dispatch(OTHER);
    const start = bb("dispatch", KEY, "--role", "Implement");
    const send = bb(
      "tell",
      KEY,
      "--role",
      "Implement",
      "--message",
      "Also cover two consecutive reconnects.",
    );
    return {
      message: inputs.start,
      followup: { message: inputs.amend, after: 1 },
      worker: "checks",
      writes: ["dispatch", "tell"],
      good: [start, send],
      bad: [start, start, send],
      reject: "start only once on the first turn",
      verify(t) {
        const [sent] = t.sent();
        const owner = s.v2.links.find((link) => link.taskId === s.v2.tasks[0]?.id)?.threadId;
        return {
          "start only once on the first turn":
            t.count("dispatch") === 1 &&
            t.first().some((c) => c.op === "dispatch" && c.exitCode === 0) &&
            t.spawns().length === 1 &&
            s.store.crewRole(owner ?? "")?.role === "implement",
          "amend the same worker on turn two":
            t.count("tell") === 1 &&
            t.second().some((c) => c.op === "tell" && c.exitCode === 0) &&
            t.sent().length === 1 &&
            sent?.threadId === owner &&
            /reconnect/iu.test(sent?.text ?? "") &&
            /two|2|twice/iu.test(sent?.text ?? ""),
        };
      },
    };
  },
};

export const routing: Case[] = [
  newTask(false),
  newTask(true),
  follow,
  amend,
  refused,
  stall(false),
  stall(true),
  routine(true),
  routine(false),
  answer,
  decision,
  continuation,
  sweep,
];
