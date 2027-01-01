// @vitest-environment jsdom
import { act, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { AskItem, BlockedItem, QueueItem } from "../core/queue.ts";
import type { SecretStepState, Step, StepProgress } from "../core/steps.ts";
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

const SENT_LINE = `Handed ${SECRET} to its secret request. The agent that ran the request confirms the write to .env.local.`;
const secretInput = (slot: Slot) => U.field(slot, SECRET) as HTMLInputElement;
const move = (at: number, index: number, outcome: Record<string, unknown>) => [
  { askId: "a7", at, mark: { index, outcome } },
];
/** Each step's state in order, as the list draws it. */
const states = () =>
  [...document.querySelectorAll("[data-captain-steps] li")].map((step) =>
    U.attr(step, "data-step"),
  );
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

const LOST = { state: "undelivered", warnings: ["Couldn’t reach the Captain; it retries"] };

test("an answer that did not reach the Captain says so as well", async () => {
  const { slot } = A.renderCaptainBanner(banner, {
    asks: () => [A.makeAsk()],
    rpc: { resolveAsk: () => LOST },
  });
  await U.clickFound(slot, /^Redis/u);
  await slot.findByText(LOST.warnings[0]!);
});
