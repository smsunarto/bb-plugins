import { readFileSync } from "node:fs";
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
  type StepOutcome,
  type StepProgress,
} from "../contract/steps.ts";
import {
  captainSession,
  deferred,
  expectNoLeakedSecret,
  expectUsesIndex,
  writeDrive,
} from "../../test/test-host.ts";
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

/** A secret value the user types; it must never reach Captain. */
const VALUE = "cvx-deploy-SENTINEL-9f3a71";
const FINISHED_LINE = "Finished 4 steps: 1 done · 2 done · 3 chose EU · 4 CONVEX_DEPLOY_KEY sent";

const parseRefusal = (text: string) => {
  try {
    parseSteps(text);
  } catch (error) {
    if (error instanceof Refusal) return error.blockers.map((each) => each.reason);
    throw error;
  }
  throw new Error("not refused");
};

const s = (action: unknown) => JSON.stringify({ steps: [{ title: "One", action }] });
type CliResult = { stdout: string; stderr: string; exitCode: number };
const out = (result: CliResult) => result.stdout + result.stderr;
const expectOk = (result: CliResult) => expect(result.exitCode, out(result)).toBe(0);
const expectRefused = (result: CliResult) => {
  expect(result.exitCode).not.toBe(0);
  return out(result);
};

/** A pending `bb secret request` form, as bb lists it; `fields` are its variables. */
const secretRequest = (
  threadId: string,
  id: string,
  fields: string[] = ["CONVEX_DEPLOY_KEY"],
  /** The request's file; null for a request that names none. */
  path: string | null = "/repo/.env.local",
) => ({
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
});

/** The same request once the user submitted it: bb's record holds no value. */
const submitted = (request: ReturnType<typeof secretRequest>) => ({
  ...request,
  status: "resolved",
  resolution: { kind: "plugin_submitted", description: { title: "Provided", detail: null } },
});

type Crew = { items: QueueItem[]; secretSteps?: SecretStepState[] };
const statuses = (crew: Crew) => (crew.secretSteps ?? []).map((each) => each.status);
const claims = (crew: Crew) =>
  crew.items.flatMap((item) =>
    item.kind === "blocked" ? [{ key: item.key, claim: item.claim ?? null }] : [],
  );

describe("a steps file", () => {
  test("reads the documented shape, and a bare array of steps", () => {
    const steps = parseSteps(JSON.stringify(CONVEX));
    expect(steps.map((step) => step.action.kind)).toEqual(["link", "confirm", "choice", "secret"]);
    expect(parseSteps(JSON.stringify(CONVEX.steps))).toEqual(steps);
  });

  test.each([
    [
      "an unknown action kind",
      s({ kind: "upload" }),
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
      s({ kind: "link", url: "http://dashboard.example.dev/" }),
      /http: is allowed only on localhost/u,
    ],
    ["a loopback http link", s({ kind: "link", url: "http://localhost:3000/" }), /https:\/\/ URL/u],
    [
      "a javascript: link",
      s({ kind: "link", url: "javascript:alert(1)" }),
      /javascript: links are not allowed/u,
    ],
    [
      "a link with a space, which the banner would not open",
      s({ kind: "link", url: "https://example.com/team setup" }),
      /whitespace/u,
    ],
    ["a secret step with no target", s({ kind: "secret", name: "KEY" }), /step 1 action\.env/u],
    [
      "a secret step with a bad name",
      s({ kind: "secret", name: "1KEY", env: ".env" }),
      /variable name/u,
    ],
    [
      "a secret step over the name cap",
      s({ kind: "secret", name: "K".repeat(SECRET_NAME_MAX + 1), env: ".env" }),
      /step 1 action\.name/u,
    ],
    ["a choice of one", s({ kind: "choice", options: ["Only"] }), /step 1 action\.options/u],
    [
      "a choice of five",
      s({ kind: "choice", options: ["A", "B", "C", "D", "E"] }),
      /step 1 action\.options/u,
    ],
    [
      "a step with no title",
      JSON.stringify({ steps: [{ action: { kind: "confirm" } }] }),
      /step 1 title/u,
    ],
    ["not JSON", "1. Sign in\n2. Create a project", /not JSON/u],
  ])("refuses %s", (_, text, reason) => {
    expect(parseRefusal(text)).toEqual(expect.arrayContaining([expect.stringMatching(reason)]));
  });
});

describe("steps progress", () => {
  const steps = parseSteps(JSON.stringify(CONVEX));
  const mark = (progress: StepProgress, at: number, index: number, outcome: StepOutcome) =>
    moveProgress(steps, progress, { at, mark: { index, outcome } });

  test("Next needs the step's outcome, and an outcome must fit the step's action", () => {
    const start = startProgress(steps);
    expect(moveProgress(steps, start, { at: 1 })).toBe("step 1 is not done yet");
    expect(mark(start, 0, 0, { kind: "done" })).toEqual({
      at: 0,
      outcomes: [{ kind: "done" }, null, null, null],
    });
    expect(mark(start, 0, 2, { kind: "chose", option: "Mars" })).toBe(
      "step 3 is a choice step; it cannot be chose",
    );
    expect(mark(start, 1, 0, { kind: "opened" })).toEqual({
      at: 1,
      outcomes: [{ kind: "opened" }, null, null, null],
    });
  });

  test("only the server marks a secret step sent, and only for the request bound to it", () => {
    const start = startProgress(steps);
    const b1 = { threadId: "thr_c", interaction: "pint_1" };
    const b2 = { threadId: "thr_c", interaction: "pint_2" };
    expect(mark(start, 0, 3, { kind: "sent" })).toBe(
      "step 4 is marked sent once bb shows its secret request submitted",
    );
    expect(bindProgress(steps, start, 1, b1)).toBe("step 2 is not a secret step");
    const bound = bindProgress(steps, start, 3, b1);
    if (typeof bound === "string") throw new Error(bound);
    expect(bound).toEqual({
      at: 0,
      outcomes: [null, null, null, null],
      bindings: [null, null, null, b1],
    });
    // The binding never changes while it is live.
    expect(bindProgress(steps, bound, 3, b2)).toBe("step 4 is already bound to pint_1");
    // A read of another request, or a late one, changes nothing.
    expect(settleProgress(steps, bound, 3, "pint_2", "sent")).toBeNull();
    expect(settleProgress(steps, bound, 3, "pint_1", "sent")?.outcomes[3]).toEqual({
      kind: "sent",
    });
    // Cancelled keeps the binding, marked, and only then takes a new one.
    const cancelled = settleProgress(steps, bound, 3, "pint_1", "cancelled");
    if (cancelled === null) throw new Error("not settled");
    expect(cancelled.bindings?.[3]).toEqual({ ...b1, cancelled: true });
    expect(settleProgress(steps, cancelled, 3, "pint_1", "sent")).toBeNull();
    const again = bindProgress(steps, cancelled, 3, b2);
    expect(typeof again !== "string" && again.bindings?.[3]).toEqual(b2);
    // A user's move keeps every binding as stored.
    const moved = mark(bound, 0, 0, { kind: "done" });
    expect(typeof moved !== "string" && moved.bindings).toEqual(bound.bindings);
  });

  test("the answer line names each step's outcome, keeps caps whole, and never includes a value", () => {
    expect(
      stepsAnswer(steps, {
        at: 3,
        outcomes: [
          { kind: "opened" },
          { kind: "done" },
          { kind: "chose", option: "EU" },
          { kind: "sent" },
        ],
      }),
    ).toBe(FINISHED_LINE);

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

    const option = "x".repeat(STEP_LABEL_MAX);
    const one: Step[] = [{ title: "Pick", action: { kind: "choice", options: [option, "Other"] } }];
    expect(stepsAnswer(one, { at: 0, outcomes: [{ kind: "chose", option }] })).toBe(
      `Finished 1 step: 1 chose ${option}`,
    );
  });
});

async function stepsHost() {
  const session = await captainSession({ tasks: [{ key: "BBPLUGINS-1", title: "Set up Convex" }] });
  const { host, captainId, as, rpc, dispatch } = session;
  const path = writeDrive(host, captainId, "crew/convex.json", JSON.stringify(CONVEX));
  const asks = async () => (await rpc<{ items: QueueItem[] }>("asks", { captainId })).items;
  const crew = () => rpc<Crew>("crew", { captainId });
  const needsYou = () => rpc("needsYou", { keys: [captainId] });
  const openAsk = (
    title: string,
    task: string,
    detail = "Again.",
    file = path,
    ...extra: string[]
  ) =>
    as([
      "ask",
      title,
      ...(extra[0] === "--kind" ? [] : ["--kind", "access"]),
      "--task",
      task,
      "--detail",
      detail,
      "--steps-file",
      file,
      ...extra,
      "--json",
    ]);
  const open = (...extra: string[]) =>
    openAsk(
      "Set up the Convex team, project and deploy key",
      "BBPLUGINS-1",
      "BBPLUGINS-1 needs a Convex project before it can deploy.",
      path,
      ...extra,
    );
  const bind = (askId: string, step: number, ...extra: string[]) =>
    as(["ask", "bind", askId, "--step", String(step), ...extra]);
  const move = (input: Record<string, unknown>, askId = "a1") =>
    rpc("moveSteps", { askId, ...input });
  const mark = (at: number, index: number, outcome: Record<string, unknown>, askId = "a1") =>
    move({ at, mark: { index, outcome } }, askId);
  const finish = (askId = "a1") => rpc("finishSteps", { askId });
  const req = (id: string, fields?: string[], filePath?: string | null, threadId = captainId) =>
    secretRequest(threadId, id, fields, filePath);
  const setPending = (
    id: string,
    fields?: string[],
    filePath?: string | null,
    threadId = captainId,
  ) => {
    const request = req(id, fields, filePath, threadId);
    host.interactions.set(threadId, [request]);
    return request;
  };
  const setSubmitted = (r: ReturnType<typeof secretRequest>, threadId = captainId) =>
    host.interactions.set(threadId, [submitted(r)]);
  /** A crew thread on `task`, idle with a pending form; bb gives every thread the /repo checkout. */
  const crewOn = async (task: string) => {
    const crewId = await dispatch(task);
    host.updateThread(crewId, { status: "idle", hasPendingInteraction: true });
    return crewId;
  };
  return {
    ...session,
    asks,
    crew,
    needsYou,
    open,
    openAsk,
    bind,
    move,
    mark,
    finish,
    req,
    setPending,
    setSubmitted,
    crewOn,
  };
}

describe("bb captain ask --steps-file", () => {
  test("opens an access ask whose steps the banner reads, and says what each secret step needs", async () => {
    const { open, asks, host } = await stepsHost();
    const result = await open();
    expectOk(result);
    expect(result.stderr).toContain(
      "run `bb secret request CONVEX_DEPLOY_KEY --write-env .env.local --purpose",
    );
    expect(result.stderr).toContain("(one variable per request)");
    expect(result.stderr).toContain(
      "then from that same thread run `bb captain ask bind a1 --step 4`",
    );
    const [item] = await asks();
    expect(item).toMatchObject({
      kind: "ask",
      askKind: "access",
      options: [],
      steps: expect.any(Array),
    });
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
    const { open } = await stepsHost();
    expect(expectRefused(await open(...extra))).toContain(reason);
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

describe("walking a steps ask", () => {
  test("moves are saved, Finish answers with one line, only users walk it, and the value never reaches Captain", async () => {
    const {
      host,
      captainId,
      open,
      asks,
      as,
      bind,
      move,
      mark,
      finish,
      setPending,
      setSubmitted,
      crew,
    } = await stepsHost();
    await open();
    await expect(
      host.harness.behavior.callRpc(
        "finishSteps",
        { askId: "a1" },
        { experimental_caller: { kind: "plugin", pluginId: "other" } },
      ),
    ).rejects.toThrow("only the user walks a steps ask");

    await expect(move({ at: 1 })).rejects.toThrow("step 1 is not done yet");
    await mark(0, 0, { kind: "opened" });
    await move({ at: 1 });
    // A reload or another device resumes where the user was.
    const resumed = (await asks())[0];
    expect(resumed?.kind === "ask" && resumed.stepProgress).toEqual({
      at: 1,
      outcomes: [{ kind: "opened" }, null, null, null],
    });
    await mark(2, 1, { kind: "done" });
    await mark(3, 2, { kind: "chose", option: "EU" });
    await expect(finish()).rejects.toThrow("step 4 is not done yet");
    // The progress input is strict: a value field is refused, not stored.
    await expect(mark(3, 3, { kind: "sent", value: VALUE })).rejects.toThrow();
    // The user cannot mark it sent; the request is bound on the server, then read by its id.
    await expect(mark(3, 3, { kind: "sent" })).rejects.toThrow(
      "step 4 is marked sent once bb shows its secret request submitted",
    );
    const request = setPending("pint_key");
    const seen = host.rpcInvalidations().length;
    const bound = await bind("a1", 4);
    expectOk(bound);
    // The banner reads the new binding and its request's status at once.
    expect(host.rpcInvalidations().slice(seen).flat()).toEqual(
      expect.arrayContaining([asksTag(captainId), crewTag(captainId)]),
    );
    expect(bound.stdout).toContain(`step 4 → pint_key in ${captainId}`);
    expect(statuses(await crew())).toEqual(["pending"]);
    // bb's form, or the banner's box, submits it; the crew read records sent.
    setSubmitted(request);
    expect(statuses(await crew())).toEqual(["sent"]);
    expect(await finish()).toEqual({ state: "answered", warnings: [] });

    expect(
      host.sent.filter((each) => each.threadId === captainId).map((each) => each.text),
    ).toEqual([
      `[captain] a1 answered "${FINISHED_LINE}" · BBPLUGINS-1 Set up the Convex team, project and deploy key`,
    ]);
    expect(host.tasks.comments.at(-1)?.body).toBe(`Answered: ${FINISHED_LINE} (a1)`);
    expect((await as(["ask", "show", "a1"])).stdout).toContain(
      "4. Paste the deploy key (secret): CONVEX_DEPLOY_KEY sent",
    );
    await expect(move({ at: 0 })).rejects.toThrow("a1 is already answered");

    expectNoLeakedSecret(host, VALUE);
    const db = host.bb.storage.database();
    for (const { name } of db
      .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()) {
      expect(JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()), name).not.toContain(
        VALUE,
      );
    }
    expect(readFileSync(db.name).includes(Buffer.from(VALUE))).toBe(false);
    expect(JSON.stringify([host.tasks.comments, await asks()])).not.toContain(VALUE);
  });

  test("a cancelled or vanished request clears the step for a new one, and only that one is bound", async () => {
    const { host, captainId, open, asks, bind, setPending, crew } = await stepsHost();
    await open();
    const request = setPending("pint_gone");
    await bind("a1", 4);
    host.interactions.set(captainId, [
      { ...request, status: "interrupted", statusReason: "request-aborted" },
    ]);
    expect(statuses(await crew())).toEqual(["cancelled"]);
    const [item] = await asks();
    expect(item?.kind === "ask" && item.stepProgress?.bindings?.[3]).toEqual({
      threadId: captainId,
      interaction: "pint_gone",
      host: "Local Mac",
      path: "/repo/.env.local",
      cancelled: true,
    });
    // A cancelled binding is read no more, and a new request binds in its place.
    expect((await crew()).secretSteps).toBeUndefined();
    setPending("pint_new");
    expect((await bind("a1", 4)).stdout).toContain("step 4 → pint_new");
    // A request bb no longer knows also reads as cancelled.
    host.interactions.set(captainId, []);
    expect(statuses(await crew())).toEqual(["cancelled"]);
  });

  test("the secret request a steps ask fills counts once in Needs you, folded into the ask", async () => {
    const { host, captainId, open, bind, setPending, needsYou, crew } = await stepsHost();
    await open();
    host.updateThread(captainId, { status: "idle" });
    setPending("pint_key");
    // Unbound, the request is its own row: nothing guesses which step it fills.
    expect(claims(await crew())).toEqual([{ key: "blocked:pint_key", claim: null }]);
    expect(await needsYou()).toEqual({ [captainId]: 2 });
    await bind("a1", 4);
    expect(claims(await crew())).toEqual([
      { key: "blocked:pint_key", claim: { askId: "a1", step: 3 } },
    ]);
    // …and the count shows the ask alone.
    expect(await needsYou()).toEqual({ [captainId]: 1 });
    // Snoozed, the ask hides and gives the request back (1, not 0), so it never waits out of sight.
    await host.callRpc("defer", { captainId, key: "ask:a1", action: "later" });
    expect(await needsYou()).toEqual({ [captainId]: 1 });
  });
});

describe("binding a secret step to its request", () => {
  test("the Captain binds its crew's request with --thread; each crew binds only its own task's step", async () => {
    const { host, openAsk, bind, crew, crewOn, setPending } = await stepsHost();
    host.addTask("BBPLUGINS-2", { title: "Set up Convex for B" });
    await openAsk("Set up Convex for A", "BBPLUGINS-1", "Needs a deploy key.");
    await openAsk("Set up Convex for B", "BBPLUGINS-2", "Needs a deploy key.");
    const crewA = await crewOn("BBPLUGINS-1");
    const crewB = await crewOn("BBPLUGINS-2");
    setPending("pint_a", undefined, undefined, crewA);
    // Only B's crew opened a request for B, for the same variable and file.
    setPending("pint_b", undefined, undefined, crewB);
    const asB = (argv: string[]) => host.runCli(argv, { threadId: crewB });
    expect(
      expectRefused(await asB(["ask", "bind", "a1", "--step", "4", "--thread", crewA])),
    ).toContain("only a1's Captain binds a request in another thread");
    expect(expectRefused(await asB(["ask", "bind", "a1", "--step", "4"]))).toContain(
      `${crewB} is neither a1's Captain nor crew on BBPLUGINS-1`,
    );
    expect((await bind("a1", 4, "--thread", crewA)).exitCode).toBe(0);
    expect((await asB(["ask", "bind", "a2", "--step", "4"])).exitCode).toBe(0);
    const data = await crew();
    expect(claims(data)).toEqual([
      { key: "blocked:pint_a", claim: { askId: "a1", step: 3 } },
      { key: "blocked:pint_b", claim: { askId: "a2", step: 3 } },
    ]);
    expect(data.secretSteps).toEqual([
      { askId: "a1", step: 3, threadId: crewA, interaction: "pint_a", status: "pending" },
      { askId: "a2", step: 3, threadId: crewB, interaction: "pint_b", status: "pending" },
    ]);
  });

  test("refuses mismatched files, multi-variable requests, non-secret steps, interrupted requests, and stranger threads", async () => {
    const { host, captainId, open, bind, req, setPending, needsYou } = await stepsHost();
    await open();
    host.updateThread(captainId, { status: "idle" });
    host.interactions.set(captainId, [
      req("pint_sub", ["CONVEX_DEPLOY_KEY"], "/repo/app/.env.local"),
      req("pint_rel", ["CONVEX_DEPLOY_KEY"], ".env.local"),
      req("pint_nopath", ["CONVEX_DEPLOY_KEY"], null),
    ]);
    const wrongPath = expectRefused(await bind("a1", 4));
    expect(wrongPath).toContain("has no pending secret request that fits");
    expect(wrongPath).toContain(
      "pint_sub: it writes /repo/app/.env.local; the step writes /repo/.env.local",
    );
    expect(expectRefused(await bind("a1", 4, "--interaction", "pint_rel"))).toContain(
      "pint_rel does not fit",
    );

    setPending("pint_two", ["CONVEX_DEPLOY_KEY", "CONVEX_URL"]);
    expect(expectRefused(await bind("a1", 4))).toContain(
      "pint_two: it asks for CONVEX_DEPLOY_KEY, CONVEX_URL; the step takes CONVEX_DEPLOY_KEY alone",
    );
    // Unbound, its row stays in the queue for its own form.
    expect(await needsYou()).toEqual({ [captainId]: 2 });

    host.interactions.set(captainId, [
      { ...req("pint_gone"), status: "interrupted", statusReason: "request-aborted" },
    ]);
    setPending("pint_s", undefined, undefined, "thr_stranger");
    for (const [step, extra, expected] of [
      [2, [], "step 2 of a1 is not a secret step"],
      [
        4,
        ["--interaction", "pint_gone"],
        "pint_gone is interrupted, neither pending nor submitted",
      ],
      [
        4,
        ["--thread", "thr_stranger"],
        "thr_stranger is neither a1's Captain nor crew on BBPLUGINS-1",
      ],
    ] as const) {
      expect(expectRefused(await bind("a1", step, ...extra))).toContain(expected);
    }
  });

  test("one request fills one step: skips held, refuses duplicate/ambiguous, and races land once", async () => {
    const { host, captainId, open, openAsk, bind, req, setPending, setSubmitted } =
      await stepsHost();
    await open();
    await openAsk("Set up Convex again", "BBPLUGINS-1");
    setPending("pint_both");
    expect((await bind("a1", 4)).exitCode).toBe(0);
    expect(expectRefused(await bind("a2", 4, "--interaction", "pint_both"))).toContain(
      "pint_both does not fit: it already fills step 4 of a1",
    );
    // The pick skips a request another step holds and takes the free one.
    host.interactions.set(captainId, [req("pint_both"), req("pint_free")]);
    expect((await bind("a2", 4)).stdout).toContain("step 4 → pint_free");
    // Two free requests that both fit need an explicit pick.
    await openAsk("Set up Convex a third time", "BBPLUGINS-1", "Third.");
    host.interactions.set(captainId, [req("pint_x"), req("pint_y")]);
    expect(expectRefused(await bind("a3", 4))).toContain("pass --interaction <id> to pick one");

    // Two binds of one submitted request at once: only one lands.
    await openAsk("Set up Convex a fourth time", "BBPLUGINS-1", "Fourth.");
    setSubmitted(req("pint_once"));
    const results = await Promise.all([
      bind("a3", 4, "--interaction", "pint_once"),
      bind("a4", 4, "--interaction", "pint_once"),
    ]);
    expect(results.map((each) => each.exitCode === 0).toSorted()).toEqual([false, true]);
    expect(out(results.find((each) => each.exitCode !== 0)!)).toContain(
      "pint_once already fills step 4 of",
    );
  });

  test("a request the user already submitted in bb's own form binds by id and reads sent", async () => {
    const { host, captainId, open, openAsk, asks, bind, req, setSubmitted } = await stepsHost();
    await open();
    const done = req("pint_done");
    setSubmitted(done);
    // bb lists pending requests only; the submitted one shows in its lifecycle events,
    // whose payload bb trims to its title.
    const lifecycle = (record: ReturnType<typeof secretRequest>, createdAt: number) => ({
      type: "system/interaction/lifecycle",
      createdAt,
      data: {
        interaction: { ...record, payload: { kind: "plugin", title: record.payload.title } },
      },
    });
    host.events.set(captainId, [lifecycle(done, 2_000), lifecycle(submitted(done), 3_000)]);
    // bb secret request prints no id, so a plain bind names the submitted one to pass.
    const plain = expectRefused(await bind("a1", 4));
    expect(plain).toContain("the user already submitted pint_done");
    expect(plain).toContain("bind it with --interaction pint_done");
    const bound = await bind("a1", 4, "--interaction", "pint_done");
    expectOk(bound);
    expect(bound.stdout).toContain("step 4 → pint_done");
    expect(bound.stdout).toContain("goes to Local Mac · /repo/.env.local");
    expect(bound.stdout).toContain("already submitted");
    const [item] = await asks();
    expect(item?.kind === "ask" && item.stepProgress?.outcomes[3]).toEqual({ kind: "sent" });
    // Submitted alone is not enough: the variable and file must still be this step's.
    await openAsk("Set up Convex again", "BBPLUGINS-1");
    host.interactions.set(captainId, [
      submitted(done),
      submitted(req("pint_other", ["CONVEX_URL"])),
      submitted(req("pint_elsewhere", ["CONVEX_DEPLOY_KEY"], "/repo/app/.env")),
    ]);
    for (const [id, reason] of [
      ["pint_done", "it already fills step 4 of a1"],
      ["pint_other", "pint_other does not fit"],
      ["pint_elsewhere", "pint_elsewhere does not fit"],
    ] as const) {
      expect(expectRefused(await bind("a2", 4, "--interaction", id))).toContain(reason);
    }
    // The auto-pick still takes pending requests only.
    expect(expectRefused(await bind("a2", 4))).toContain("has no pending secret request that fits");
  });

  test("a sent step releases its request: a later one for the same variable is not folded", async () => {
    const { host, captainId, open, bind, setPending, setSubmitted, crew } = await stepsHost();
    await open();
    host.updateThread(captainId, { status: "idle" });
    const first = setPending("pint_first");
    await bind("a1", 4);
    setSubmitted(first);
    expect(statuses(await crew())).toEqual(["sent"]);
    setPending("pint_later");
    const data = await crew();
    expect(claims(data)).toEqual([{ key: "blocked:pint_later", claim: null }]);
    expect(data.secretSteps).toBeUndefined();
  });

  test("a slow status read says checking and holds no other row back", async () => {
    const { host, captainId, open, bind, setPending, crew } = await stepsHost();
    await open();
    host.updateThread(captainId, { status: "idle" });
    setPending("pint_slow");
    await bind("a1", 4);
    // The request leaves the list, so the read goes by id, and bb never answers it.
    setPending("pint_other", ["OTHER_KEY"]);
    host.interactionGetHold.gate = new Promise(() => {});
    const started = Date.now();
    const data = await crew();
    expect(Date.now() - started).toBeLessThan(SECRET_STEP_READ_MS + 1_500);
    expect(statuses(data)).toEqual(["checking"]);
    expect(claims(data)).toEqual([{ key: "blocked:pint_other", claim: null }]);
    host.interactionGetHold.gate = null;
  });

  test("a crew thread whose interaction list hangs holds no other row back", async () => {
    const { host, captainId, open, setPending, crew, crewOn } = await stepsHost();
    await open();
    host.updateThread(captainId, { status: "idle" });
    setPending("pint_ready", ["OTHER_KEY"]);
    const crewId = await crewOn("BBPLUGINS-1");
    host.interactionListHolds.set(crewId, new Promise(() => {}));
    const started = Date.now();
    const data = await crew();
    expect(Date.now() - started).toBeLessThan(INTERACTIONS_READ_MS + 1_500);
    // The ready row goes out on time; the hung thread reads as unreadable beside it.
    expect(claims(data)).toContainEqual({ key: "blocked:pint_ready", claim: null });
    expect(JSON.stringify(data.items)).toContain("unreadable");
    host.interactionListHolds.clear();
  }, 15_000);

  test("a status read that lands late never undoes a move another device made meanwhile", async () => {
    const { host, open, bind, mark, setPending, setSubmitted, crew, asks } = await stepsHost();
    await open();
    const request = setPending("pint_race");
    await bind("a1", 4);
    await mark(0, 2, { kind: "chose", option: "US" });
    // Device A's crew read waits on bb while device B changes its choice.
    const gate = deferred();
    host.interactionGetHold.gate = gate.promise;
    setSubmitted(request);
    const reading = crew();
    await vi.waitFor(() => expect(host.interactionGetHold.waiting).toBe(1));
    await mark(0, 2, { kind: "chose", option: "EU" });
    host.interactionGetHold.gate = null;
    gate.resolve();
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
    for (const sql of [OPEN_SECRET_STEP_ASKS_SQL, HAS_OPEN_SECRET_STEP_SQL]) {
      expectUsesIndex(host, sql, ["thr_x"], "asks_open_steps");
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("thr_x") as { detail: string }[];
      expect(plan.some((r) => /^SCAN asks\b|TEMP B-TREE/u.test(r.detail))).toBe(false);
    }
  });
});

describe("answering a steps ask", () => {
  test("open steps ask refuses both ask resolve and the banner's answer box, listing unfinished steps", async () => {
    const { open, as, rpc, mark } = await stepsHost();
    await open();
    await expect(rpc("resolveAsk", { askId: "a1", answer: "Done" })).rejects.toThrow(
      "a1 is a steps ask",
    );
    await mark(1, 0, { kind: "opened" });
    const text = expectRefused(await as(["ask", "resolve", "a1", "--answer", "Done"]));
    expect(text).toContain("a1 is a steps ask with 3 steps not done");
    expect(text).toContain("2. Create a project named game-studio (confirm): not done");
    expect(text).toContain("4. Paste the deploy key (secret): not done");
    expect(text).not.toContain("1. Sign in");
    expect((await as(["ask", "show", "a1"])).stdout).not.toContain("answered");
  });

  test("a finished answer that was not delivered is retried by ask id", async () => {
    const { host, captainId, open, bind, mark, finish, rpc, setPending, setSubmitted, crew } =
      await stepsHost();
    await open();
    await mark(1, 0, { kind: "opened" });
    await mark(2, 1, { kind: "done" });
    await mark(3, 2, { kind: "chose", option: "EU" });
    const request = setPending("pint_key");
    await bind("a1", 4);
    setSubmitted(request);
    await crew();
    host.sendFails.add(captainId);
    expect(await finish()).toMatchObject({ state: "undelivered" });
    host.sendFails.delete(captainId);
    // The banner's Retry sends the recorded answer by id; the steps gate lets it through.
    expect(await rpc("resolveAsk", { askId: "a1" })).toEqual({ state: "answered", warnings: [] });
    expect(host.sent.at(-1)?.text).toContain(FINISHED_LINE);
  });
});

describe("where a steps file comes from", () => {
  test("drive:<path> reads it from the Captain's Drive and refuses escapes or missing files", async () => {
    const { host, captainId, openAsk } = await stepsHost();
    writeDrive(host, captainId, "crew/BBPLUGINS-1-steps.json", JSON.stringify(CONVEX));
    expectOk(
      await openAsk("Set up Convex", "BBPLUGINS-1", "d", "drive:crew/BBPLUGINS-1-steps.json"),
    );
    expect(
      expectRefused(await openAsk("Set up Convex", "BBPLUGINS-1", "d", "drive:../../etc/passwd")),
    ).toContain("cannot leave the Drive");
    expect(
      out(await openAsk("Set up Convex", "BBPLUGINS-1", "d", "drive:crew/none.json")),
    ).toContain("crew/none.json is not in the Drive");
  });

  test("a dotenv path with a space is one quoted word in the secret command", async () => {
    const { host, captainId, openAsk } = await stepsHost();
    const steps = structuredClone(CONVEX);
    (steps.steps[3] as { action: { env: string } }).action.env = "My Project/.env";
    const spaced = writeDrive(host, captainId, "crew/spaced.json", JSON.stringify(steps));
    const result = await openAsk("Set up Convex", "BBPLUGINS-1", "d", spaced);
    expect(result.stderr).toContain("--write-env 'My Project/.env' --purpose");
    expect(shellWord("it's here/.env")).toBe(`'it'\\''s here/.env'`);
    expect(shellWord(".env.local")).toBe(".env.local");
  });
});
