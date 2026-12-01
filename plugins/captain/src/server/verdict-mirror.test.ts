import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, onTestFinished, test } from "vitest";
import { createIssues } from "./issues.ts";
import { openStore } from "./store.ts";
import { createTasksClient, TasksError } from "./tasks-client.ts";
import { TasksTrackerBackend } from "./tracker.ts";

/**
 * BBP-196: a verdict copy Tasks refuses for good must not hold back later
 * copies. Tasks is reached through the real client, and its refusals are
 * shaped as bb's RPC route and SDK deliver them live.
 */

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const DEADLINE_MS = 30;

/** The error bb's SDK throws for a non-2xx answer, as `packages/sdk/src/http-error.ts` builds it. */
class BbHttpError extends Error {
  readonly body: unknown;
  readonly code: string | null;
  readonly status: number;
  constructor(status: number, code: string, message: string) {
    super(`HTTP ${status}: ${message}`);
    this.name = "BbHttpError";
    this.body = { ok: false, error: { code, message } };
    this.code = code;
    this.status = status;
  }
}

type Refusal = { status: number; code: string; message: string };

/** How Tasks answers `setField` for one task; `hang` answers past the deadline, with `after` if set. */
type Answer = { kind: "ok" } | ({ kind: "refuse" } & Refusal) | { kind: "hang"; after?: Refusal };

const GONE: Refusal = {
  status: 404,
  code: "not_found",
  message: "task_not_found: task not found: task_old",
};
const TASK_GONE: Answer = { kind: "refuse", ...GONE };

function mirrorHarness() {
  let clock = 1;
  const answers = new Map<string, Answer>();
  const calls: { taskId: string; value: string }[] = [];
  const fields = new Map<string, string>();
  const ensure = { error: null as unknown };
  const callRpc = async (args: { method: string; input?: unknown; signal?: AbortSignal }) => {
    if (args.method !== "setField") throw new Error(`unexpected Tasks method ${args.method}`);
    const input = args.input as { taskId: string; key: string; value: string };
    calls.push({ taskId: input.taskId, value: input.value });
    const answer = answers.get(input.taskId) ?? { kind: "ok" };
    if (answer.kind === "refuse") {
      throw new BbHttpError(answer.status, answer.code, answer.message);
    }
    if (answer.kind === "hang") {
      const { after } = answer;
      await new Promise((_, reject) => {
        args.signal?.addEventListener("abort", () =>
          reject(
            after === undefined
              ? new Error("aborted")
              : new BbHttpError(after.status, after.code, after.message),
          ),
        );
      });
    }
    fields.set(`${input.taskId} ${input.key}`, input.value);
    return { field: null, taskUpdatedAt: new Date(clock).toISOString() };
  };
  const { bb, harness } = createFakePluginHost({ pluginId: "captain" });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  const client = createTasksClient({ sdk: { plugins: { callRpc } } } as never, DEADLINE_MS);
  const issues = createIssues({
    bb,
    store,
    tasks: { crewSnapshot: async () => [] },
    tracker: new TasksTrackerBackend(client),
    fields: {
      ensure: async () => {
        if (ensure.error !== null) throw ensure.error;
      },
    },
    now: () => clock,
  });
  /** Record a verdict owing its copy, at the next clock tick, without sending it. */
  const owe = (taskId: string, value: string, head: string | null = SHA1) => {
    clock += 1;
    store.putVerdict(
      {
        taskId,
        taskKey: taskId.replace("task_", "BBP-"),
        field: "review",
        value,
        head,
        writtenAt: new Date(clock).toISOString(),
      },
      clock,
    );
  };
  const owed = () => store.unmirroredVerdicts(10).map((verdict) => verdict.taskId);
  const callsFor = (taskId: string) => calls.filter((call) => call.taskId === taskId).length;
  return { answers, ensure, fields, issues, store, owe, owed, callsFor };
}

describe("a verdict copy Tasks refuses for good", () => {
  test("a deleted task's verdict does not block a later verdict's copy", async () => {
    const h = mirrorHarness();
    h.answers.set("task_old", TASK_GONE);
    h.owe("task_old", "passed");
    h.owe("task_new", "findings");

    await h.issues.mirrorPending();
    expect(h.fields.get("task_new review")).toBe("findings");
    expect(h.owed()).toEqual([]);
    expect(h.issues.owesMirrors()).toBe(false);

    // The abandoned copy is not sent again on later passes.
    await h.issues.mirrorPending();
    expect(h.callsFor("task_old")).toBe(1);
    expect(h.callsFor("task_new")).toBe(1);
  });

  test.each([
    ["Tasks' validation", { status: 400, code: "invalid", message: "field_value_not_allowed: x" }],
    ["bb's input check", { status: 400, code: "invalid_input", message: "head: too long" }],
  ])("a refusal by %s is abandoned too", async (_, refusal) => {
    const h = mirrorHarness();
    h.answers.set("task_old", { kind: "refuse", ...refusal });
    h.owe("task_old", "passed");
    h.owe("task_new", "findings");
    await h.issues.mirrorPending();
    expect(h.fields.get("task_new review")).toBe("findings");
    expect(h.owed()).toEqual([]);
  });

  test("a verdict recorded on a deleted task says it will not be retried", async () => {
    const h = mirrorHarness();
    h.answers.set("task_old", TASK_GONE);
    const note = await h.issues.recordVerdict(
      { id: "task_old", key: "BBP-9" },
      "review",
      "passed",
      SHA1,
    );
    expect(note).toMatch(
      /^warning: BBP-9 review not copied to Tasks, which refuses it for good; no retry: /u,
    );
    expect(h.issues.owesMirrors()).toBe(false);
  });

  test("a new verdict on an abandoned task and field is owed again; a rerun of the same one is not", async () => {
    const h = mirrorHarness();
    h.answers.set("task_old", TASK_GONE);
    h.owe("task_old", "passed");
    await h.issues.mirrorPending();
    expect(h.owed()).toEqual([]);

    h.owe("task_old", "passed");
    expect(h.owed()).toEqual([]);

    h.owe("task_old", "findings", SHA2);
    expect(h.owed()).toEqual(["task_old"]);
    h.answers.delete("task_old");
    await h.issues.mirrorPending();
    expect(h.fields.get("task_old review")).toBe("findings");
    expect(h.owed()).toEqual([]);
  });
});

describe("a failure that may pass still stops the pass and stays owed", () => {
  test.each<[string, Answer]>([
    ["a timeout", { kind: "hang" }],
    [
      "an undefined field",
      { kind: "refuse", status: 404, code: "not_found", message: "field_not_found: review" },
    ],
    [
      "Tasks not running",
      { kind: "refuse", status: 503, code: "plugin_not_running", message: "scott-tasks is off" },
    ],
    ["an unknown method", { kind: "refuse", status: 404, code: "unknown_method", message: "no" }],
    ["a handler crash", { kind: "refuse", status: 500, code: "handler_error", message: "boom" }],
    ["a conflict", { kind: "refuse", status: 409, code: "conflict", message: "busy" }],
  ])("%s", async (_, answer) => {
    const h = mirrorHarness();
    h.answers.set("task_old", answer);
    h.owe("task_old", "passed");
    h.owe("task_new", "findings");
    await h.issues.mirrorPending();
    expect(h.callsFor("task_new")).toBe(0);
    expect(h.owed()).toEqual(["task_old", "task_new"]);
    expect(h.issues.owesMirrors()).toBe(true);
  });

  test("a field definition Tasks refuses as invalid is not taken for a refused copy", async () => {
    const h = mirrorHarness();
    h.ensure.error = new TasksError("Tasks defineField failed: HTTP 400: values: bad", {
      cause: new BbHttpError(400, "invalid_input", "values: bad"),
      timedOut: false,
    });
    h.owe("task_old", "passed");
    h.owe("task_new", "findings");
    await h.issues.mirrorPending();
    expect(h.owed()).toEqual(["task_old", "task_new"]);
    const note = await h.issues.recordVerdict(
      { id: "task_new", key: "BBP-2" },
      "review",
      "passed",
      SHA2,
    );
    expect(note).toMatch(/the next check retries/u);
  });

  test("a timeout whose cause reads as a deleted task is not abandoned", async () => {
    const h = mirrorHarness();
    h.answers.set("task_old", { kind: "hang", after: GONE });
    const note = await h.issues.recordVerdict(
      { id: "task_old", key: "BBP-9" },
      "review",
      "findings",
      SHA2,
    );
    expect(note).toMatch(/the next check retries/u);
    expect(h.owed()).toEqual(["task_old"]);
  });
});
