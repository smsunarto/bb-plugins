// @vitest-environment jsdom
import { act, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { AskItem, BlockedItem, QueueItem } from "../contract/queue.ts";
import type { SecretStepState, Step, StepProgress } from "../contract/steps.ts";
import { RECHECK_MS } from "./banner-steps.tsx";
import * as A from "../../test/app-fixtures.ts";

const U = A.ui;
const { banner, overview } = await A.loadCaptainSlots();
afterEach(() => (A.cleanupBannerTest(), vi.restoreAllMocks()));

const NOW = Date.now();
const SECRET = "CONVEX_DEPLOY_KEY";
/** What the user types into the secret box; it must reach only the secret request. */
const VALUE = "cvx-deploy-SENTINEL-9f3a71";

const STEPS: Step[] = [
  {
    title: "Sign in to the Convex dashboard",
    body: "Use the team account.",
    action: { kind: "link", url: "https://dashboard.example.dev/login", label: "Open dashboard" },
  },
  { title: "Create a project named game-studio", action: { kind: "confirm" } },
  { title: "Pick the deployment region", action: { kind: "choice", options: ["EU", "US"] } },
  { title: "Paste the deploy key", action: { kind: "secret", name: SECRET, env: ".env.local" } },
];

const stepsAsk = (progress?: StepProgress, steps: Step[] = STEPS): AskItem =>
  A.makeAsk({
    id: "a7",
    askKind: "access",
    text: "Set up the Convex team, project and deploy key",
    detail: "GAMESTUDIO-37 needs a Convex project before it can deploy.",
    options: [],
    task: "GAMESTUDIO-37",
    since: NOW - 60_000,
    steps,
    ...(progress !== undefined && { stepProgress: progress }),
  });

const secretRequest: BlockedItem = A.makeBlocked({
  key: "blocked:pint_key",
  title: `Secrets for ${SECRET}`,
  interactionKind: "plugin",
  secret: { names: [SECRET], purpose: "Deploy GAMESTUDIO-37", path: "/repo/.env.local", count: 1 },
  // Bound to step 4 of a7, so the crew read folds it into the step.
  claim: { askId: "a7", step: 3 },
  task: "GAMESTUDIO-37",
  since: NOW - 30_000,
});
const otherRequest: BlockedItem = {
  ...secretRequest,
  key: "blocked:pint_other",
  threadId: "thr_other",
  task: "GAMESTUDIO-40",
  claim: null,
};

type MoveInput = { at: number; mark?: { index: number; outcome: { kind: string } } };
/** Step 4 of a7 bound on the server to `pint_key` in the crew thread. */
const BINDING = {
  threadId: "thr_crew",
  interaction: "pint_key",
  host: "Dev PC",
  path: "/home/u/game-studio/.env.local",
};
const EMPTY_OUTCOMES: StepProgress["outcomes"] = [null, null, null, null];
const DONE_THREE: StepProgress["outcomes"] = [
  { kind: "opened" },
  { kind: "done" },
  { kind: "chose", option: "EU" },
  null,
];
const boundAt = (at: number, outcomes: StepProgress["outcomes"] = EMPTY_OUTCOMES) =>
  ({ at, outcomes, bindings: [null, null, null, BINDING] }) satisfies StepProgress;
const state = (status: SecretStepState["status"], interaction = "pint_key"): SecretStepState => ({
  askId: "a7",
  step: 3,
  threadId: "thr_crew",
  interaction,
  status,
});

/**
 * The banner over a fake server. `server.secretSteps` is what the crew read
 * says of each bound step, and `server.progress` the ask's saved progress;
 * a test changes them as the server would, then refetches.
 */
function render(
  item: AskItem,
  crew: QueueItem[] = [],
  secretSteps: SecretStepState[] = [],
  /** Answers a move in the server's place, or refuses it. */
  onMove?: () => Promise<StepProgress>,
) {
  const responds: unknown[] = [];
  const server = {
    progress: item.stepProgress ?? { at: 0, outcomes: STEPS.map(() => null) },
    secretSteps,
    crew,
    /** What the server does once the bound request is submitted: it reads it sent. */
    onRespond: () => {},
  };
  const { slot, calls, of, inputsOf } = A.renderCaptainBanner(banner, {
    asks: () => [{ ...item, stepProgress: server.progress }],
    rpc: {
      crew: () => ({ items: server.crew, secretSteps: server.secretSteps }),
      moveSteps: async (input: MoveInput) => {
        if (onMove !== undefined) return { progress: await onMove() };
        const outcomes = [...server.progress.outcomes];
        if (input.mark) outcomes[input.mark.index] = input.mark.outcome as never;
        server.progress = { ...server.progress, at: input.at, outcomes };
        return { progress: server.progress };
      },
      finishSteps: () => ({ state: "answered", warnings: [] }),
    },
    sdk: {
      threads: {
        interactions: {
          respond: async (args: unknown) => (responds.push(args), server.onRespond(), {}),
        },
      },
    } as never,
  });
  return { slot, calls, responds, server, of, inputsOf };
}

type Rendered = ReturnType<typeof render>;
type Slot = Rendered["slot"];

const renderSecret = (
  status: SecretStepState["status"] = "pending",
  outcomes: StepProgress["outcomes"] = DONE_THREE,
  crew: QueueItem[] = [secretRequest],
) => render(stepsAsk(boundAt(3, outcomes)), crew, [state(status)]);
const renderSent = () => {
  const res = renderSecret("pending");
  res.server.onRespond = () => readsSent(res.server);
  return res;
};

/** The server reading the bound request submitted: the step's outcome and the crew read say sent. */
function readsSent(server: Rendered["server"]) {
  const outcomes = [...server.progress.outcomes];
  outcomes[3] = { kind: "sent" };
  server.progress = { ...server.progress, outcomes };
  server.secretSteps = [state("sent")];
  server.crew = [];
}

const CHECKING = "Checking the secret request…";
const SENT_LINE = `Handed ${SECRET} to its secret request. The agent that ran the request confirms the write to .env.local.`;
const secretInput = (slot: Slot) => U.field(slot, SECRET) as HTMLInputElement;
const waitEnabled = (slot: Slot, timeout?: number) =>
  waitFor(() => expect(secretInput(slot).disabled).toBe(false), timeout ? { timeout } : undefined);
const move = (at: number, index: number, outcome: Record<string, unknown>) => [
  { askId: "a7", at, mark: { index, outcome } },
];
/** Each step's state in order, as the list draws it. */
const states = () =>
  [...document.querySelectorAll("[data-captain-steps] li")].map((step) =>
    U.attr(step, "data-step"),
  );
const waitStates = (...expected: string[]) => waitFor(() => expect(states()).toEqual(expected));
const step = (index: number) =>
  document.querySelectorAll<HTMLElement>("[data-captain-steps] li")[index]!;
/** The open step's title has focus, so a screen reader hears it. */
const titleFocused = (index: number) => U.focused(step(index).querySelector("h3"));

async function fillAndSend(slot: Slot, focusSend = false) {
  U.change(await slot.findByLabelText(SECRET), VALUE);
  const send = U.btn(slot, "Send");
  if (focusSend) act(() => send.focus());
  act(() => send.click());
}

test("the list shows every step, and only the one under way has its body and control", async () => {
  const { slot } = render(stepsAsk());
  await slot.findByText("Use the team account.");
  expect(states()).toEqual(["now", "todo", "todo", "todo"]);
  STEPS.forEach(({ title }, index) => U.hasText(step(index), title));
  expect(U.attr(step(0), "aria-current")).toBe("step");
  expect(slot.getByRole("region", { name: "0 of 4 steps done" })).toBeDefined();
  // Nothing past it opens yet, so no step is skipped, and there is nothing to finish.
  for (const index of [1, 2, 3]) expect(step(index).querySelector("button, input")).toBeNull();
  U.noBtns(slot, "Next", "Finish");
});

test("Done and a choice move on at once, an opened page waits for Next, and a done step goes back", async () => {
  const opened = vi.spyOn(window, "open").mockReturnValue({ opener: window } as unknown as Window);
  const { slot, inputsOf } = render(stepsAsk());
  await U.clickFound(slot, /Open dashboard/u);
  expect(opened).toHaveBeenCalledWith("https://dashboard.example.dev/login", "_blank");
  // The page still has something to do on it.
  const next = await U.findBtn(slot, "Next");
  expect(states()).toEqual(["now", "todo", "todo", "todo"]);
  U.hasText(step(0), "Opened");
  fireEvent.click(next);
  expect(states()).toEqual(["done", "now", "todo", "todo"]);
  titleFocused(1);

  const done = U.btn(slot, "Done");
  act(() => done.focus());
  fireEvent.click(done);
  expect(states()).toEqual(["done", "done", "now", "todo"]);
  titleFocused(2);
  U.clickBtn(slot, "EU");
  expect(states()).toEqual(["done", "done", "done", "now"]);
  titleFocused(3);
  await U.rpcInputs(inputsOf, "moveSteps", [
    { askId: "a7", at: 0, mark: { index: 0, outcome: { kind: "opened" } } },
    { askId: "a7", at: 1 },
    { askId: "a7", at: 2, mark: { index: 1, outcome: { kind: "done" } } },
    { askId: "a7", at: 3, mark: { index: 2, outcome: { kind: "chose", option: "EU" } } },
  ]);

  U.clickBtn(slot, /Pick the deployment region/u);
  expect(states()).toEqual(["done", "done", "now", "todo"]);
  titleFocused(2);
  expect(U.attr(U.btn(slot, "EU"), "aria-pressed")).toBe("true");
  // The step left behind is the next one to do, so it can be opened again.
  U.clickBtn(slot, /Paste the deploy key/u);
  expect(states()).toEqual(["done", "done", "done", "now"]);
});

test.each([
  ["in order", [0, 1]],
  ["the newer one first", [1, 0]],
] as const)(
  "two steps finished quickly both stay done when the replies come %s",
  async (_name, order) => {
    const steps: Step[] = ["One", "Two", "Three"].map((title) => ({
      title,
      action: { kind: "confirm" },
    }));
    const replies = [A.deferred<StepProgress>(), A.deferred<StepProgress>()];
    const done = { kind: "done" } as const;
    const saved: StepProgress[] = [
      { at: 1, outcomes: [done, null, null] },
      { at: 2, outcomes: [done, done, null] },
    ];
    const { slot, inputsOf } = render(
      stepsAsk({ at: 0, outcomes: [null, null, null] }, steps),
      [],
      [],
      () => replies[inputsOf("moveSteps").length - 1]!.promise,
    );
    await U.clickFound(slot, "Done");
    U.clickBtn(slot, "Done");
    await waitFor(() => expect(inputsOf("moveSteps")).toHaveLength(2));
    expect(states()).toEqual(["done", "done", "now"]);
    for (const index of order) {
      await act(async () => (replies[index]!.resolve(saved[index]!), await U.settle()));
      expect(states()).toEqual(["done", "done", "now"]);
      titleFocused(2);
    }
  },
);

test("a step the server refuses opens again with the reason, and keeps focus", async () => {
  const { slot } = render(
    stepsAsk({ at: 1, outcomes: [{ kind: "done" }, null, null, null] }),
    [],
    [],
    () => Promise.reject(new Error("This question was already answered")),
  );
  const done = await U.findBtn(slot, "Done");
  act(() => done.focus());
  fireEvent.click(done);
  await slot.findByText("This question was already answered");
  expect(states()).toEqual(["done", "now", "todo", "todo"]);
  titleFocused(1);
  expect(U.btn(slot, "Done")).toBeDefined();
});

test.each([
  [
    "a blocked pop-up does not mark the step opened: the user opens the link and confirms",
    false,
    "Pop-up blocked.",
  ],
  [
    "a link bb opens in its own browser cannot be confirmed, so the step needs Done",
    true,
    "Opened through bb; press Done once the page is done.",
  ],
] as const)("%s", async (_name, bbBrowser, notice) => {
  const opened = vi.spyOn(window, "open").mockReturnValue(null);
  const [first, ...rest] = STEPS;
  const steps = bbBrowser
    ? [
        {
          ...first!,
          action: { ...(first!.action as { kind: "link"; url: string }), bbBrowser: true },
        },
        ...rest,
      ]
    : STEPS;
  const { slot, inputsOf } = render(stepsAsk(undefined, steps));
  await U.clickFound(slot, /Open dashboard/u);
  await slot.findByText(notice);
  if (bbBrowser) expect(opened).not.toHaveBeenCalled();
  else {
    const link = U.link(slot, "Open dashboard.example.dev") as HTMLAnchorElement;
    expect([link.href, link.rel]).toEqual([
      "https://dashboard.example.dev/login",
      "noopener noreferrer",
    ]);
  }
  expect(inputsOf("moveSteps")).toEqual([]);
  U.noBtns(slot, "Next");
  U.clickBtn(slot, "Done");
  await U.rpcInputs(inputsOf, "moveSteps", move(1, 0, { kind: "done" }));
  expect(states()).toEqual(["done", "now", "todo", "todo"]);
});

test.each([
  ["after Send, focus the user moved elsewhere stays there when the step reads sent", true],
  ["after Send, focus moves to Finish once the box is gone, though the browser dropped it", false],
] as const)("%s", async (_name, moveElsewhere) => {
  const { slot, server } = renderSecret("pending");
  const elsewhere = moveElsewhere ? document.createElement("textarea") : null;
  if (elsewhere) document.body.append(elsewhere);
  server.onRespond = () => {
    // The user goes on typing in the composer, or Chrome drops focus once pressed Send goes disabled (jsdom does not).
    if (elsewhere) elsewhere.focus();
    else (document.activeElement as HTMLElement | null)?.blur();
    readsSent(server);
  };
  await fillAndSend(slot, true);
  await slot.findByText(SENT_LINE);
  if (elsewhere) {
    await U.settle(50);
    U.focused(elsewhere);
    elsewhere.remove();
  } else {
    await U.waitFocused(U.btn(slot, /Finish/u));
  }
});

test("a reload resumes at the step the server saved; Already done reads Done, not Opened", async () => {
  const resumed = render(
    stepsAsk({ at: 2, outcomes: [{ kind: "opened" }, { kind: "done" }, null, null] }),
  ).slot;
  expect(U.attr(await U.findBtn(resumed, "EU"), "aria-pressed")).toBe("false");
  expect(states()).toEqual(["done", "done", "now", "todo"]);
  A.cleanupBannerTest();

  const { slot } = render(stepsAsk());
  await U.clickFound(slot, "Already done");
  expect(states()).toEqual(["done", "now", "todo", "todo"]);
  U.clickBtn(slot, /Sign in to the Convex dashboard/u);
  U.hasText(step(0), "Done");
  U.noText(step(0), "Opened");
});

test("the secret box shows destination, hands value only to bound request, and Finish answers once sent", async () => {
  const { slot, calls, responds, inputsOf } = renderSent();
  const box = (await slot.findByLabelText(SECRET)) as HTMLInputElement;
  expect(states()).toEqual(["done", "done", "done", "now"]);
  U.noBtns(slot, /Finish/u);
  expect(box.type).toBe("password");
  U.clickBtn(slot, "Show value");
  expect(box.type).toBe("text");
  U.clickBtn(slot, "Hide value");
  expect(box.type).toBe("password");
  expect(slot.container.querySelector("[data-captain-secret-destination]")?.textContent).toBe(
    `${SECRET} goes to Dev PC · /home/u/game-studio/.env.local. Captain never sees it.`,
  );
  // The request is folded into the step: it has no row of its own.
  expect(document.querySelectorAll("[data-captain-item]")).toHaveLength(1);
  // Typing shortcut letters in the box neither defers nor answers.
  act(() => box.focus());
  U.focused(box);
  for (const k of ["l", "s", "o", "1"]) U.key(box, k);
  await fillAndSend(slot);
  await waitFor(() =>
    expect(responds).toEqual([
      { threadId: "thr_crew", interactionId: "pint_key", value: { values: { [SECRET]: VALUE } } },
    ]),
  );
  await slot.findByText(SENT_LINE);
  // The banner saves nothing for a secret step: the server read it sent.
  expect(inputsOf("moveSteps")).toEqual([]);
  expect(inputsOf("defer")).toEqual([]);
  expect(JSON.stringify(calls)).not.toContain(VALUE);
  expect(slot.container.innerHTML).not.toContain(VALUE);
  await U.clickFound(slot, "Finish");
  await U.rpcInputs(inputsOf, "finishSteps", [{ askId: "a7" }]);
});

test("after hand-off and while unread, the step says checking with box disabled and Retry", async () => {
  const handed = renderSecret("pending");
  await fillAndSend(handed.slot);
  await handed.slot.findByText(CHECKING);
  expect(handed.responds).toHaveLength(1);
  expect(handed.slot.queryByText(SENT_LINE)).toBeNull();
  // The box stays, emptied and disabled, until the server reads the request.
  expect(secretInput(handed.slot).value).toBe("");
  expect(secretInput(handed.slot).disabled).toBe(true);
  U.noBtns(handed.slot, "Finish");
  A.cleanupBannerTest();

  const unread = render(stepsAsk(boundAt(3)), [secretRequest]).slot;
  await unread.findByText(CHECKING);
  expect(secretInput(unread).disabled).toBe(true);
  expect(U.btn(unread, "Retry")).toBeDefined();
});

test("a status still checking rechecks on its own and via Retry without swapping form nodes", async () => {
  const auto = renderSecret("checking");
  await auto.slot.findByText(CHECKING);
  const reads = auto.of("crew").length;
  auto.server.secretSteps = [state("pending")];
  // The first recheck comes after RECHECK_MS[0], with no click.
  await waitEnabled(auto.slot, RECHECK_MS[0] + 2_000);
  expect(auto.of("crew").length).toBeGreaterThan(reads);
  expect(auto.slot.queryByText(CHECKING)).toBeNull();
  A.cleanupBannerTest();

  const { slot, server } = renderSecret("checking");
  await slot.findByText(CHECKING);
  const form = slot.container.querySelector("[data-captain-secret-step]");
  const actions = form!.querySelector("[data-captain-secret-actions]")!;
  // One button, Retry or Send, beside the box: checking adds no line and moves nothing.
  const button = U.btn(slot, "Retry");
  const shape = [...actions.children];
  expect(shape.at(-1)).toBe(button);
  server.secretSteps = [state("pending")];
  fireEvent.click(button);
  await waitEnabled(slot, RECHECK_MS[0] - 500);
  expect(slot.container.querySelector("[data-captain-secret-step]")).toBe(form);
  expect([...actions.children]).toEqual(shape);
  expect(U.btn(slot, "Send")).toBe(button);
}, 10_000);

test.each([
  [
    "a request submitted through bb's own form reads sent, with no second hand-off",
    "sent",
    DONE_THREE,
    SENT_LINE,
  ],
  [
    "a cancelled request says so, and the step waits for a new binding",
    null,
    EMPTY_OUTCOMES,
    /Request cancelled\. Captain or the task's crew runs a new bb secret request/u,
  ],
  [
    "with no request bound, the secret step waits and says why",
    undefined,
    EMPTY_OUTCOMES,
    /Waiting for the request\. Captain or the task's crew runs bb secret request/u,
  ],
] as const)("%s", async (_name, mode, outcomes, expected) => {
  const { slot, responds } =
    mode === "sent"
      ? renderSecret("sent", outcomes, [])
      : render(
          stepsAsk(
            mode === null
              ? { at: 3, outcomes, bindings: [null, null, null, { ...BINDING, cancelled: true }] }
              : { at: 3, outcomes },
          ),
        );
  await slot.findByText(expected);
  expect(slot.queryByLabelText(SECRET)).toBeNull();
  if (mode === "sent") expect(responds).toEqual([]);
});

test("a new binding clears old text, and an empty value is refused before spending the request", async () => {
  const { slot, server, responds } = renderSecret("pending", EMPTY_OUTCOMES);
  await slot.findByLabelText(SECRET);
  U.clickBtn(slot, "Send");
  await slot.findByText(/Enter a value/u);
  expect(responds).toEqual([]);

  U.change(secretInput(slot), "typed-for-the-old-one");
  // The old request is cancelled and a new one bound in one refresh.
  server.progress = {
    ...server.progress,
    bindings: [null, null, null, { threadId: "thr_crew", interaction: "pint_new" }],
  };
  server.secretSteps = [state("pending", "pint_new")];
  server.crew = [{ ...secretRequest, key: "blocked:pint_new" }];
  await act(() => slot.experimental_invalidateRpc(null));
  await waitFor(() => expect(secretInput(slot).value).toBe(""));
});

test.each([
  ["a pending request nobody bound is never filled: the step waits and its row stays", false],
  ["the step fills only the request bound to it, beside another pending one", true],
] as const)("%s", async (_name, hasBound) => {
  // Same variable and file, but no bind named it, so nothing guesses it is this step's.
  const { slot, responds } = hasBound
    ? renderSecret("pending", EMPTY_OUTCOMES, [otherRequest, secretRequest])
    : render(stepsAsk({ at: 3, outcomes: EMPTY_OUTCOMES }), [otherRequest]);
  await U.findId(slot, "captain-needs-you");
  // The other request keeps its own row, ahead of the question.
  const rows = [...document.querySelectorAll("[data-captain-item]")];
  expect(rows.map((row) => U.attr(row, "data-captain-item"))).toEqual([
    "blocked:pint_other",
    "ask:a7",
  ]);
  U.toggleRow("ask:a7");
  if (!hasBound) {
    await slot.findByText(/Waiting for the request/u);
    expect(slot.queryByLabelText(SECRET)).toBeNull();
    expect(responds).toEqual([]);
  } else {
    await fillAndSend(slot);
    await waitFor(() =>
      expect(responds).toEqual([expect.objectContaining({ interactionId: "pint_key" })]),
    );
  }
});

test("a step moved on another device shows here, and leaves focus where the user has it", async () => {
  const { slot, server } = render(stepsAsk({ at: 0, outcomes: DONE_THREE }));
  await U.clickFound(slot, "Next");
  titleFocused(1);
  const elsewhere = document.body.appendChild(document.createElement("textarea"));
  act(() => elsewhere.focus());
  await act(() => slot.experimental_invalidateRpc(null));
  for (const [at, expected] of [
    [2, ["done", "done", "now", "todo"]],
    [1, ["done", "now", "done", "todo"]],
  ] as const) {
    server.progress = { ...server.progress, at };
    await act(() => slot.experimental_invalidateRpc(null));
    await waitStates(...expected);
    U.focused(elsewhere);
  }
  elsewhere.remove();
});

const ALL_DONE = stepsAsk({ at: 3, outcomes: STEPS.map(() => ({ kind: "done" })) });
const LOST = { state: "undelivered", warnings: ["Couldn’t reach the Captain; it retries"] };

test.each([
  ["reached the Captain", { state: "answered", warnings: [] }, null],
  ["did not reach the Captain", LOST, LOST.warnings[0]!],
])("Finish moves the row on to Sent when it %s", async (_, result, warning) => {
  const reply = A.deferred<unknown>();
  // The list keeps the ask unanswered until its next read, which never comes here.
  const { slot } = A.renderCaptainBanner(banner, {
    asks: () => [ALL_DONE],
    rpc: { finishSteps: () => reply.promise },
  });
  await U.clickFound(slot, "Finish");
  await waitFor(() => U.hasText(U.row(ALL_DONE.key), "Sending…"));
  reply.resolve(result);
  await waitFor(() => U.hasText(U.row(ALL_DONE.key), "Sent"));
  U.noText(U.row(ALL_DONE.key), "Sending…");
  if (warning === null) expect(slot.queryByText(LOST.warnings[0]!)).toBeNull();
  else await slot.findByText(warning);
});

test("an answer that did not reach the Captain says so as well", async () => {
  const { slot } = A.renderCaptainBanner(banner, {
    asks: () => [A.makeAsk()],
    rpc: { resolveAsk: () => LOST },
  });
  await U.clickFound(slot, /^Redis/u);
  await slot.findByText(LOST.warnings[0]!);
});

test("a refused Finish brings the steps back with the reason", async () => {
  const { slot } = A.renderCaptainBanner(banner, {
    asks: () => [ALL_DONE],
    rpc: { finishSteps: () => Promise.reject(new Error("a7 was dismissed")) },
  });
  await U.clickFound(slot, "Finish");
  await slot.findByText(/a7 was dismissed/u);
  await U.findBtn(slot, "Finish");
});

test("the Overview shows Finish's warning too", async () => {
  const tab = A.renderCaptainOverview(overview, {
    rpc: A.buildBannerRpc({ asks: [ALL_DONE], rpc: { finishSteps: () => LOST } }),
  });
  await U.clickFound(tab, new RegExp(ALL_DONE.text, "u"));
  await U.clickFound(tab, "Finish");
  await tab.findByText(LOST.warnings[0]!);
});
