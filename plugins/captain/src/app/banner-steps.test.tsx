// @vitest-environment jsdom
import { act, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { AskItem, BlockedItem, QueueItem } from "../contract/queue.ts";
import type { SecretStepState, Step, StepProgress } from "../contract/steps.ts";
import { RECHECK_MS } from "./banner-steps.tsx";
import * as A from "../../test/app-fixtures.ts";

const U = A.ui;
const { banner } = await A.loadCaptainSlots();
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
function render(item: AskItem, crew: QueueItem[] = [], secretSteps: SecretStepState[] = []) {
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
/** Select the steps ask's tab once the queue has rendered it. */
const openAskCard = (slot: Slot) =>
  fireEvent.click(slot.getByRole("button", { name: "Next item" }));

async function fillAndSend(slot: Slot, focusSend = false) {
  U.change(await slot.findByLabelText(SECRET), VALUE);
  const send = U.btn(slot, /Send to secret request/u);
  if (focusSend) act(() => send.focus());
  act(() => send.click());
}

test("one step at a time: Next unlocks once done, Done focuses Next, and Back returns", async () => {
  const opened = vi.spyOn(window, "open").mockReturnValue({ opener: window } as unknown as Window);
  const { slot, inputsOf } = render(stepsAsk());
  await slot.findByText("Step 1 of 4");
  expect(slot.getByText("Sign in to the Convex dashboard")).toBeDefined();
  expect(slot.queryByText("Create a project named game-studio")).toBeNull();
  const next = U.btn(slot, /Next/u);
  expect([next.disabled, U.btn(slot, /Back/u).disabled]).toEqual([true, true]);

  U.clickBtn(slot, /Open dashboard/u);
  await U.rpcInputs(inputsOf, "moveSteps", move(0, 0, { kind: "opened" }));
  expect(opened).toHaveBeenCalledWith("https://dashboard.example.dev/login", "_blank");
  await waitFor(() => expect(next.disabled).toBe(false));
  fireEvent.click(next);
  await slot.findByText("Step 2 of 4");
  expect(slot.getByText("Create a project named game-studio")).toBeDefined();
  expect(slot.container.querySelector("[data-step-direction]")?.className).toContain(
    "starting:translate-x-2",
  );
  // Focus moves to the new step's title, so a screen reader hears it.
  await waitFor(() =>
    expect(document.activeElement?.textContent).toBe("Create a project named game-studio"),
  );

  // Done moves focus on to Next, so the keyboard never drops to the page.
  const done = U.btn(slot, "Done");
  act(() => done.focus());
  fireEvent.click(done);
  await U.waitFocused(U.btn(slot, /Next/u));
  expect((document.activeElement as HTMLButtonElement).disabled).toBe(false);

  U.clickBtn(slot, /Back/u);
  await slot.findByText("Step 1 of 4");
  expect(slot.getByText("Opened")).toBeDefined();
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
  expect(U.btn(slot, /Next/u).disabled).toBe(true);
  U.clickBtn(slot, "Done");
  await U.rpcInputs(inputsOf, "moveSteps", move(0, 0, { kind: "done" }));
  if (!bbBrowser) await slot.findByText("Done");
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
  await resumed.findByText("Step 3 of 4");
  expect(resumed.getByText("Pick the deployment region")).toBeDefined();
  expect(U.attr(U.btn(resumed, "EU"), "aria-pressed")).toBe("false");
  A.cleanupBannerTest();

  const { slot } = render(stepsAsk());
  await U.clickFound(slot, "Already done");
  await slot.findByText("Done");
  expect(slot.queryByText("Opened")).toBeNull();
});

test("the secret box shows destination, hands value only to bound request, and Finish answers once sent", async () => {
  const { slot, calls, responds, inputsOf } = renderSent();
  await slot.findByText("Step 4 of 4");
  const finish = U.btn(slot, /Finish/u);
  expect(finish.disabled).toBe(true);
  const box = (await slot.findByLabelText(SECRET)) as HTMLInputElement;
  expect(box.type).toBe("password");
  expect(slot.container.querySelector("[data-captain-secret-destination]")?.textContent).toBe(
    "Goes to Dev PC · /home/u/game-studio/.env.local. Captain never sees it.",
  );
  // The request's own row is folded into the step: no second card for it.
  expect(slot.queryByRole("button", { name: "Previous item" })).toBeNull();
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
  await waitFor(() => expect(finish.disabled).toBe(false));
  fireEvent.click(finish);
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
  expect(U.btn(handed.slot, /Finish/u).disabled).toBe(true);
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
  const actions = form?.querySelector("[data-captain-secret-actions]");
  // Retry sits beside Send in one row, two columns on a phone: checking adds no line.
  expect(U.btn(slot, "Retry").parentElement).toBe(actions);
  expect(actions?.className).toContain("max-sm:grid-cols-[minmax(0,1fr)_auto]");
  expect(actions?.className).not.toContain("max-sm:grid-cols-1");
  server.secretSteps = [state("pending")];
  U.clickBtn(slot, "Retry");
  await waitEnabled(slot, RECHECK_MS[0] - 500);
  // The very same nodes, now enabled: nothing was swapped in or out.
  expect(slot.container.querySelector("[data-captain-secret-step]")).toBe(form);
  expect(form?.querySelector("[data-captain-secret-actions]")).toBe(actions);
  expect(actions?.children).toHaveLength(1);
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
  U.clickBtn(slot, /Send to secret request/u);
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
  await slot.findByRole("button", { name: "Next item" });
  // The request row sorts ahead of an access ask: pick the ask.
  openAskCard(slot);
  expect(slot.getByText(/\d \/ 2/u)).toBeDefined();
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

test("remote progress after Next never replays the local transition", async () => {
  const { slot, server } = render(stepsAsk({ at: 0, outcomes: DONE_THREE }));
  await slot.findByText("Step 1 of 4");
  const stepClasses = () => slot.container.querySelector("[data-step-direction]")!.className;
  U.clickBtn(slot, /Next/u);
  await slot.findByText("Step 2 of 4");
  expect(stepClasses()).toContain("starting:translate-x-2");
  await act(() => slot.experimental_invalidateRpc(null));
  await U.settle(80);
  for (const at of [2, 1]) {
    server.progress = { ...server.progress, at };
    await act(() => slot.experimental_invalidateRpc(null));
    await slot.findByText(`Step ${at + 1} of 4`);
    expect(stepClasses()).not.toContain("starting:");
  }
});
