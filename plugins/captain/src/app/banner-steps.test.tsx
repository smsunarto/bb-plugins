// @vitest-environment jsdom
import { act, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { AskItem, BlockedItem, QueueItem } from "../contract/queue.ts";
import type { SecretStepState, Step, StepProgress } from "../contract/steps.ts";
import { RECHECK_MS } from "./banner-steps.tsx";
import {
  cleanupBannerTest,
  loadCaptainSlots,
  makeAsk,
  makeBlocked,
  renderCaptainBanner,
} from "../../test/app-fixtures.ts";

const { banner } = await loadCaptainSlots();
afterEach(() => {
  cleanupBannerTest();
  vi.restoreAllMocks();
});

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
  makeAsk({
    id: "a7",
    askKind: "access",
    text: "Set up the Convex team, project and deploy key",
    detail: "GAMESTUDIO-37 needs a Convex project before it can deploy.",
    options: [],
    task: "GAMESTUDIO-37",
    since: NOW - 60_000,
    steps,
    ...(progress === undefined ? {} : { stepProgress: progress }),
  });

const secretRequest: BlockedItem = makeBlocked({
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
  const { slot, calls, of, inputsOf } = renderCaptainBanner(banner, {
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
const btn = (slot: Slot, name: string | RegExp) =>
  slot.getByRole("button", { name }) as HTMLButtonElement;
const clickBtn = (slot: Slot, name: string | RegExp) => act(() => btn(slot, name).click());
const clickFound = async (slot: Slot, name: string | RegExp) => {
  const target = await slot.findByRole("button", { name });
  act(() => target.click());
};
const secretInput = (slot: Slot) => slot.getByLabelText(SECRET) as HTMLInputElement;
const waitEnabled = (slot: Slot, timeout?: number) =>
  waitFor(() => expect(secretInput(slot).disabled).toBe(false), timeout ? { timeout } : undefined);
const move = (at: number, index: number, outcome: Record<string, unknown>) => [
  { askId: "a7", at, mark: { index, outcome } },
];
/** Select the steps ask's tab once the queue has rendered it. */
const openAskTab = (slot: Slot) =>
  act(() => slot.getByRole("tab", { name: /Set up the Convex/u }).click());

async function fillAndSend(slot: Slot, focusSend = false) {
  fireEvent.change(await slot.findByLabelText(SECRET), { target: { value: VALUE } });
  const send = btn(slot, /Send to secret request/u);
  if (focusSend) act(() => send.focus());
  act(() => send.click());
}

test("one step at a time: Next unlocks once the step is done, and Back returns", async () => {
  const opened = vi.spyOn(window, "open").mockReturnValue({ opener: window } as unknown as Window);
  const { slot, inputsOf } = render(stepsAsk());
  await slot.findByText("Step 1 of 4");
  expect(slot.getByText("Sign in to the Convex dashboard")).toBeDefined();
  expect(slot.queryByText("Create a project named game-studio")).toBeNull();
  const next = btn(slot, /Next/u);
  expect(next.disabled).toBe(true);
  expect(btn(slot, /Back/u).disabled).toBe(true);

  clickBtn(slot, /Open dashboard/u);
  await waitFor(() => expect(inputsOf("moveSteps")).toEqual(move(0, 0, { kind: "opened" })));
  expect(opened).toHaveBeenCalledWith("https://dashboard.example.dev/login", "_blank");
  await waitFor(() => expect(next.disabled).toBe(false));
  act(() => next.click());
  await slot.findByText("Step 2 of 4");
  expect(slot.getByText("Create a project named game-studio")).toBeDefined();
  // Focus moves to the new step's title, so a screen reader hears it.
  await waitFor(() =>
    expect(document.activeElement?.textContent).toBe("Create a project named game-studio"),
  );

  clickBtn(slot, /Back/u);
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
  await clickFound(slot, /Open dashboard/u);
  await slot.findByText(notice);
  if (bbBrowser) {
    expect(opened).not.toHaveBeenCalled();
  } else {
    const link = slot.getByRole("link", {
      name: "Open dashboard.example.dev",
    }) as HTMLAnchorElement;
    expect(link.href).toBe("https://dashboard.example.dev/login");
    expect(link.rel).toBe("noopener noreferrer");
  }
  expect(inputsOf("moveSteps")).toEqual([]);
  expect(btn(slot, /Next/u).disabled).toBe(true);
  clickBtn(slot, "Done");
  await waitFor(() => expect(inputsOf("moveSteps")).toEqual(move(0, 0, { kind: "done" })));
  if (!bbBrowser) await slot.findByText("Done");
});

test("after Send, focus the user moved elsewhere stays there when the step reads sent", async () => {
  const { slot, server } = renderSecret("pending");
  const elsewhere = document.createElement("textarea");
  document.body.append(elsewhere);
  server.onRespond = () => {
    // The user goes on typing in the composer before the server reads the request.
    elsewhere.focus();
    readsSent(server);
  };
  await fillAndSend(slot, true);
  await slot.findByText(SENT_LINE);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(document.activeElement).toBe(elsewhere);
  elsewhere.remove();
});

test("a reload resumes at the step the server saved", async () => {
  const { slot } = render(
    stepsAsk({ at: 2, outcomes: [{ kind: "opened" }, { kind: "done" }, null, null] }),
  );
  await slot.findByText("Step 3 of 4");
  expect(slot.getByText("Pick the deployment region")).toBeDefined();
  expect(btn(slot, "EU").getAttribute("aria-pressed")).toBe("false");
});

test("the last step's Finish answers the ask once the server reads the secret sent", async () => {
  const { slot, inputsOf } = renderSent();
  await slot.findByText("Step 4 of 4");
  const finish = btn(slot, /Finish/u);
  expect(finish.disabled).toBe(true);
  await fillAndSend(slot);
  await slot.findByText(SENT_LINE);
  await waitFor(() => expect(finish.disabled).toBe(false));
  act(() => finish.click());
  await waitFor(() => expect(inputsOf("finishSteps")).toEqual([{ askId: "a7" }]));
});

test("the secret box hands the value to its bound request only, never to Captain", async () => {
  const { slot, calls, responds, inputsOf } = renderSent();
  const box = (await slot.findByLabelText(SECRET)) as HTMLInputElement;
  expect(box.type).toBe("password");
  // The request's own row is folded into the step: no second tab for it.
  expect(slot.queryByRole("tab")).toBeNull();
  // Typing shortcut letters in the box neither defers nor answers.
  act(() => box.focus());
  expect(document.activeElement).toBe(box);
  for (const key of ["l", "s", "o", "1"]) fireEvent.keyDown(box, { key });
  await fillAndSend(slot);
  await waitFor(() =>
    expect(responds).toEqual([
      { threadId: "thr_crew", interactionId: "pint_key", value: { values: { [SECRET]: VALUE } } },
    ]),
  );
  await slot.findByText(SENT_LINE);
  // The banner saves nothing for a secret step: the server read it sent.
  expect(inputsOf("moveSteps")).toEqual([]);
  expect(btn(slot, /Finish/u)).toBeDefined();
  expect(inputsOf("defer")).toEqual([]);
  expect(JSON.stringify(calls)).not.toContain(VALUE);
  expect(slot.container.innerHTML).not.toContain(VALUE);
});

test("after the hand-off the step says checking until the server reads it, never sent on its own", async () => {
  const { slot, responds } = renderSecret("pending");
  await fillAndSend(slot);
  await slot.findByText(CHECKING);
  expect(responds).toHaveLength(1);
  expect(slot.queryByText(SENT_LINE)).toBeNull();
  // The box stays, emptied and disabled, until the server reads the request.
  const after = secretInput(slot);
  expect(after.value).toBe("");
  expect(after.disabled).toBe(true);
  expect(btn(slot, /Finish/u).disabled).toBe(true);
});

test("a bound step the server has not read yet says checking, with the box disabled", async () => {
  const { slot } = render(stepsAsk(boundAt(3)), [secretRequest]);
  await slot.findByText(CHECKING);
  expect(secretInput(slot).disabled).toBe(true);
  expect(btn(slot, "Retry")).toBeDefined();
});

test("the secret step shows the bound request's host and whole path before the user types", async () => {
  const { slot } = renderSecret("pending");
  await slot.findByLabelText(SECRET);
  expect(slot.container.querySelector("[data-captain-secret-destination]")?.textContent).toBe(
    "Goes to Dev PC · /home/u/game-studio/.env.local. Captain never sees it.",
  );
});

test("a status still checking is read again on its own, and the box opens once it reads pending", async () => {
  const { slot, server, of } = renderSecret("checking");
  await slot.findByText(CHECKING);
  const reads = of("crew").length;
  server.secretSteps = [state("pending")];
  // The first recheck comes after RECHECK_MS[0], with no click.
  await waitEnabled(slot, RECHECK_MS[0] + 2_000);
  expect(of("crew").length).toBeGreaterThan(reads);
  expect(slot.queryByText(CHECKING)).toBeNull();
}, 10_000);

test("Retry reads a checking status again at once", async () => {
  const { slot, server } = renderSecret("checking");
  await slot.findByRole("button", { name: "Retry" });
  server.secretSteps = [state("pending")];
  clickBtn(slot, "Retry");
  await waitEnabled(slot, RECHECK_MS[0] - 500);
});

test("checking keeps the same form in place, so Back and Finish do not move", async () => {
  const { slot, server } = renderSecret("checking");
  await slot.findByText(CHECKING);
  const form = slot.container.querySelector("[data-captain-secret-step]");
  const actions = form?.querySelector("[data-captain-secret-actions]");
  // Retry sits beside Send in one row, two columns on a phone: checking adds no line.
  expect(btn(slot, "Retry").parentElement).toBe(actions);
  expect(actions?.className).toContain("max-sm:grid-cols-[minmax(0,1fr)_auto]");
  expect(actions?.className).not.toContain("max-sm:grid-cols-1");
  server.secretSteps = [state("pending")];
  clickBtn(slot, "Retry");
  await waitEnabled(slot);
  // The very same nodes, now enabled: nothing was swapped in or out.
  expect(slot.container.querySelector("[data-captain-secret-step]")).toBe(form);
  expect(form?.querySelector("[data-captain-secret-actions]")).toBe(actions);
  expect(actions?.children).toHaveLength(1);
});

test("after Send, focus moves to Finish once the box is gone, though the browser dropped it", async () => {
  const { slot, server } = renderSecret("pending");
  server.onRespond = () => {
    // Chrome drops focus to the page once the pressed Send goes disabled; jsdom does not.
    (document.activeElement as HTMLElement | null)?.blur();
    readsSent(server);
  };
  await fillAndSend(slot, true);
  await slot.findByText(SENT_LINE);
  await waitFor(() => expect(document.activeElement).toBe(btn(slot, /Finish/u)));
});

test("a request submitted through bb's own form reads sent, with no second hand-off", async () => {
  const { slot, responds } = renderSecret("sent", DONE_THREE, []);
  await slot.findByText(SENT_LINE);
  expect(slot.queryByLabelText(SECRET)).toBeNull();
  expect(responds).toEqual([]);
});

test.each([
  [
    "a cancelled request says so, and the step waits for a new binding",
    {
      at: 3,
      outcomes: EMPTY_OUTCOMES,
      bindings: [null, null, null, { ...BINDING, cancelled: true }],
    },
    /Request cancelled\. Captain or the task's crew runs a new bb secret request/u,
  ],
  [
    "with no request bound, the secret step waits and says why",
    { at: 3, outcomes: EMPTY_OUTCOMES },
    /Waiting for the request\. Captain or the task's crew runs bb secret request/u,
  ],
] as [string, StepProgress, RegExp][])("%s", async (_name, progress, expected) => {
  const { slot } = render(stepsAsk(progress));
  await slot.findByText(expected);
  expect(slot.queryByLabelText(SECRET)).toBeNull();
});

test("a new binding starts with an empty box: text typed for the old request is gone", async () => {
  const { slot, server } = renderSecret("pending", EMPTY_OUTCOMES);
  fireEvent.change(await slot.findByLabelText(SECRET), {
    target: { value: "typed-for-the-old-one" },
  });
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

test("a bad value is refused before it spends the request", async () => {
  const { slot, responds } = renderSecret("pending", EMPTY_OUTCOMES);
  await slot.findByLabelText(SECRET);
  clickBtn(slot, /Send to secret request/u);
  await slot.findByText(/Enter a value/u);
  expect(responds).toEqual([]);
});

test("Done moves focus on to Next, so the keyboard never drops to the page", async () => {
  const { slot } = render(stepsAsk({ at: 1, outcomes: [{ kind: "opened" }, null, null, null] }));
  const done = await slot.findByRole("button", { name: "Done" });
  act(() => done.focus());
  act(() => done.click());
  await waitFor(() => expect(document.activeElement).toBe(btn(slot, /Next/u)));
  expect((document.activeElement as HTMLButtonElement).disabled).toBe(false);
});

test("a pending request nobody bound is never filled: the step waits and its row stays", async () => {
  // Same variable and file, but no bind named it, so nothing guesses it is this step's.
  const { slot, responds } = render(stepsAsk({ at: 3, outcomes: EMPTY_OUTCOMES }), [otherRequest]);
  await slot.findAllByRole("tab");
  // The request row sorts ahead of an access ask: pick the ask's tab.
  openAskTab(slot);
  await slot.findByText(/Waiting for the request/u);
  expect(slot.queryByLabelText(SECRET)).toBeNull();
  expect(slot.getAllByRole("tab")).toHaveLength(2);
  expect(responds).toEqual([]);
});

test("the step fills only the request bound to it, beside another pending one", async () => {
  const { slot, responds } = renderSecret("pending", EMPTY_OUTCOMES, [otherRequest, secretRequest]);
  await slot.findAllByRole("tab");
  openAskTab(slot);
  expect(slot.getAllByRole("tab")).toHaveLength(2);
  await fillAndSend(slot);
  await waitFor(() =>
    expect(responds).toEqual([expect.objectContaining({ interactionId: "pint_key" })]),
  );
});

test("Already done reads Done, not Opened", async () => {
  const { slot } = render(stepsAsk());
  await clickFound(slot, "Already done");
  await slot.findByText("Done");
  expect(slot.queryByText("Opened")).toBeNull();
});
