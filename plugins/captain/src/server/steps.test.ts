import { describe, expect, test, vi } from "vite-plus/test";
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
  stepsComplete,
  type Step,
  type StepOutcome,
  type StepProgress,
} from "../contract/steps.ts";
import {
  captainSession,
  deferred,
  expectCliOk,
  expectCliRefused,
  expectNoLeakedSecret,
  expectUsesIndex,
  PLUGIN_CALLER,
  secretInteraction,
  sentTexts,
  writeDrive,
} from "../../test/test-host.ts";
import { Refusal } from "./output.ts";
import { shellWord } from "./asks.ts";
import { bindProgress, moveProgress, parseSteps, settleProgress, stepsAnswer } from "./steps.ts";

const KEY = "CONVEX_DEPLOY_KEY";
const ENV = "/repo/.env.local";
const TASK = "BBP-1";
const DASH = "https://dashboard.example.dev/login";

/** The four Convex steps from the user's screenshot, with fake URLs and a fake target. */
const CONVEX = {
  steps: [
    {
      title: "Sign in to the Convex dashboard",
      body: "Use the **team** account.",
      action: { kind: "link", url: DASH, label: "Open dashboard" },
    },
    { title: "Create a project named game-studio", action: { kind: "confirm" } },
    { title: "Pick the deployment region", action: { kind: "choice", options: ["EU", "US"] } },
    { title: "Paste the deploy key", action: { kind: "secret", name: KEY, env: ".env.local" } },
  ],
};

/** A secret value the user types; it must never reach Captain. */
const VALUE = "cvx-deploy-SENTINEL-9f3a71";
const FINISHED_LINE = `Finished 4 steps: 1 done · 2 done · 3 chose EU · 4 ${KEY} sent`;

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
const j = (steps: unknown) => JSON.stringify({ steps });
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const expectRefused = (r: { stdout: string; stderr: string; exitCode: number }) => (
  expectCliRefused(r),
  out(r)
);

/** A pending `bb secret request` form, as bb lists it; `fields` are its variables. */
const secretRequest = (
  threadId: string,
  id: string,
  fields = [KEY],
  /** The request's file; null for a request that names none. */
  path: string | null = ENV,
) =>
  secretInteraction(threadId, id, {
    title: `Secrets for ${fields.join(", ")}`,
    data: {
      purpose: "Deploy",
      ...(path !== null && { destination: { kind: "dotenv", path } }),
      fields: fields.map((name) => ({ name, description: null })),
    },
  });

/** The same request once the user submitted it: bb's record holds no value. */
const submitted = (r: ReturnType<typeof secretRequest>) => ({
  ...r,
  status: "resolved",
  resolution: { kind: "plugin_submitted", description: { title: "Provided", detail: null } },
});

type Crew = { items: QueueItem[]; secretSteps?: SecretStepState[] };
const statuses = (crew: Crew) => (crew.secretSteps ?? []).map((e) => e.status);
const claims = (crew: Crew) =>
  crew.items.flatMap((i) => (i.kind === "blocked" ? [{ key: i.key, claim: i.claim ?? null }] : []));

describe("a steps file", () => {
  test("reads the documented shape, and a bare array of steps", () => {
    const steps = parseSteps(JSON.stringify(CONVEX));
    expect(steps.map((step) => step.action.kind)).toEqual(["link", "confirm", "choice", "secret"]);
    expect(parseSteps(JSON.stringify(CONVEX.steps))).toEqual(steps);
  });

  const lk = (url: string) => s({ kind: "link", url });
  const sec = (name: string, env?: string) => s({ kind: "secret", name, ...(env && { env }) });
  const ch = (...options: string[]) => s({ kind: "choice", options });
  test.each([
    [
      "an unknown action kind",
      s({ kind: "upload" }),
      /action kind is not one of link, secret, confirm, choice/u,
    ],
    ["zero steps", j([]), /has no steps/u],
    [
      "more than 12 steps",
      j(Array.from({ length: 13 }, () => CONVEX.steps[1])),
      /13 steps; a steps ask takes at most 12/u,
    ],
    ["an http link", lk("http://dashboard.example.dev/"), /http: is allowed only on localhost/u],
    ["a loopback http link", lk("http://localhost:3000/"), /https:\/\/ URL/u],
    ["a javascript: link", lk("javascript:alert(1)"), /javascript: links are not allowed/u],
    ["a link with a space", lk("https://example.com/team setup"), /whitespace/u],
    ["a secret step with no target", sec("KEY"), /step 1 action\.env/u],
    ["a secret step with a bad name", sec("1KEY", ".env"), /variable name/u],
    [
      "a secret step over the name cap",
      sec("K".repeat(SECRET_NAME_MAX + 1), ".env"),
      /step 1 action\.name/u,
    ],
    ["a choice of one", ch("Only"), /step 1 action\.options/u],
    ["a choice of five", ch("A", "B", "C", "D", "E"), /step 1 action\.options/u],
    ["a step with no title", j([{ action: { kind: "confirm" } }]), /step 1 title/u],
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

  test("a choice recorded ahead of the cursor cannot skip unfinished steps or finish the ask", () => {
    const choice = mark(startProgress(steps), 0, 2, { kind: "chose", option: "EU" });
    if (typeof choice === "string") throw new Error(choice);
    expect(choice.outcomes[2]).toEqual({ kind: "chose", option: "EU" });
    expect(moveProgress(steps, choice, { at: 2 })).toBe("step 1 is not done yet");
    expect(stepsComplete(steps, choice)).toBe(false);
  });

  test("only the server marks a secret step sent, and only for the request bound to it", () => {
    const start = startProgress(steps);
    const [b1, b2] = [
      { threadId: "thr_c", interaction: "pint_1" },
      { threadId: "thr_c", interaction: "pint_2" },
    ];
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
      (_, i) => `K${String(i).padStart(2, "0")}${"K".repeat(SECRET_NAME_MAX - 3)}`,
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
    for (const [i, name] of names.entries()) expect(line).toContain(`${i + 1} ${name} sent`);

    const option = "x".repeat(STEP_LABEL_MAX);
    const one: Step[] = [{ title: "Pick", action: { kind: "choice", options: [option, "Other"] } }];
    expect(stepsAnswer(one, { at: 0, outcomes: [{ kind: "chose", option }] })).toBe(
      `Finished 1 step: 1 chose ${option}`,
    );
  });
});

async function stepsHost(opts: { open?: boolean; idle?: boolean } = {}) {
  const session = await captainSession({ tasks: [{ key: TASK, title: "Set up Convex" }] });
  const { host, captainId, as, rpc, dispatch } = session;
  const path = writeDrive(host, captainId, "crew/convex.json", JSON.stringify(CONVEX));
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
      TASK,
      `${TASK} needs a Convex project before it can deploy.`,
      path,
      ...extra,
    );
  const bind = (askId: string, step: number, ...extra: string[]) =>
    as(["ask", "bind", askId, "--step", String(step), ...extra]);
  const bindRefused = async (askId: string, step: number, ...extra: string[]) =>
    expectRefused(await bind(askId, step, ...extra));
  const move = (input: Record<string, unknown>, askId = "a1") =>
    rpc("moveSteps", { askId, ...input });
  const mark = (at: number, index: number, outcome: Record<string, unknown>, askId = "a1") =>
    move({ at, mark: { index, outcome } }, askId);
  const req = (id: string, fields?: string[], filePath?: string | null, tid = captainId) =>
    secretRequest(tid, id, fields, filePath);
  const setPending = (id: string, fields?: string[], filePath?: string | null, tid = captainId) => {
    const r = req(id, fields, filePath, tid);
    host.interactions.set(tid, [r]);
    return r;
  };
  const setSubmitted = (r: ReturnType<typeof secretRequest>, tid = captainId) =>
    host.interactions.set(tid, [submitted(r)]);
  const asks = async () => (await rpc<{ items: QueueItem[] }>("asks", { captainId })).items;
  const firstProgress = async () => {
    const [item] = await asks();
    return item?.kind === "ask" ? item.stepProgress : undefined;
  };
  const crewOn = async (task: string) => {
    const crewId = await dispatch(task);
    host.updateThread(crewId, { status: "idle", hasPendingInteraction: true });
    return crewId;
  };
  if (opts.open !== false) await open();
  if (opts.idle) host.updateThread(captainId, { status: "idle" });
  return {
    ...session,
    asks,
    firstProgress,
    crew: () => rpc<Crew>("crew", { captainId }),
    needsYou: () => rpc("needsYou", { keys: [captainId] }),
    open,
    openAsk,
    bind,
    bindRefused,
    move,
    mark,
    finish: (askId = "a1") => rpc("finishSteps", { askId }),
    req,
    setPending,
    setSubmitted,
    /** A crew thread on `task`, idle with a pending form; bb gives every thread the /repo checkout. */
    crewOn,
  };
}

describe("bb captain ask --steps-file", () => {
  test("opens an access ask whose steps the banner reads, and says what each secret step needs", async () => {
    const t = await stepsHost({ open: false });
    const result = expectCliOk(await t.open());
    for (const part of [
      `run \`bb secret request ${KEY} --write-env .env.local --purpose`,
      "(one variable per request)",
      "then from that same thread run `bb captain ask bind a1 --step 4`",
    ])
      expect(result.stderr).toContain(part);
    const [item] = await t.asks();
    expect(item).toMatchObject({
      kind: "ask",
      askKind: "access",
      options: [],
      steps: expect.any(Array),
    });
    expect(item?.kind === "ask" && item.stepProgress).toBeFalsy();
    const comment = t.host.tasks.comments.at(-1)?.body ?? "";
    expect(comment).toContain(`1. Sign in to the Convex dashboard — ${DASH}`);
    expect(comment).toContain(`4. Paste the deploy key — secret ${KEY} into .env.local`);
  });

  test.each([
    [["--kind", "decision"], "a steps ask is an access ask"],
    [["--option", "Done", "--option", "Later"], "a steps ask takes no --option"],
    [["--url", "https://dashboard.example.dev/"], "a steps ask takes no --url"],
  ])("refuses %j with steps", async (extra, reason) => {
    const t = await stepsHost({ open: false });
    expect(expectRefused(await t.open(...extra))).toContain(reason);
  });
});

describe("walking a steps ask", () => {
  test("moves are saved, Finish answers with one line, only users walk it, and the value never reaches Captain", async () => {
    const t = await stepsHost();
    await expect(t.host.callRpc("finishSteps", { askId: "a1" }, PLUGIN_CALLER)).rejects.toThrow(
      "only the user walks a steps ask",
    );

    await expect(t.move({ at: 1 })).rejects.toThrow("step 1 is not done yet");
    await t.mark(0, 0, { kind: "opened" });
    await t.move({ at: 1 });
    // A reload or another device resumes where the user was.
    expect(await t.firstProgress()).toEqual({
      at: 1,
      outcomes: [{ kind: "opened" }, null, null, null],
    });
    await t.mark(2, 1, { kind: "done" });
    await t.mark(3, 2, { kind: "chose", option: "EU" });
    await expect(t.finish()).rejects.toThrow("step 4 is not done yet");
    // The progress input is strict: a value field is refused, not stored.
    await expect(t.mark(3, 3, { kind: "sent", value: VALUE })).rejects.toThrow();
    // The user cannot mark it sent; the request is bound on the server, then read by its id.
    await expect(t.mark(3, 3, { kind: "sent" })).rejects.toThrow(
      "step 4 is marked sent once bb shows its secret request submitted",
    );
    const request = t.setPending("pint_key");
    const seen = t.host.rpcInvalidations().length;
    const bound = expectCliOk(await t.bind("a1", 4));
    // The banner reads the new binding and its request's status at once.
    expect(t.host.rpcInvalidations().slice(seen).flat()).toEqual(
      expect.arrayContaining([asksTag(t.captainId), crewTag(t.captainId)]),
    );
    expect(bound.stdout).toContain(`step 4 → pint_key in ${t.captainId}`);
    expect(statuses(await t.crew())).toEqual(["pending"]);
    // bb's form, or the banner's box, submits it; the crew read records sent.
    t.setSubmitted(request);
    expect(statuses(await t.crew())).toEqual(["sent"]);
    expect(await t.finish()).toEqual({ state: "answered", warnings: [] });

    expect(sentTexts(t.host, t.captainId)).toEqual([
      `[captain] a1 answered "${FINISHED_LINE}" · ${TASK} Set up the Convex team, project and deploy key`,
    ]);
    expect(t.host.tasks.comments.at(-1)?.body).toBe(`Answered: ${FINISHED_LINE} (a1)`);
    expect((await t.as(["ask", "show", "a1"])).stdout).toContain(
      `4. Paste the deploy key (secret): ${KEY} sent`,
    );
    await expect(t.move({ at: 0 })).rejects.toThrow("a1 is already answered");

    expectNoLeakedSecret(t.host, VALUE);
    expect(JSON.stringify([t.host.tasks.comments, await t.asks()])).not.toContain(VALUE);
  });

  test("a cancelled or vanished request clears the step for a new one, and only that one is bound", async () => {
    const t = await stepsHost();
    const request = t.setPending("pint_gone");
    await t.bind("a1", 4);
    t.host.interactions.set(t.captainId, [
      { ...request, status: "interrupted", statusReason: "request-aborted" },
    ]);
    expect(statuses(await t.crew())).toEqual(["cancelled"]);
    expect((await t.firstProgress())?.bindings?.[3]).toEqual({
      threadId: t.captainId,
      interaction: "pint_gone",
      host: "Local Mac",
      path: ENV,
      cancelled: true,
    });
    // A cancelled binding is read no more, and a new request binds in its place.
    expect((await t.crew()).secretSteps).toBeUndefined();
    t.setPending("pint_new");
    expect((await t.bind("a1", 4)).stdout).toContain("step 4 → pint_new");
    // A request bb no longer knows also reads as cancelled.
    t.host.interactions.set(t.captainId, []);
    expect(statuses(await t.crew())).toEqual(["cancelled"]);
  });

  test("a bound secret request folds into Needs you, restores on snooze, and releases once sent", async () => {
    const t = await stepsHost({ idle: true });
    const first = t.setPending("pint_key");
    // Unbound, the request is its own row: nothing guesses which step it fills.
    expect(claims(await t.crew())).toEqual([{ key: "blocked:pint_key", claim: null }]);
    expect(await t.needsYou()).toEqual({ [t.captainId]: 2 });
    await t.bind("a1", 4);
    expect(claims(await t.crew())).toEqual([
      { key: "blocked:pint_key", claim: { askId: "a1", step: 3 } },
    ]);
    // …and the count shows the ask alone.
    expect(await t.needsYou()).toEqual({ [t.captainId]: 1 });
    // Snoozed, the ask hides and gives the request back (1, not 0), so it never waits out of sight.
    await t.host.callRpc("defer", { captainId: t.captainId, key: "ask:a1", action: "later" });
    expect(await t.needsYou()).toEqual({ [t.captainId]: 1 });
    // Once submitted, the sent step releases its request so a later one is not folded.
    t.setSubmitted(first);
    expect(statuses(await t.crew())).toEqual(["sent"]);
    t.setPending("pint_later");
    const data = await t.crew();
    expect(claims(data)).toEqual([{ key: "blocked:pint_later", claim: null }]);
    expect(data.secretSteps).toBeUndefined();
  });
});

describe("binding a secret step to its request", () => {
  test("the Captain binds its crew's request with --thread; each crew binds only its own task's step", async () => {
    const t = await stepsHost({ open: false });
    t.host.addTask("BBP-2", { title: "Set up Convex for B" });
    await t.openAsk("Set up Convex for A", TASK, "Needs a deploy key.");
    await t.openAsk("Set up Convex for B", "BBP-2", "Needs a deploy key.");
    const [crewA, crewB] = [await t.crewOn(TASK), await t.crewOn("BBP-2")];
    t.setPending("pint_a", undefined, undefined, crewA);
    // Only B's crew opened a request for B, for the same variable and file.
    t.setPending("pint_b", undefined, undefined, crewB);
    const asB = (argv: string[]) => t.host.runCli(argv, { threadId: crewB });
    expect(
      expectRefused(await asB(["ask", "bind", "a1", "--step", "4", "--thread", crewA])),
    ).toContain("only a1's Captain binds a request in another thread");
    expect(expectRefused(await asB(["ask", "bind", "a1", "--step", "4"]))).toContain(
      `${crewB} is neither a1's Captain nor crew on ${TASK}`,
    );
    expectCliOk(await t.bind("a1", 4, "--thread", crewA));
    expectCliOk(await asB(["ask", "bind", "a2", "--step", "4"]));
    const data = await t.crew();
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
    const t = await stepsHost({ idle: true });
    t.host.interactions.set(t.captainId, [
      t.req("pint_sub", [KEY], "/repo/app/.env.local"),
      t.req("pint_rel", [KEY], ".env.local"),
      t.req("pint_nopath", [KEY], null),
    ]);
    const wrongPath = await t.bindRefused("a1", 4);
    expect(wrongPath).toContain("has no pending secret request that fits");
    expect(wrongPath).toContain(`pint_sub: it writes /repo/app/.env.local; the step writes ${ENV}`);
    expect(await t.bindRefused("a1", 4, "--interaction", "pint_rel")).toContain(
      "pint_rel does not fit",
    );

    t.setPending("pint_two", [KEY, "CONVEX_URL"]);
    expect(await t.bindRefused("a1", 4)).toContain(
      `pint_two: it asks for ${KEY}, CONVEX_URL; the step takes ${KEY} alone`,
    );
    // Unbound, its row stays in the queue for its own form.
    expect(await t.needsYou()).toEqual({ [t.captainId]: 2 });

    t.host.interactions.set(t.captainId, [
      { ...t.req("pint_gone"), status: "interrupted", statusReason: "request-aborted" },
    ]);
    t.setPending("pint_s", undefined, undefined, "thr_stranger");
    for (const [step, extra, want] of [
      [2, [], "step 2 of a1 is not a secret step"],
      [
        4,
        ["--interaction", "pint_gone"],
        "pint_gone is interrupted, neither pending nor submitted",
      ],
      [4, ["--thread", "thr_stranger"], `thr_stranger is neither a1's Captain nor crew on ${TASK}`],
    ] as const)
      expect(await t.bindRefused("a1", step, ...extra)).toContain(want);
  });

  test("one request fills one step: skips held, refuses duplicate/ambiguous, and races land once", async () => {
    const t = await stepsHost();
    await t.openAsk("Set up Convex again", TASK);
    t.setPending("pint_both");
    expectCliOk(await t.bind("a1", 4));
    expect(await t.bindRefused("a2", 4, "--interaction", "pint_both")).toContain(
      "pint_both does not fit: it already fills step 4 of a1",
    );
    // The pick skips a request another step holds and takes the free one.
    t.host.interactions.set(t.captainId, [t.req("pint_both"), t.req("pint_free")]);
    expect((await t.bind("a2", 4)).stdout).toContain("step 4 → pint_free");
    // Two free requests that both fit need an explicit pick.
    await t.openAsk("Set up Convex a third time", TASK, "Third.");
    t.host.interactions.set(t.captainId, [t.req("pint_x"), t.req("pint_y")]);
    expect(await t.bindRefused("a3", 4)).toContain("pass --interaction <id> to pick one");

    // Two binds of one submitted request at once: only one lands.
    await t.openAsk("Set up Convex a fourth time", TASK, "Fourth.");
    t.setSubmitted(t.req("pint_once"));
    const results = await Promise.all([
      t.bind("a3", 4, "--interaction", "pint_once"),
      t.bind("a4", 4, "--interaction", "pint_once"),
    ]);
    expect(results.map((e) => e.exitCode === 0).toSorted()).toEqual([false, true]);
    expect(out(results.find((e) => e.exitCode !== 0)!)).toContain(
      "pint_once already fills step 4 of",
    );
  });

  test("asked anew, the same steps take their bound request along; other steps need a new one", async () => {
    const t = await stepsHost();
    const title = "Set up the Convex team, project and deploy key";
    const taskless = (detail: string, file: string) =>
      t.as(["ask", title, "--kind", "access", "--detail", detail, "--steps-file", file]);
    const path = writeDrive(t.host, t.captainId, "crew/all.json", JSON.stringify(CONVEX));
    expectCliOk(await taskless("Words.", path));
    t.setPending("pint_key");
    expectCliOk(await t.bind("a2", 4));
    const seen = t.host.rpcInvalidations().length;
    expect((await taskless("Other words.", path)).stderr).toBe("note: a3 open, replaces a2\n");
    expect(t.host.rpcInvalidations().slice(seen).flat()).toEqual([
      asksTag(t.captainId),
      crewTag(t.captainId),
    ]);
    expect(claims(await t.crew())).toEqual([
      { key: "blocked:pint_key", claim: { askId: "a3", step: 3 } },
    ]);
    // One request fills one step, of the question it was bound for.
    const other = [{ title: "Read this first", action: { kind: "confirm" } }, CONVEX.steps[3]];
    const file = writeDrive(t.host, t.captainId, "crew/other.json", JSON.stringify(other));
    expect((await taskless("Other words.", file)).stderr).toContain("ask bind a4 --step 2");
    expect(claims(await t.crew())).toEqual([{ key: "blocked:pint_key", claim: null }]);
    expect(await t.bindRefused("a4", 2, "--interaction", "pint_key")).toContain(
      "it already fills step 4 of",
    );
  });

  test("a request the user already submitted in bb's own form binds by id and reads sent", async () => {
    const t = await stepsHost();
    const done = t.req("pint_done");
    t.setSubmitted(done);
    // bb lists pending requests only; the submitted one shows in its lifecycle events,
    // whose payload bb trims to its title.
    const lifecycle = (r: ReturnType<typeof secretRequest>, createdAt: number) => ({
      type: "system/interaction/lifecycle",
      createdAt,
      data: { interaction: { ...r, payload: { kind: "plugin", title: r.payload.title } } },
    });
    t.host.events.set(t.captainId, [lifecycle(done, 2_000), lifecycle(submitted(done), 3_000)]);
    // bb secret request prints no id, so a plain bind names the submitted one to pass.
    const plain = await t.bindRefused("a1", 4);
    expect(plain).toContain("the user already submitted pint_done");
    expect(plain).toContain("bind it with --interaction pint_done");
    const bound = expectCliOk(await t.bind("a1", 4, "--interaction", "pint_done"));
    for (const part of ["step 4 → pint_done", `goes to Local Mac · ${ENV}`, "already submitted"])
      expect(bound.stdout).toContain(part);
    expect((await t.firstProgress())?.outcomes[3]).toEqual({ kind: "sent" });
    // Submitted alone is not enough: the variable and file must still be this step's.
    await t.openAsk("Set up Convex again", TASK);
    t.host.interactions.set(t.captainId, [
      submitted(done),
      submitted(t.req("pint_other", ["CONVEX_URL"])),
      submitted(t.req("pint_elsewhere", [KEY], "/repo/app/.env")),
    ]);
    for (const [id, reason] of [
      ["pint_done", "it already fills step 4 of a1"],
      ["pint_other", "pint_other does not fit"],
      ["pint_elsewhere", "pint_elsewhere does not fit"],
    ] as const)
      expect(await t.bindRefused("a2", 4, "--interaction", id)).toContain(reason);
    // The auto-pick still takes pending requests only.
    expect(await t.bindRefused("a2", 4)).toContain("has no pending secret request that fits");
  });

  test("a slow status read says checking and holds no other row back", async () => {
    const t = await stepsHost({ idle: true });
    t.setPending("pint_slow");
    await t.bind("a1", 4);
    // The request leaves the list, so the read goes by id, and bb never answers it.
    t.setPending("pint_other", ["OTHER_KEY"]);
    t.host.interactionGetHold.gate = new Promise(() => {});
    const started = Date.now();
    const data = await t.crew();
    expect(Date.now() - started).toBeLessThan(SECRET_STEP_READ_MS + 1_500);
    expect(statuses(data)).toEqual(["checking"]);
    expect(claims(data)).toEqual([{ key: "blocked:pint_other", claim: null }]);
    t.host.interactionGetHold.gate = null;
  });

  test("a crew thread whose interaction list hangs holds no other row back", async () => {
    const t = await stepsHost({ idle: true });
    t.setPending("pint_ready", ["OTHER_KEY"]);
    const crewId = await t.crewOn(TASK);
    t.host.interactionListHolds.set(crewId, new Promise(() => {}));
    const started = Date.now();
    const data = await t.crew();
    expect(Date.now() - started).toBeLessThan(INTERACTIONS_READ_MS + 1_500);
    // The ready row goes out on time; the hung thread reads as unreadable beside it.
    expect(claims(data)).toContainEqual({ key: "blocked:pint_ready", claim: null });
    expect(JSON.stringify(data.items)).toContain("unreadable");
    t.host.interactionListHolds.clear();
  });

  test("a status read that lands late never undoes a move another device made meanwhile", async () => {
    const t = await stepsHost();
    const request = t.setPending("pint_race");
    await t.bind("a1", 4);
    await t.mark(0, 2, { kind: "chose", option: "US" });
    // Device A's crew read waits on bb while device B changes its choice.
    const gate = deferred();
    t.host.interactionGetHold.gate = gate.promise;
    t.setSubmitted(request);
    const reading = t.crew();
    await vi.waitFor(() => expect(t.host.interactionGetHold.waiting).toBe(1));
    await t.mark(0, 2, { kind: "chose", option: "EU" });
    t.host.interactionGetHold.gate = null;
    gate.resolve();
    expect(statuses(await reading)).toEqual(["sent"]);
    expect((await t.firstProgress())?.outcomes).toEqual([
      null,
      null,
      { kind: "chose", option: "EU" },
      { kind: "sent" },
    ]);
  });
});

describe("the secret-step queries", () => {
  test("search the open-steps partial index, never scan answered asks", async () => {
    const { host } = await stepsHost({ open: false });
    for (const sql of [OPEN_SECRET_STEP_ASKS_SQL, HAS_OPEN_SECRET_STEP_SQL])
      expectUsesIndex(host, sql, ["thr_x"], "asks_open_steps", /^SCAN asks\b|TEMP B-TREE/mu);
  });
});

describe("answering a steps ask", () => {
  test("refuses direct resolve while unfinished, then retries an undelivered finished answer by ask id", async () => {
    const t = await stepsHost();
    await expect(t.rpc("resolveAsk", { askId: "a1", answer: "Done" })).rejects.toThrow(
      "a1 is a steps ask",
    );
    await t.mark(1, 0, { kind: "opened" });
    const text = expectRefused(await t.as(["ask", "resolve", "a1", "--answer", "Done"]));
    for (const part of [
      "a1 is a steps ask with 3 steps not done",
      "2. Create a project named game-studio (confirm): not done",
      "4. Paste the deploy key (secret): not done",
    ])
      expect(text).toContain(part);
    expect(text).not.toContain("1. Sign in");
    expect((await t.as(["ask", "show", "a1"])).stdout).not.toContain("answered");

    await t.mark(2, 1, { kind: "done" });
    await t.mark(3, 2, { kind: "chose", option: "EU" });
    const request = t.setPending("pint_key");
    await t.bind("a1", 4);
    t.setSubmitted(request);
    await t.crew();
    t.host.sendFails.add(t.captainId);
    expect(await t.finish()).toMatchObject({ state: "undelivered" });
    t.host.sendFails.delete(t.captainId);
    // The banner's Retry sends the recorded answer by id; the steps gate lets it through.
    expect(await t.rpc("resolveAsk", { askId: "a1" })).toEqual({ state: "answered", warnings: [] });
    expect(t.host.sent.at(-1)?.text).toContain(FINISHED_LINE);
  });
});

describe("where a steps file comes from", () => {
  test("drive:<path> loads or refuses escapes/missing files, and spaced dotenv paths are shell-quoted", async () => {
    const t = await stepsHost({ open: false });
    writeDrive(t.host, t.captainId, `crew/${TASK}-steps.json`, JSON.stringify(CONVEX));
    const load = (file: string, title = "Set up Convex") => t.openAsk(title, TASK, "d", file);
    expectCliOk(await load(`drive:crew/${TASK}-steps.json`));
    expect(expectRefused(await load("drive:../../etc/passwd"))).toContain("cannot leave the Drive");
    expect(out(await load("drive:crew/none.json"))).toContain("crew/none.json is not in the Drive");

    const steps = structuredClone(CONVEX);
    (steps.steps[3] as { action: { env: string } }).action.env = "My Project/.env";
    const spaced = writeDrive(t.host, t.captainId, "crew/spaced.json", JSON.stringify(steps));
    expect((await load(spaced, "Set up spaced")).stderr).toContain(
      "--write-env 'My Project/.env' --purpose",
    );
    expect(shellWord("it's here/.env")).toBe(`'it'\\''s here/.env'`);
    expect(shellWord(".env.local")).toBe(".env.local");
  });
});
