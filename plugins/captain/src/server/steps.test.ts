import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import type { QueueItem } from "../contract/queue.ts";
import { asksTag, crewTag } from "../contract/rpc.ts";
import { answerProblem } from "../contract/ask-answer.ts";
import { INTERACTIONS_READ_MS } from "./crew.ts";
import { SECRET_STEP_READ_MS } from "./secret-steps.ts";
import { HAS_OPEN_SECRET_STEP_SQL, OPEN_SECRET_STEP_ASKS_SQL } from "./store/asks.ts";
import {
  type SecretStepState,
  SECRET_NAME_MAX,
  STEP_LABEL_MAX,
  STEPS_MAX,
  startProgress,
  type Step,
} from "../contract/steps.ts";
import { captainHost, newCaptain, type CaptainHost } from "../../test/test-host.ts";
import { Refusal } from "./output.ts";
import { shellWord } from "./asks.ts";
import { bindProgress, moveProgress, parseSteps, settleProgress, stepsAnswer } from "./steps.ts";

/** The four Convex steps from the user's screenshot, with fake URLs and a fake target. */
const CONVEX = {
  steps: [
    {
      title: "Sign in to the Convex dashboard",
      body: "Use the **team** account.",
      action: { kind: "link", url: "https://dashboard.example.dev/login", label: "Open dashboard" },
    },
    { title: "Create a project named game-studio", action: { kind: "confirm" } },
    { title: "Pick the deployment region", action: { kind: "choice", options: ["EU", "US"] } },
    {
      title: "Paste the deploy key",
      action: { kind: "secret", name: "CONVEX_DEPLOY_KEY", env: ".env.local" },
    },
  ],
};

const refusal = (text: string) => {
  try {
    parseSteps(text);
  } catch (error) {
    if (error instanceof Refusal) return error.blockers.map((each) => each.reason);
    throw error;
  }
  throw new Error("not refused");
};

const withStep = (action: unknown) => JSON.stringify({ steps: [{ title: "One", action }] });

describe("a steps file", () => {
  test("reads the documented shape, and a bare array of steps", () => {
    const steps = parseSteps(JSON.stringify(CONVEX));
    expect(steps.map((step) => step.action.kind)).toEqual(["link", "confirm", "choice", "secret"]);
    expect(parseSteps(JSON.stringify(CONVEX.steps))).toEqual(steps);
  });

  test.each([
    [
      "an unknown action kind",
      withStep({ kind: "upload" }),
      /action kind is not one of link, secret, confirm, choice/u,
    ],
    ["zero steps", JSON.stringify({ steps: [] }), /has no steps/u],
    [
      "more than 12 steps",
      JSON.stringify({ steps: Array.from({ length: 13 }, () => CONVEX.steps[1]) }),
      /13 steps; a steps ask takes at most 12/u,
    ],
    [
      "an http link",
      withStep({ kind: "link", url: "http://dashboard.example.dev/" }),
      /http: is allowed only on localhost/u,
    ],
    [
      "a loopback http link",
      withStep({ kind: "link", url: "http://localhost:3000/" }),
      /https:\/\/ URL/u,
    ],
    [
      "a javascript: link",
      withStep({ kind: "link", url: "javascript:alert(1)" }),
      /javascript: links are not allowed/u,
    ],
    [
      "a link with a space, which the banner would not open",
      withStep({ kind: "link", url: "https://example.com/team setup" }),
      /whitespace/u,
    ],
    [
      "a secret step with no target",
      withStep({ kind: "secret", name: "KEY" }),
      /step 1 action\.env/u,
    ],
    [
      "a secret step with a bad name",
      withStep({ kind: "secret", name: "1KEY", env: ".env" }),
      /variable name/u,
    ],
    ["a choice of one", withStep({ kind: "choice", options: ["Only"] }), /step 1 action\.options/u],
    [
      "a choice of five",
      withStep({ kind: "choice", options: ["A", "B", "C", "D", "E"] }),
      /step 1 action\.options/u,
    ],
    [
      "a step with no title",
      JSON.stringify({ steps: [{ action: { kind: "confirm" } }] }),
      /step 1 title/u,
    ],
    ["not JSON", "1. Sign in\n2. Create a project", /not JSON/u],
  ])("refuses %s", (_, text, reason) => {
    expect(refusal(text)).toEqual(expect.arrayContaining([expect.stringMatching(reason)]));
  });
});

describe("steps progress", () => {
  const steps = parseSteps(JSON.stringify(CONVEX));

  test("Next needs the step's outcome, and an outcome must fit the step's action", () => {
    const start = startProgress(steps);
    expect(moveProgress(steps, start, { at: 1 })).toBe("step 1 is not done yet");
    expect(
      moveProgress(steps, start, { at: 0, mark: { index: 0, outcome: { kind: "done" } } }),
    ).toEqual({ at: 0, outcomes: [{ kind: "done" }, null, null, null] });
    expect(
      moveProgress(steps, start, {
        at: 0,
        mark: { index: 2, outcome: { kind: "chose", option: "Mars" } },
      }),
    ).toBe("step 3 is a choice step; it cannot be chose");
    const opened = moveProgress(steps, start, {
      at: 1,
      mark: { index: 0, outcome: { kind: "opened" } },
    });
    expect(opened).toEqual({ at: 1, outcomes: [{ kind: "opened" }, null, null, null] });
  });

  test("only the server marks a secret step sent, and only for the request bound to it", () => {
    const start = startProgress(steps);
    const binding = { threadId: "thr_c", interaction: "pint_1" };
    expect(
      moveProgress(steps, start, { at: 0, mark: { index: 3, outcome: { kind: "sent" } } }),
    ).toBe("step 4 is marked sent once bb shows its secret request submitted");
    expect(bindProgress(steps, start, 1, binding)).toBe("step 2 is not a secret step");
    const bound = bindProgress(steps, start, 3, binding);
    if (typeof bound === "string") throw new Error(bound);
    expect(bound).toEqual({
      at: 0,
      outcomes: [null, null, null, null],
      bindings: [null, null, null, binding],
    });
    // The binding never changes while it is live.
    expect(bindProgress(steps, bound, 3, { threadId: "thr_c", interaction: "pint_2" })).toBe(
      "step 4 is already bound to pint_1",
    );
    // A read of another request, or a late one, changes nothing.
    expect(settleProgress(steps, bound, 3, "pint_2", "sent")).toBeNull();
    expect(settleProgress(steps, bound, 3, "pint_1", "sent")?.outcomes[3]).toEqual({
      kind: "sent",
    });
    // Cancelled keeps the binding, marked, and only then takes a new one.
    const cancelled = settleProgress(steps, bound, 3, "pint_1", "cancelled");
    if (cancelled === null) throw new Error("not settled");
    expect(cancelled.bindings?.[3]).toEqual({ ...binding, cancelled: true });
    expect(settleProgress(steps, cancelled, 3, "pint_1", "sent")).toBeNull();
    const again = bindProgress(steps, cancelled, 3, { threadId: "thr_c", interaction: "pint_2" });
    expect(typeof again !== "string" && again.bindings?.[3]).toEqual({
      threadId: "thr_c",
      interaction: "pint_2",
    });
    // A user's move keeps every binding as stored.
    const moved = moveProgress(steps, bound, {
      at: 0,
      mark: { index: 0, outcome: { kind: "done" } },
    });
    expect(typeof moved !== "string" && moved.bindings).toEqual(bound.bindings);
  });

  test("the answer line names each step's outcome and never a value", () => {
    const progress = {
      at: 3,
      outcomes: [
        { kind: "opened" as const },
        { kind: "done" as const },
        { kind: "chose" as const, option: "EU" },
        { kind: "sent" as const },
      ],
    };
    expect(stepsAnswer(steps, progress)).toBe(
      "Finished 4 steps: 1 done · 2 done · 3 chose EU · 4 CONVEX_DEPLOY_KEY sent",
    );
  });

  test("the longest steps answer keeps every outcome whole within the answer limit", () => {
    // Twelve secret steps at the name cap: the longest outcome any step can have.
    const names = Array.from(
      { length: STEPS_MAX },
      (_, index) => `K${String(index).padStart(2, "0")}${"K".repeat(SECRET_NAME_MAX - 3)}`,
    );
    const many: Step[] = names.map((name) => ({
      title: name.slice(0, 20),
      action: { kind: "secret", name, env: ".env" },
    }));
    const line = stepsAnswer(many, {
      at: STEPS_MAX - 1,
      outcomes: many.map(() => ({ kind: "sent" as const })),
    });
    expect(line.length).toBeGreaterThan(STEPS_MAX * SECRET_NAME_MAX);
    expect(answerProblem(line)).toBeNull();
    for (const [index, name] of names.entries())
      expect(line).toContain(`${index + 1} ${name} sent`);
  });

  test("a choice outcome at the label cap is written whole", () => {
    const option = "x".repeat(STEP_LABEL_MAX);
    const steps: Step[] = [
      { title: "Pick", action: { kind: "choice", options: [option, "Other"] } },
    ];
    expect(stepsAnswer(steps, { at: 0, outcomes: [{ kind: "chose", option }] })).toBe(
      `Finished 1 step: 1 chose ${option}`,
    );
  });

  test("a secret step's name over the cap is refused", () => {
    const steps = [
      {
        title: "Key",
        action: { kind: "secret", name: "K".repeat(SECRET_NAME_MAX + 1), env: ".env" },
      },
    ];
    expect(() => parseSteps(JSON.stringify(steps))).toThrow(Refusal);
  });
});

/** A secret value the user types; it must never reach Captain. */
const VALUE = "cvx-deploy-SENTINEL-9f3a71";

async function stepsHost() {
  const host = await captainHost();
  const captainId = await newCaptain(host);
  host.addTask("BBPLUGINS-1", { title: "Set up Convex" });
  const dir = join(host.storageRoot, "steps");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "convex.json");
  writeFileSync(path, JSON.stringify(CONVEX));
  const as = (argv: string[]) => host.runCli(argv, { threadId: captainId });
  const asks = async () =>
    ((await host.callRpc("asks", { captainId })) as { items: QueueItem[] }).items;
  const open = (...extra: string[]) =>
    as([
      "ask",
      "Set up the Convex team, project and deploy key",
      "--kind",
      "access",
      "--task",
      "BBPLUGINS-1",
      "--detail",
      "BBPLUGINS-1 needs a Convex project before it can deploy.",
      "--steps-file",
      path,
      ...extra,
      "--json",
    ]);
  return { host, captainId, as, asks, open, path };
}

describe("bb captain ask --steps-file", () => {
  test("opens an access ask whose steps the banner reads, and says what each secret step needs", async () => {
    const { open, asks, host } = await stepsHost();
    const result = await open();
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toContain(
      "run `bb secret request CONVEX_DEPLOY_KEY --write-env .env.local --purpose",
    );
    expect(result.stderr).toContain("(one variable per request)");
    expect(result.stderr).toContain(
      "then from that same thread run `bb captain ask bind a1 --step 4`",
    );
    const [item] = await asks();
    expect(item).toEqual(
      expect.objectContaining({
        kind: "ask",
        askKind: "access",
        options: [],
        steps: expect.any(Array),
      }),
    );
    expect(item?.kind === "ask" && item.stepProgress).toBeFalsy();
    const comment = host.tasks.comments.at(-1)?.body ?? "";
    expect(comment).toContain(
      "1. Sign in to the Convex dashboard — https://dashboard.example.dev/login",
    );
    expect(comment).toContain("4. Paste the deploy key — secret CONVEX_DEPLOY_KEY into .env.local");
  });

  test.each([
    [["--kind", "decision"], "a steps ask is an access ask"],
    [["--option", "Done", "--option", "Later"], "a steps ask takes no --option"],
    [["--url", "https://dashboard.example.dev/"], "a steps ask takes no --url"],
  ])("refuses %j with steps", async (extra, reason) => {
    const { as, path } = await stepsHost();
    const kind = extra[0] === "--kind" ? [] : ["--kind", "access"];
    const argv = [
      "ask",
      "Set up the Convex team",
      ...kind,
      "--task",
      "BBPLUGINS-1",
      "--detail",
      "d",
      "--steps-file",
      path,
      ...extra,
      "--json",
    ];
    const result = await as(argv);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout + result.stderr).toContain(reason);
  });

  test("a numbered list in a plain ask's detail gets the --steps-file tip", async () => {
    const { as } = await stepsHost();
    const result = await as([
      "ask",
      "Set up Convex",
      "--kind",
      "access",
      "--detail",
      "1. Sign in at the dashboard.\n2. Create a project.\n3. Store the key.",
      "--json",
    ]);
    expect(result.stderr).toContain("give them with --steps-file");
  });
});

/** A pending `bb secret request` form, as bb lists it; `fields` are its variables. */
function secretRequest(
  threadId: string,
  id: string,
  fields: string[] = ["CONVEX_DEPLOY_KEY"],
  /** The request's file; null for a request that names none. */
  path: string | null = "/repo/.env.local",
) {
  return {
    id,
    threadId,
    status: "pending",
    createdAt: 2_000,
    origin: { kind: "plugin", pluginId: "scott-secrets", rendererId: "secret-request" },
    payload: {
      kind: "plugin",
      title: `Secrets for ${fields.join(", ")}`,
      data: {
        purpose: "Deploy",
        ...(path === null ? {} : { destination: { kind: "dotenv", path } }),
        fields: fields.map((name) => ({ name, description: null })),
      },
    },
  };
}

/** The same request once the user submitted it: bb's record holds no value. */
const submitted = (request: ReturnType<typeof secretRequest>) => ({
  ...request,
  status: "resolved",
  resolution: { kind: "plugin_submitted", description: { title: "Provided", detail: null } },
});

type Crew = { items: QueueItem[]; secretSteps?: SecretStepState[] };
const statuses = (crew: Crew) => (crew.secretSteps ?? []).map((each) => each.status);
const crewOf = async (host: CaptainHost, captainId: string) =>
  (await host.callRpc("crew", { captainId })) as Crew;
const claims = (crew: Crew) =>
  crew.items.flatMap((item) =>
    item.kind === "blocked" ? [{ key: item.key, claim: item.claim ?? null }] : [],
  );

describe("walking a steps ask", () => {
  test("moves are saved, Finish answers with one line, and the value never reaches Captain", async () => {
    const { host, captainId, open, asks, as } = await stepsHost();
    await open();
    const askId = "a1";
    const move = (input: Record<string, unknown>) => host.callRpc("moveSteps", { askId, ...input });
    await expect(move({ at: 1 })).rejects.toThrow("step 1 is not done yet");
    await move({ at: 0, mark: { index: 0, outcome: { kind: "opened" } } });
    await move({ at: 1 });
    // A reload or another device resumes where the user was.
    const resumed = (await asks())[0];
    expect(resumed?.kind === "ask" && resumed.stepProgress).toEqual({
      at: 1,
      outcomes: [{ kind: "opened" }, null, null, null],
    });
    await move({ at: 2, mark: { index: 1, outcome: { kind: "done" } } });
    await move({ at: 3, mark: { index: 2, outcome: { kind: "chose", option: "EU" } } });
    await expect(host.callRpc("finishSteps", { askId })).rejects.toThrow("step 4 is not done yet");
    // The progress input is strict: a value field is refused, not stored.
    await expect(
      move({ at: 3, mark: { index: 3, outcome: { kind: "sent", value: VALUE } } }),
    ).rejects.toThrow();
    // The user cannot mark it sent; the request is bound on the server, then read by its id.
    await expect(move({ at: 3, mark: { index: 3, outcome: { kind: "sent" } } })).rejects.toThrow(
      "step 4 is marked sent once bb shows its secret request submitted",
    );
    const request = secretRequest(captainId, "pint_key");
    host.interactions.set(captainId, [request]);
    const seen = host.rpcInvalidations().length;
    const bound = await as(["ask", "bind", "a1", "--step", "4"]);
    expect(bound.exitCode, bound.stdout + bound.stderr).toBe(0);
    // The banner reads the new binding and its request's status at once.
    expect(host.rpcInvalidations().slice(seen).flat()).toEqual(
      expect.arrayContaining([asksTag(captainId), crewTag(captainId)]),
    );
    expect(bound.stdout).toContain(`step 4 → pint_key in ${captainId}`);
    expect(statuses(await crewOf(host, captainId))).toEqual(["pending"]);
    // bb's form, or the banner's box, submits it; the crew read records sent.
    host.interactions.set(captainId, [submitted(request)]);
    expect(statuses(await crewOf(host, captainId))).toEqual(["sent"]);
    const finished = await host.callRpc("finishSteps", { askId });
    expect(finished).toEqual({ state: "answered", warnings: [] });

    const line = "Finished 4 steps: 1 done · 2 done · 3 chose EU · 4 CONVEX_DEPLOY_KEY sent";
    expect(
      host.sent.filter((each) => each.threadId === captainId).map((each) => each.text),
    ).toEqual([
      `[captain] a1 answered "${line}" · BBPLUGINS-1 Set up the Convex team, project and deploy key`,
    ]);
    expect(host.tasks.comments.at(-1)?.body).toBe(`Answered: ${line} (a1)`);
    const shown = await as(["ask", "show", "a1"]);
    expect(shown.stdout).toContain("4. Paste the deploy key (secret): CONVEX_DEPLOY_KEY sent");
    await expect(move({ at: 0 })).rejects.toThrow("a1 is already answered");

    const db = host.bb.storage.database();
    db.pragma("wal_checkpoint(TRUNCATE)");
    const tables = db
      .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all();
    for (const { name } of tables) {
      expect(JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()), name).not.toContain(
        VALUE,
      );
    }
    expect(readFileSync(db.name).includes(Buffer.from(VALUE))).toBe(false);
    expect(JSON.stringify([host.sent, host.tasks.comments, await asks()])).not.toContain(VALUE);
  });

  test("a cancelled request clears the step for a new one, and only that one is bound", async () => {
    const { host, captainId, open, asks, as } = await stepsHost();
    await open();
    const request = secretRequest(captainId, "pint_gone");
    host.interactions.set(captainId, [request]);
    await as(["ask", "bind", "a1", "--step", "4"]);
    host.interactions.set(captainId, [
      { ...request, status: "interrupted", statusReason: "request-aborted" },
    ]);
    expect(statuses(await crewOf(host, captainId))).toEqual(["cancelled"]);
    const [item] = await asks();
    expect(item?.kind === "ask" && item.stepProgress?.bindings?.[3]).toEqual({
      threadId: captainId,
      interaction: "pint_gone",
      host: "Local Mac",
      path: "/repo/.env.local",
      cancelled: true,
    });
    // A cancelled binding is read no more, and a new request binds in its place.
    expect((await crewOf(host, captainId)).secretSteps).toBeUndefined();
    host.interactions.set(captainId, [secretRequest(captainId, "pint_new")]);
    const again = await as(["ask", "bind", "a1", "--step", "4"]);
    expect(again.stdout).toContain("step 4 → pint_new");
  });

  test("a request bb no longer knows reads as cancelled", async () => {
    const { host, captainId, open, as } = await stepsHost();
    await open();
    host.interactions.set(captainId, [secretRequest(captainId, "pint_lost")]);
    await as(["ask", "bind", "a1", "--step", "4"]);
    host.interactions.set(captainId, []);
    expect(statuses(await crewOf(host, captainId))).toEqual(["cancelled"]);
  });

  test("the secret request a steps ask fills counts once in Needs you, folded into the ask", async () => {
    const { host, captainId, open, as } = await stepsHost();
    await open();
    host.updateThread(captainId, { status: "idle" });
    host.interactions.set(captainId, [secretRequest(captainId, "pint_key")]);
    // Unbound, the request is its own row: nothing guesses which step it fills.
    expect(claims(await crewOf(host, captainId))).toEqual([
      { key: "blocked:pint_key", claim: null },
    ]);
    expect(await host.callRpc("needsYou", { keys: [captainId] })).toEqual({ [captainId]: 2 });
    await as(["ask", "bind", "a1", "--step", "4"]);
    expect(claims(await crewOf(host, captainId))).toEqual([
      { key: "blocked:pint_key", claim: { askId: "a1", step: 3 } },
    ]);
    // …and the count shows the ask alone.
    expect(await host.callRpc("needsYou", { keys: [captainId] })).toEqual({ [captainId]: 1 });
    // Snoozed, the ask hides and gives the request back (1, not 0), so it never waits out of sight.
    await host.callRpc("defer", { captainId, key: "ask:a1", action: "later" });
    expect(await host.callRpc("needsYou", { keys: [captainId] })).toEqual({ [captainId]: 1 });
  });

  test("only the user walks a steps ask", async () => {
    const { host, open } = await stepsHost();
    await open();
    await expect(
      host.harness.behavior.callRpc(
        "finishSteps",
        { askId: "a1" },
        { experimental_caller: { kind: "plugin", pluginId: "other" } },
      ),
    ).rejects.toThrow("only the user walks a steps ask");
  });
});

describe("binding a secret step to its request", () => {
  /** A crew thread on `task`, idle with a pending form; bb gives every thread the /repo checkout. */
  async function crewOn(
    host: CaptainHost,
    as: (argv: string[]) => ReturnType<CaptainHost["runCli"]>,
    task: string,
  ) {
    const result = await as(["dispatch", task, "--role", "Implement", "--json"]);
    const parsed = JSON.parse(result.stdout) as { results: { thread?: string }[] };
    const crewId = String(parsed.results[0]?.thread);
    host.updateThread(crewId, { status: "idle", hasPendingInteraction: true });
    return crewId;
  }

  async function twoTasks() {
    const setup = await stepsHost();
    setup.host.addTask("BBPLUGINS-2", { title: "Set up Convex for B" });
    const askOn = (task: string, text: string) =>
      setup.as([
        "ask",
        text,
        "--kind",
        "access",
        "--task",
        task,
        "--detail",
        "Needs a deploy key.",
        "--steps-file",
        setup.path,
        "--json",
      ]);
    await askOn("BBPLUGINS-1", "Set up Convex for A");
    await askOn("BBPLUGINS-2", "Set up Convex for B");
    return { ...setup, askOn };
  }

  const refusal = (result: { stdout: string; stderr: string; exitCode: number }) => {
    expect(result.exitCode).not.toBe(0);
    return result.stdout + result.stderr;
  };

  test("the Captain binds its crew's request with --thread; nobody else binds another thread's", async () => {
    const { host, captainId, as } = await twoTasks();
    const crewA = await crewOn(host, as, "BBPLUGINS-1");
    const crewB = await crewOn(host, as, "BBPLUGINS-2");
    host.interactions.set(crewA, [secretRequest(crewA, "pint_a")]);
    const asB = (argv: string[]) => host.runCli(argv, { threadId: crewB });
    expect(refusal(await asB(["ask", "bind", "a1", "--step", "4", "--thread", crewA]))).toContain(
      "only a1's Captain binds a request in another thread",
    );
    expect((await as(["ask", "bind", "a1", "--step", "4", "--thread", crewA])).exitCode).toBe(0);
    expect((await crewOf(host, captainId)).secretSteps).toEqual([
      { askId: "a1", step: 3, threadId: crewA, interaction: "pint_a", status: "pending" },
    ]);
  });

  test("a request goes only to its own task's step: A never fills B's request", async () => {
    const { host, captainId, as } = await twoTasks();
    // Only B's crew opened a request, for the same variable and file.
    const crewB = await crewOn(host, as, "BBPLUGINS-2");
    host.interactions.set(crewB, [secretRequest(crewB, "pint_b")]);
    const asB = (argv: string[]) => host.runCli(argv, { threadId: crewB });
    expect(refusal(await asB(["ask", "bind", "a1", "--step", "4"]))).toContain(
      `${crewB} is neither a1's Captain nor crew on BBPLUGINS-1`,
    );
    expect((await asB(["ask", "bind", "a2", "--step", "4"])).exitCode).toBe(0);
    const crew = await crewOf(host, captainId);
    expect(claims(crew)).toEqual([{ key: "blocked:pint_b", claim: { askId: "a2", step: 3 } }]);
    expect(crew.secretSteps).toEqual([
      { askId: "a2", step: 3, threadId: crewB, interaction: "pint_b", status: "pending" },
    ]);
  });

  test("a request whose file is not the step's file, resolved in that checkout, does not bind", async () => {
    const { host, captainId, open, as } = await stepsHost();
    await open();
    host.interactions.set(captainId, [
      secretRequest(captainId, "pint_sub", ["CONVEX_DEPLOY_KEY"], "/repo/app/.env.local"),
      secretRequest(captainId, "pint_rel", ["CONVEX_DEPLOY_KEY"], ".env.local"),
      secretRequest(captainId, "pint_nopath", ["CONVEX_DEPLOY_KEY"], null),
    ]);
    const out = refusal(await as(["ask", "bind", "a1", "--step", "4"]));
    expect(out).toContain("has no pending secret request that fits");
    expect(out).toContain(
      "pint_sub: it writes /repo/app/.env.local; the step writes /repo/.env.local",
    );
    expect(
      refusal(await as(["ask", "bind", "a1", "--step", "4", "--interaction", "pint_rel"])),
    ).toContain("pint_rel does not fit");
  });

  test("a request for two variables binds no step, so one form never answers two steps", async () => {
    const { host, captainId, open, as } = await stepsHost();
    await open();
    host.updateThread(captainId, { status: "idle" });
    host.interactions.set(captainId, [
      secretRequest(captainId, "pint_two", ["CONVEX_DEPLOY_KEY", "CONVEX_URL"]),
    ]);
    expect(refusal(await as(["ask", "bind", "a1", "--step", "4"]))).toContain(
      "pint_two: it asks for CONVEX_DEPLOY_KEY, CONVEX_URL; the step takes CONVEX_DEPLOY_KEY alone",
    );
    // Unbound, its row stays in the queue for its own form.
    expect(await host.callRpc("needsYou", { keys: [captainId] })).toEqual({ [captainId]: 2 });
  });

  test("one request fills one step: a second step cannot bind it", async () => {
    const { host, captainId, open, as, path } = await stepsHost();
    await open();
    await as([
      "ask",
      "Set up Convex again",
      "--kind",
      "access",
      "--task",
      "BBPLUGINS-1",
      "--detail",
      "Again.",
      "--steps-file",
      path,
      "--json",
    ]);
    host.interactions.set(captainId, [secretRequest(captainId, "pint_both")]);
    expect((await as(["ask", "bind", "a1", "--step", "4"])).exitCode).toBe(0);
    expect(
      refusal(await as(["ask", "bind", "a2", "--step", "4", "--interaction", "pint_both"])),
    ).toContain("pint_both does not fit: it already fills step 4 of a1");
    // The pick skips a request another step holds and takes the free one.
    host.interactions.set(captainId, [
      secretRequest(captainId, "pint_both"),
      secretRequest(captainId, "pint_free"),
    ]);
    expect((await as(["ask", "bind", "a2", "--step", "4"])).stdout).toContain("step 4 → pint_free");
    // Two free requests that both fit need an explicit pick.
    await as([
      "ask",
      "Set up Convex a third time",
      "--kind",
      "access",
      "--task",
      "BBPLUGINS-1",
      "--detail",
      "Third.",
      "--steps-file",
      path,
      "--json",
    ]);
    host.interactions.set(captainId, [
      secretRequest(captainId, "pint_x"),
      secretRequest(captainId, "pint_y"),
    ]);
    expect(refusal(await as(["ask", "bind", "a3", "--step", "4"]))).toContain(
      "pass --interaction <id> to pick one",
    );
  });

  test("bind refuses a step that is not a secret step, a request neither pending nor submitted, and a stranger thread", async () => {
    const { host, captainId, open, as } = await stepsHost();
    await open();
    expect(refusal(await as(["ask", "bind", "a1", "--step", "2"]))).toContain(
      "step 2 of a1 is not a secret step",
    );
    host.interactions.set(captainId, [
      {
        ...secretRequest(captainId, "pint_gone"),
        status: "interrupted",
        statusReason: "request-aborted",
      },
    ]);
    expect(
      refusal(await as(["ask", "bind", "a1", "--step", "4", "--interaction", "pint_gone"])),
    ).toContain("pint_gone is interrupted, neither pending nor submitted");
    host.interactions.set("thr_stranger", [secretRequest("thr_stranger", "pint_s")]);
    expect(
      refusal(await as(["ask", "bind", "a1", "--step", "4", "--thread", "thr_stranger"])),
    ).toContain("thr_stranger is neither a1's Captain nor crew on BBPLUGINS-1");
  });

  test("a request the user already submitted in bb's own form binds by id and reads sent", async () => {
    const { host, captainId, open, as, asks } = await stepsHost();
    await open();
    host.interactions.set(captainId, [submitted(secretRequest(captainId, "pint_done"))]);
    // bb lists pending requests only; the submitted one shows in its lifecycle events,
    // whose payload bb trims to its title.
    const trimmed = (record: ReturnType<typeof secretRequest>) => ({
      ...record,
      payload: { kind: "plugin", title: record.payload.title },
    });
    host.events.set(captainId, [
      {
        type: "system/interaction/lifecycle",
        createdAt: 2_000,
        data: { interaction: trimmed(secretRequest(captainId, "pint_done")) },
      },
      {
        type: "system/interaction/lifecycle",
        createdAt: 3_000,
        data: { interaction: trimmed(submitted(secretRequest(captainId, "pint_done"))) },
      },
    ]);
    // bb secret request prints no id, so a plain bind names the submitted one to pass.
    const plain = refusal(await as(["ask", "bind", "a1", "--step", "4"]));
    expect(plain).toContain("the user already submitted pint_done");
    expect(plain).toContain("bind it with --interaction pint_done");
    const bound = await as(["ask", "bind", "a1", "--step", "4", "--interaction", "pint_done"]);
    expect(bound.exitCode, bound.stdout + bound.stderr).toBe(0);
    expect(bound.stdout).toContain("step 4 → pint_done");
    expect(bound.stdout).toContain("goes to Local Mac · /repo/.env.local");
    expect(bound.stdout).toContain("already submitted");
    const [item] = await asks();
    expect(item?.kind === "ask" && item.stepProgress?.outcomes[3]).toEqual({ kind: "sent" });
    // Submitted alone is not enough: the variable and file must still be this step's.
    await as([
      "ask",
      "Set up Convex again",
      "--kind",
      "access",
      "--task",
      "BBPLUGINS-1",
      "--detail",
      "Again.",
      "--steps-file",
      join(host.storageRoot, "steps", "convex.json"),
      "--json",
    ]);
    host.interactions.set(captainId, [
      submitted(secretRequest(captainId, "pint_done")),
      submitted(secretRequest(captainId, "pint_other", ["CONVEX_URL"])),
      submitted(
        secretRequest(captainId, "pint_elsewhere", ["CONVEX_DEPLOY_KEY"], "/repo/app/.env"),
      ),
    ]);
    const bind = (id: string) => as(["ask", "bind", "a2", "--step", "4", "--interaction", id]);
    expect(refusal(await bind("pint_done"))).toContain("it already fills step 4 of a1");
    expect(refusal(await bind("pint_other"))).toContain("pint_other does not fit");
    expect(refusal(await bind("pint_elsewhere"))).toContain("pint_elsewhere does not fit");
    // The auto-pick still takes pending requests only.
    expect(refusal(await as(["ask", "bind", "a2", "--step", "4"]))).toContain(
      "has no pending secret request that fits",
    );
  });

  test("two binds of one submitted request at once: only one lands", async () => {
    const { host, captainId, open, as, path } = await stepsHost();
    await open();
    await as([
      "ask",
      "Set up Convex again",
      "--kind",
      "access",
      "--task",
      "BBPLUGINS-1",
      "--detail",
      "Again.",
      "--steps-file",
      path,
      "--json",
    ]);
    host.interactions.set(captainId, [submitted(secretRequest(captainId, "pint_once"))]);
    const bind = (ask: string) =>
      as(["ask", "bind", ask, "--step", "4", "--interaction", "pint_once"]);
    const results = await Promise.all([bind("a1"), bind("a2")]);
    expect(results.map((each) => each.exitCode === 0).toSorted()).toEqual([false, true]);
    const lost = results.find((each) => each.exitCode !== 0);
    expect((lost?.stdout ?? "") + (lost?.stderr ?? "")).toContain(
      "pint_once already fills step 4 of",
    );
  });

  test("a sent step releases its request: a later one for the same variable is not folded", async () => {
    const { host, captainId, open, as } = await stepsHost();
    await open();
    host.updateThread(captainId, { status: "idle" });
    const first = secretRequest(captainId, "pint_first");
    host.interactions.set(captainId, [first]);
    await as(["ask", "bind", "a1", "--step", "4"]);
    host.interactions.set(captainId, [submitted(first)]);
    expect(statuses(await crewOf(host, captainId))).toEqual(["sent"]);
    host.interactions.set(captainId, [secretRequest(captainId, "pint_later")]);
    const crew = await crewOf(host, captainId);
    expect(claims(crew)).toEqual([{ key: "blocked:pint_later", claim: null }]);
    expect(crew.secretSteps).toBeUndefined();
  });

  test("a slow status read says checking and holds no other row back", async () => {
    const { host, captainId, open, as } = await stepsHost();
    await open();
    host.updateThread(captainId, { status: "idle" });
    host.interactions.set(captainId, [secretRequest(captainId, "pint_slow")]);
    await as(["ask", "bind", "a1", "--step", "4"]);
    // The request leaves the list, so the read goes by id, and bb never answers it.
    host.interactions.set(captainId, [secretRequest(captainId, "pint_other", ["OTHER_KEY"])]);
    host.interactionGetHold.gate = new Promise(() => {});
    const started = Date.now();
    const crew = await crewOf(host, captainId);
    expect(Date.now() - started).toBeLessThan(SECRET_STEP_READ_MS + 1_500);
    expect(statuses(crew)).toEqual(["checking"]);
    expect(claims(crew)).toEqual([{ key: "blocked:pint_other", claim: null }]);
    host.interactionGetHold.gate = null;
  });

  test("a crew thread whose interaction list hangs holds no other row back", async () => {
    const { host, captainId, open, as } = await stepsHost();
    await open();
    host.updateThread(captainId, { status: "idle" });
    host.interactions.set(captainId, [secretRequest(captainId, "pint_ready", ["OTHER_KEY"])]);
    const crewId = await crewOn(host, as, "BBPLUGINS-1");
    host.interactionListHolds.set(crewId, new Promise(() => {}));
    const started = Date.now();
    const crew = await crewOf(host, captainId);
    expect(Date.now() - started).toBeLessThan(INTERACTIONS_READ_MS + 1_500);
    // The ready row goes out on time; the hung thread reads as unreadable beside it.
    expect(claims(crew)).toContainEqual({ key: "blocked:pint_ready", claim: null });
    expect(JSON.stringify(crew.items)).toContain("unreadable");
    host.interactionListHolds.clear();
  }, 15_000);

  test("a status read that lands late never undoes a move another device made meanwhile", async () => {
    const { host, captainId, open, as, asks } = await stepsHost();
    await open();
    const move = (input: Record<string, unknown>) =>
      host.callRpc("moveSteps", { askId: "a1", ...input });
    const request = secretRequest(captainId, "pint_race");
    host.interactions.set(captainId, [request]);
    await as(["ask", "bind", "a1", "--step", "4"]);
    await move({ at: 0, mark: { index: 2, outcome: { kind: "chose", option: "US" } } });
    // Device A's crew read waits on bb while device B changes its choice.
    let release = () => {};
    host.interactionGetHold.gate = new Promise((resolve) => (release = resolve));
    host.interactions.set(captainId, [submitted(request)]);
    const reading = crewOf(host, captainId);
    await vi.waitFor(() => expect(host.interactionGetHold.waiting).toBe(1));
    await move({ at: 0, mark: { index: 2, outcome: { kind: "chose", option: "EU" } } });
    host.interactionGetHold.gate = null;
    release();
    expect(statuses(await reading)).toEqual(["sent"]);
    const [item] = await asks();
    expect(item?.kind === "ask" && item.stepProgress?.outcomes).toEqual([
      null,
      null,
      { kind: "chose", option: "EU" },
      { kind: "sent" },
    ]);
  });
});

describe("the secret-step queries", () => {
  test("search the open-steps partial index, never scan answered asks", async () => {
    const { host } = await stepsHost();
    const db = host.bb.storage.database();
    const plans = [OPEN_SECRET_STEP_ASKS_SQL, HAS_OPEN_SECRET_STEP_SQL].map((sql) =>
      db
        .prepare<[string], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .all("thr_x")
        .map((row) => row.detail),
    );
    for (const plan of plans) {
      expect(
        plan.some((detail) => detail.startsWith("SEARCH asks USING INDEX asks_open_steps")),
      ).toBe(true);
      expect(plan.some((detail) => /^SCAN asks\b|TEMP B-TREE/u.test(detail))).toBe(false);
    }
  });
});

describe("answering a steps ask", () => {
  test("bb captain ask resolve refuses an open steps ask and lists the steps not done", async () => {
    const { host, open, as } = await stepsHost();
    await open();
    await host.callRpc("moveSteps", {
      askId: "a1",
      at: 1,
      mark: { index: 0, outcome: { kind: "opened" } },
    });
    const result = await as(["ask", "resolve", "a1", "--answer", "Done"]);
    expect(result.exitCode).not.toBe(0);
    const out = result.stdout + result.stderr;
    expect(out).toContain("a1 is a steps ask with 3 steps not done");
    expect(out).toContain("2. Create a project named game-studio (confirm): not done");
    expect(out).toContain("4. Paste the deploy key (secret): not done");
    expect(out).not.toContain("1. Sign in");
    const shown = await as(["ask", "show", "a1"]);
    expect(shown.stdout).not.toContain("answered");
  });

  test("the banner's answer box cannot answer it either", async () => {
    const { host, open } = await stepsHost();
    await open();
    await expect(host.callRpc("resolveAsk", { askId: "a1", answer: "Done" })).rejects.toThrow(
      "a1 is a steps ask",
    );
  });
  test("a finished answer that was not delivered is retried by ask id", async () => {
    const { host, captainId, open, as } = await stepsHost();
    await open();
    const askId = "a1";
    const move = (input: Record<string, unknown>) => host.callRpc("moveSteps", { askId, ...input });
    await move({ at: 1, mark: { index: 0, outcome: { kind: "opened" } } });
    await move({ at: 2, mark: { index: 1, outcome: { kind: "done" } } });
    await move({ at: 3, mark: { index: 2, outcome: { kind: "chose", option: "EU" } } });
    const request = secretRequest(captainId, "pint_key");
    host.interactions.set(captainId, [request]);
    await as(["ask", "bind", "a1", "--step", "4"]);
    host.interactions.set(captainId, [submitted(request)]);
    await crewOf(host, captainId);
    host.sendFails.add(captainId);
    expect(await host.callRpc("finishSteps", { askId })).toMatchObject({ state: "undelivered" });
    host.sendFails.delete(captainId);
    // The banner's Retry sends the recorded answer by id; the steps gate lets it through.
    expect(await host.callRpc("resolveAsk", { askId })).toEqual({
      state: "answered",
      warnings: [],
    });
    expect(host.sent.at(-1)?.text).toContain(
      "Finished 4 steps: 1 done · 2 done · 3 chose EU · 4 CONVEX_DEPLOY_KEY sent",
    );
  });
});

describe("where a steps file comes from", () => {
  test("drive:<path> reads it from the Captain's Drive", async () => {
    const { host, captainId, as } = await stepsHost();
    const crewDir = join(host.storageRoot, captainId, "crew");
    mkdirSync(crewDir, { recursive: true });
    writeFileSync(join(crewDir, "BBPLUGINS-1-steps.json"), JSON.stringify(CONVEX));
    const argv = (ref: string) => [
      "ask",
      "Set up Convex",
      "--kind",
      "access",
      "--task",
      "BBPLUGINS-1",
      "--detail",
      "d",
      "--steps-file",
      ref,
      "--json",
    ];
    const opened = await as(argv("drive:crew/BBPLUGINS-1-steps.json"));
    expect(opened.exitCode, opened.stdout + opened.stderr).toBe(0);
    const escaped = await as(argv("drive:../../etc/passwd"));
    expect(escaped.exitCode).not.toBe(0);
    expect(escaped.stdout + escaped.stderr).toContain("cannot leave the Drive");
    const missing = await as(argv("drive:crew/none.json"));
    expect(missing.stdout + missing.stderr).toContain("crew/none.json is not in the Drive");
  });

  test("a dotenv path with a space is one quoted word in the secret command", async () => {
    const { host, as } = await stepsHost();
    const spaced = join(host.storageRoot, "spaced.json");
    const steps = structuredClone(CONVEX);
    (steps.steps[3] as { action: { env: string } }).action.env = "My Project/.env";
    writeFileSync(spaced, JSON.stringify(steps));
    const result = await as([
      "ask",
      "Set up Convex",
      "--kind",
      "access",
      "--task",
      "BBPLUGINS-1",
      "--detail",
      "d",
      "--steps-file",
      spaced,
      "--json",
    ]);
    expect(result.stderr).toContain("--write-env 'My Project/.env' --purpose");
    expect(shellWord("it's here/.env")).toBe(`'it'\\''s here/.env'`);
    expect(shellWord(".env.local")).toBe(".env.local");
  });
});

export type { CaptainHost };
