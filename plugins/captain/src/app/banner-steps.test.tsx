// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { AskItem, BlockedItem, QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import type { SecretStepState, Step, StepProgress } from "../contract/steps.ts";
import { clearSessionNotes, stopFormPoll } from "./banner-actions.tsx";
import { RECHECK_MS } from "./banner-steps.tsx";
import { resetDraftCache } from "./other-drafts.ts";

const app = await loadPluginApp(() => import("./app.tsx"));
const banner = app.composerCustomizations.find((each) => each.id === "needs-you")!.banners![0]!;

afterEach(() => {
  stopFormPoll();
  cleanup();
  window.sessionStorage.clear();
  window.localStorage.clear();
  clearSessionNotes();
  resetDraftCache();
});

const CAPTAIN = "thr_captain";
const NOW = Date.now();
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
  {
    title: "Paste the deploy key",
    action: { kind: "secret", name: "CONVEX_DEPLOY_KEY", env: ".env.local" },
  },
];

const stepsAsk = (progress?: StepProgress): AskItem => ({
  kind: "ask",
  key: "ask:a7",
  id: "a7",
  askKind: "access",
  text: "Set up the Convex team, project and deploy key",
  detail: "GAMESTUDIO-37 needs a Convex project before it can deploy.",
  options: [],
  task: "GAMESTUDIO-37",
  since: NOW - 60_000,
  answer: null,
  steps: STEPS,
  ...(progress === undefined ? {} : { stepProgress: progress }),
  snoozedUntil: null,
  skipOrder: null,
});

const secretRequest: BlockedItem = {
  kind: "blocked",
  key: "blocked:pint_key",
  threadId: "thr_crew",
  title: "Secrets for CONVEX_DEPLOY_KEY",
  interactionKind: "plugin",
  secret: {
    names: ["CONVEX_DEPLOY_KEY"],
    purpose: "Deploy GAMESTUDIO-37",
    path: "/repo/.env.local",
    count: 1,
  },
  // Bound to step 4 of a7, so the crew read folds it into the step.
  claim: { askId: "a7", step: 3 },
  task: "GAMESTUDIO-37",
  role: "Implement",
  since: NOW - 30_000,
  snoozedUntil: null,
  skipOrder: null,
};

type MoveInput = { at: number; mark?: { index: number; outcome: { kind: string } } };

/** Step 4 of a7 bound on the server to `pint_key` in the crew thread. */
const BINDING = {
  threadId: "thr_crew",
  interaction: "pint_key",
  host: "Dev PC",
  path: "/home/u/game-studio/.env.local",
};
const boundAt = (at: number, outcomes: StepProgress["outcomes"] = [null, null, null, null]) =>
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
  options: { secretSteps?: SecretStepState[]; moveFails?: (input: MoveInput) => boolean } = {},
) {
  const calls: { method: string; input: unknown }[] = [];
  const responds: unknown[] = [];
  const server = {
    progress: item.stepProgress ?? { at: 0, outcomes: STEPS.map(() => null) },
    secretSteps: options.secretSteps ?? ([] as SecretStepState[]),
    crew,
    /** What the server does once the bound request is submitted: it reads it sent. */
    onRespond: () => {},
  };
  const log =
    <T,>(method: string, result: (input: never) => T) =>
    (input: never) => {
      calls.push({ method, input });
      return result(input);
    };
  const slot = renderSlot(banner as never, {} as never, {
    experimental_rpcContract: captainContract,
    composer: { scope: { kind: "thread", threadId: CAPTAIN } },
    experimental_panel: { openTab: () => true },
    openUrl: () => true,
    rpc: {
      captains: log("captains", () => ({ ids: [CAPTAIN] })),
      asks: log("asks", () => ({ items: [{ ...item, stepProgress: server.progress }] })),
      crew: log("crew", () => ({ items: server.crew, secretSteps: server.secretSteps })),
      notes: log("notes", () => ({ items: [] })),
      activeTasks: log("activeTasks", () => ({
        tasks: [],
        total: 0,
        truncated: false,
        crewError: null,
        unavailable: [],
        owners: "ready" as const,
      })),
      moveSteps: log("moveSteps", async (input: MoveInput) => {
        if (options.moveFails?.(input)) throw new Error("Captain did not answer");
        const outcomes = [...server.progress.outcomes];
        if (input.mark) outcomes[input.mark.index] = input.mark.outcome as never;
        server.progress = { ...server.progress, at: input.at, outcomes };
        return { progress: server.progress };
      }),
      finishSteps: log("finishSteps", () => ({ state: "answered", warnings: [] })),
      defer: log("defer", () => ({ snoozedUntil: null, skipOrder: null })),
      resolveAsk: log("resolveAsk", () => ({ state: "answered", warnings: [] })),
    } as never,
    sdk: {
      threads: {
        interactions: {
          respond: async (args: unknown) => {
            responds.push(args);
            server.onRespond();
            return {};
          },
        },
      },
    } as never,
  });
  return {
    slot,
    calls,
    responds,
    server,
    of: (method: string) => calls.filter((call) => call.method === method),
  };
}

/** The server reading the bound request submitted: the step's outcome and the crew read say sent. */
function readsSent(server: ReturnType<typeof render>["server"]) {
  const outcomes = [...server.progress.outcomes];
  outcomes[3] = { kind: "sent" };
  server.progress = { ...server.progress, outcomes };
  server.secretSteps = [state("sent")];
  server.crew = [];
}

const SENT_LINE =
  "Handed CONVEX_DEPLOY_KEY to its secret request. The agent that ran the request confirms the write to .env.local.";

/** Select the steps ask's tab once the queue has rendered it. */
function openAskTab(slot: ReturnType<typeof render>["slot"]): void {
  slot.getByRole("tab", { name: /Set up the Convex/u }).click();
}

test("one step at a time: Next unlocks once the step is done, and Back returns", async () => {
  const opened = vi.spyOn(window, "open").mockReturnValue({ opener: window } as unknown as Window);
  const { slot, of } = render(stepsAsk());
  await slot.findByText("Step 1 of 4");
  expect(slot.getByText("Sign in to the Convex dashboard")).toBeDefined();
  expect(slot.queryByText("Create a project named game-studio")).toBeNull();
  const next = slot.getByRole("button", { name: /Next/u }) as HTMLButtonElement;
  expect(next.disabled).toBe(true);
  expect((slot.getByRole("button", { name: /Back/u }) as HTMLButtonElement).disabled).toBe(true);

  act(() => slot.getByRole("button", { name: /Open dashboard/u }).click());
  await waitFor(() =>
    expect(of("moveSteps").map((call) => call.input)).toEqual([
      { askId: "a7", at: 0, mark: { index: 0, outcome: { kind: "opened" } } },
    ]),
  );
  expect(opened).toHaveBeenCalledWith("https://dashboard.example.dev/login", "_blank");
  opened.mockRestore();
  await waitFor(() => expect(next.disabled).toBe(false));
  act(() => next.click());
  await slot.findByText("Step 2 of 4");
  expect(slot.getByText("Create a project named game-studio")).toBeDefined();
  // Focus moves to the new step's title, so a screen reader hears it.
  await waitFor(() =>
    expect(document.activeElement?.textContent).toBe("Create a project named game-studio"),
  );

  act(() => slot.getByRole("button", { name: /Back/u }).click());
  await slot.findByText("Step 1 of 4");
  expect(slot.getByText("Opened")).toBeDefined();
});

test("a blocked pop-up does not mark the step opened: the user opens the link and confirms", async () => {
  const opened = vi.spyOn(window, "open").mockReturnValue(null);
  const { slot, of } = render(stepsAsk());
  const open = await slot.findByRole("button", { name: /Open dashboard/u });
  act(() => open.click());
  await slot.findByText("Pop-up blocked.");
  const link = slot.getByRole("link", { name: "Open dashboard.example.dev" }) as HTMLAnchorElement;
  expect(link.href).toBe("https://dashboard.example.dev/login");
  expect(link.rel).toBe("noopener noreferrer");
  expect(of("moveSteps")).toEqual([]);
  expect((slot.getByRole("button", { name: /Next/u }) as HTMLButtonElement).disabled).toBe(true);
  act(() => slot.getByRole("button", { name: "Done" }).click());
  await waitFor(() =>
    expect(of("moveSteps").map((call) => call.input)).toEqual([
      { askId: "a7", at: 0, mark: { index: 0, outcome: { kind: "done" } } },
    ]),
  );
  await slot.findByText("Done");
  opened.mockRestore();
});

test("after Send, focus the user moved elsewhere stays there when the step reads sent", async () => {
  const { slot, server } = render(stepsAsk(boundAt(3, DONE_THREE)), [secretRequest], {
    secretSteps: [state("pending")],
  });
  const elsewhere = document.createElement("textarea");
  document.body.append(elsewhere);
  server.onRespond = () => {
    // The user goes on typing in the composer before the server reads the request.
    elsewhere.focus();
    readsSent(server);
  };
  const box = await slot.findByLabelText("CONVEX_DEPLOY_KEY");
  fireEvent.change(box, { target: { value: VALUE } });
  const send = slot.getByRole("button", { name: /Send to secret request/u });
  act(() => send.focus());
  act(() => send.click());
  await slot.findByText(SENT_LINE);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(document.activeElement).toBe(elsewhere);
  elsewhere.remove();
});

test("a link bb opens in its own browser cannot be confirmed, so the step needs Done", async () => {
  const opened = vi.spyOn(window, "open");
  const [first, ...rest] = STEPS;
  const ask = {
    ...stepsAsk(),
    steps: [
      {
        ...first!,
        action: { ...(first!.action as { kind: "link"; url: string }), bbBrowser: true },
      },
      ...rest,
    ],
  } as AskItem;
  const { slot, of } = render(ask);
  const open = await slot.findByRole("button", { name: /Open dashboard/u });
  act(() => open.click());
  await slot.findByText("Opened through bb; press Done once the page is done.");
  expect(opened).not.toHaveBeenCalled();
  expect(of("moveSteps")).toEqual([]);
  expect((slot.getByRole("button", { name: /Next/u }) as HTMLButtonElement).disabled).toBe(true);
  act(() => slot.getByRole("button", { name: "Done" }).click());
  await waitFor(() =>
    expect(of("moveSteps").map((call) => call.input)).toEqual([
      { askId: "a7", at: 0, mark: { index: 0, outcome: { kind: "done" } } },
    ]),
  );
  opened.mockRestore();
});

test("a reload resumes at the step the server saved", async () => {
  const { slot } = render(
    stepsAsk({ at: 2, outcomes: [{ kind: "opened" }, { kind: "done" }, null, null] }),
  );
  await slot.findByText("Step 3 of 4");
  expect(slot.getByText("Pick the deployment region")).toBeDefined();
  expect(slot.getByRole("button", { name: "EU" }).getAttribute("aria-pressed")).toBe("false");
});

const DONE_THREE = [
  { kind: "opened" },
  { kind: "done" },
  { kind: "chose", option: "EU" },
  null,
] as StepProgress["outcomes"];

test("the last step's Finish answers the ask once the server reads the secret sent", async () => {
  const { slot, of, server } = render(stepsAsk(boundAt(3, DONE_THREE)), [secretRequest], {
    secretSteps: [state("pending")],
  });
  server.onRespond = () => readsSent(server);
  await slot.findByText("Step 4 of 4");
  const finish = (await slot.findByRole("button", { name: /Finish/u })) as HTMLButtonElement;
  expect(finish.disabled).toBe(true);
  const box = await slot.findByLabelText("CONVEX_DEPLOY_KEY");
  fireEvent.change(box, { target: { value: VALUE } });
  act(() => slot.getByRole("button", { name: /Send to secret request/u }).click());
  await slot.findByText(SENT_LINE);
  await waitFor(() => expect(finish.disabled).toBe(false));
  act(() => finish.click());
  await waitFor(() =>
    expect(of("finishSteps").map((call) => call.input)).toEqual([{ askId: "a7" }]),
  );
});

test("the secret box hands the value to its bound request only, never to Captain", async () => {
  const { slot, calls, responds, of, server } = render(
    stepsAsk(boundAt(3, DONE_THREE)),
    [secretRequest],
    { secretSteps: [state("pending")] },
  );
  server.onRespond = () => readsSent(server);
  const box = (await slot.findByLabelText("CONVEX_DEPLOY_KEY")) as HTMLInputElement;
  expect(box.type).toBe("password");
  // The request's own row is folded into the step: no second tab for it.
  expect(slot.queryByRole("tab")).toBeNull();
  // Typing shortcut letters in the box neither defers nor answers.
  act(() => box.focus());
  expect(document.activeElement).toBe(box);
  for (const key of ["l", "s", "o", "1"]) fireEvent.keyDown(box, { key });
  fireEvent.change(box, { target: { value: VALUE } });
  act(() => slot.getByRole("button", { name: /Send to secret request/u }).click());
  await waitFor(() =>
    expect(responds).toEqual([
      {
        threadId: "thr_crew",
        interactionId: "pint_key",
        value: { values: { CONVEX_DEPLOY_KEY: VALUE } },
      },
    ]),
  );
  await slot.findByText(SENT_LINE);
  // The banner saves nothing for a secret step: the server read it sent.
  expect(of("moveSteps")).toEqual([]);
  expect(slot.getByRole("button", { name: /Finish/u })).toBeDefined();
  expect(of("defer")).toEqual([]);
  expect(JSON.stringify(calls)).not.toContain(VALUE);
  expect(slot.container.innerHTML).not.toContain(VALUE);
});

test("after the hand-off the step says checking until the server reads it, never sent on its own", async () => {
  const { slot, responds } = render(stepsAsk(boundAt(3, DONE_THREE)), [secretRequest], {
    secretSteps: [state("pending")],
  });
  const box = await slot.findByLabelText("CONVEX_DEPLOY_KEY");
  fireEvent.change(box, { target: { value: VALUE } });
  act(() => slot.getByRole("button", { name: /Send to secret request/u }).click());
  await slot.findByText("Checking the secret request…");
  expect(responds).toHaveLength(1);
  expect(slot.queryByText(SENT_LINE)).toBeNull();
  // The box stays, emptied and disabled, until the server reads the request.
  const after = slot.getByLabelText("CONVEX_DEPLOY_KEY") as HTMLInputElement;
  expect(after.value).toBe("");
  expect(after.disabled).toBe(true);
  expect((slot.getByRole("button", { name: /Finish/u }) as HTMLButtonElement).disabled).toBe(true);
});

test("a bound step the server has not read yet says checking, with the box disabled", async () => {
  const { slot } = render(stepsAsk(boundAt(3)), [secretRequest], { secretSteps: [] });
  await slot.findByText("Checking the secret request…");
  expect((slot.getByLabelText("CONVEX_DEPLOY_KEY") as HTMLInputElement).disabled).toBe(true);
  expect(slot.getByRole("button", { name: "Retry" })).toBeDefined();
});

test("the secret step shows the bound request's host and whole path before the user types", async () => {
  const { slot } = render(stepsAsk(boundAt(3, DONE_THREE)), [secretRequest], {
    secretSteps: [state("pending")],
  });
  await slot.findByLabelText("CONVEX_DEPLOY_KEY");
  const where = slot.container.querySelector("[data-captain-secret-destination]");
  expect(where?.textContent).toBe(
    "Goes to Dev PC · /home/u/game-studio/.env.local. Captain never sees it.",
  );
});

test("a status still checking is read again on its own, and the box opens once it reads pending", async () => {
  const { slot, server, of } = render(stepsAsk(boundAt(3, DONE_THREE)), [secretRequest], {
    secretSteps: [state("checking")],
  });
  await slot.findByText("Checking the secret request…");
  const reads = of("crew").length;
  server.secretSteps = [state("pending")];
  // The first recheck comes after RECHECK_MS[0], with no click.
  await waitFor(
    () =>
      expect((slot.getByLabelText("CONVEX_DEPLOY_KEY") as HTMLInputElement).disabled).toBe(false),
    { timeout: RECHECK_MS[0] + 2_000 },
  );
  expect(of("crew").length).toBeGreaterThan(reads);
  expect(slot.queryByText("Checking the secret request…")).toBeNull();
}, 10_000);

test("Retry reads a checking status again at once", async () => {
  const { slot, server } = render(stepsAsk(boundAt(3, DONE_THREE)), [secretRequest], {
    secretSteps: [state("checking")],
  });
  const retry = await slot.findByRole("button", { name: "Retry" });
  server.secretSteps = [state("pending")];
  act(() => retry.click());
  await waitFor(
    () =>
      expect((slot.getByLabelText("CONVEX_DEPLOY_KEY") as HTMLInputElement).disabled).toBe(false),
    { timeout: RECHECK_MS[0] - 500 },
  );
});

test("checking keeps the same form in place, so Back and Finish do not move", async () => {
  const { slot, server } = render(stepsAsk(boundAt(3, DONE_THREE)), [secretRequest], {
    secretSteps: [state("checking")],
  });
  await slot.findByText("Checking the secret request…");
  const form = slot.container.querySelector("[data-captain-secret-step]");
  const actions = form?.querySelector("[data-captain-secret-actions]");
  // Retry sits beside Send in one row, two columns on a phone: checking adds no line.
  expect(slot.getByRole("button", { name: "Retry" }).parentElement).toBe(actions);
  expect(actions?.className).toContain("max-sm:grid-cols-[minmax(0,1fr)_auto]");
  expect(actions?.className).not.toContain("max-sm:grid-cols-1");
  server.secretSteps = [state("pending")];
  act(() => slot.getByRole("button", { name: "Retry" }).click());
  await waitFor(() =>
    expect((slot.getByLabelText("CONVEX_DEPLOY_KEY") as HTMLInputElement).disabled).toBe(false),
  );
  // The very same nodes, now enabled: nothing was swapped in or out.
  expect(slot.container.querySelector("[data-captain-secret-step]")).toBe(form);
  expect(form?.querySelector("[data-captain-secret-actions]")).toBe(actions);
  expect(actions?.children).toHaveLength(1);
});

test("after Send, focus moves to Finish once the box is gone, though the browser dropped it", async () => {
  const { slot, server } = render(stepsAsk(boundAt(3, DONE_THREE)), [secretRequest], {
    secretSteps: [state("pending")],
  });
  server.onRespond = () => {
    // Chrome drops focus to the page once the pressed Send goes disabled; jsdom does not.
    (document.activeElement as HTMLElement | null)?.blur();
    readsSent(server);
  };
  const box = await slot.findByLabelText("CONVEX_DEPLOY_KEY");
  fireEvent.change(box, { target: { value: VALUE } });
  const send = slot.getByRole("button", { name: /Send to secret request/u });
  act(() => send.focus());
  act(() => send.click());
  await slot.findByText(SENT_LINE);
  const finish = slot.getByRole("button", { name: /Finish/u });
  await waitFor(() => expect(document.activeElement).toBe(finish));
});

test("a request submitted through bb's own form reads sent, with no second hand-off", async () => {
  const { slot, responds } = render(stepsAsk(boundAt(3, DONE_THREE)), [], {
    secretSteps: [state("sent")],
  });
  await slot.findByText(SENT_LINE);
  expect(slot.queryByLabelText("CONVEX_DEPLOY_KEY")).toBeNull();
  expect(responds).toEqual([]);
});

test("a cancelled request says so, and the step waits for a new binding", async () => {
  const cancelled = {
    at: 3,
    outcomes: [null, null, null, null],
    bindings: [null, null, null, { ...BINDING, cancelled: true as const }],
  } satisfies StepProgress;
  const { slot } = render(stepsAsk(cancelled));
  await slot.findByText(
    /Request cancelled\. Captain or the task's crew runs a new bb secret request/u,
  );
  expect(slot.queryByLabelText("CONVEX_DEPLOY_KEY")).toBeNull();
});

test("a new binding starts with an empty box: text typed for the old request is gone", async () => {
  const { slot, server } = render(stepsAsk(boundAt(3)), [secretRequest], {
    secretSteps: [state("pending")],
  });
  const box = (await slot.findByLabelText("CONVEX_DEPLOY_KEY")) as HTMLInputElement;
  fireEvent.change(box, { target: { value: "typed-for-the-old-one" } });
  // The old request is cancelled and a new one bound in one refresh.
  server.progress = {
    ...server.progress,
    bindings: [null, null, null, { threadId: "thr_crew", interaction: "pint_new" }],
  };
  server.secretSteps = [state("pending", "pint_new")];
  server.crew = [{ ...secretRequest, key: "blocked:pint_new" }];
  await act(() => slot.experimental_invalidateRpc(null));
  await waitFor(() =>
    expect((slot.getByLabelText("CONVEX_DEPLOY_KEY") as HTMLInputElement).value).toBe(""),
  );
});

test("a bad value is refused before it spends the request", async () => {
  const { slot, responds } = render(stepsAsk(boundAt(3)), [secretRequest], {
    secretSteps: [state("pending")],
  });
  await slot.findByLabelText("CONVEX_DEPLOY_KEY");
  act(() => slot.getByRole("button", { name: /Send to secret request/u }).click());
  await slot.findByText(/Enter a value/u);
  expect(responds).toEqual([]);
});

test("with no request bound, the secret step waits and says why", async () => {
  const { slot } = render(stepsAsk({ at: 3, outcomes: [null, null, null, null] }));
  await slot.findByText(
    /Waiting for the request\. Captain or the task's crew runs bb secret request/u,
  );
  expect(slot.queryByLabelText("CONVEX_DEPLOY_KEY")).toBeNull();
});

test("Done moves focus on to Next, so the keyboard never drops to the page", async () => {
  const { slot } = render(stepsAsk({ at: 1, outcomes: [{ kind: "opened" }, null, null, null] }));
  const done = await slot.findByRole("button", { name: "Done" });
  act(() => done.focus());
  act(() => done.click());
  await waitFor(() =>
    expect(document.activeElement).toBe(slot.getByRole("button", { name: /Next/u })),
  );
  expect((document.activeElement as HTMLButtonElement).disabled).toBe(false);
});

test("a pending request nobody bound is never filled: the step waits and its row stays", async () => {
  // Same variable and file, but no bind named it, so nothing guesses it is this step's.
  const unbound: BlockedItem = {
    ...secretRequest,
    key: "blocked:pint_other",
    threadId: "thr_other",
    task: "GAMESTUDIO-40",
    claim: null,
  };
  const { slot, responds } = render(stepsAsk({ at: 3, outcomes: [null, null, null, null] }), [
    unbound,
  ]);
  await slot.findAllByRole("tab");
  // The request row sorts ahead of an access ask: pick the ask's tab.
  act(() => openAskTab(slot));
  await slot.findByText(/Waiting for the request/u);
  expect(slot.queryByLabelText("CONVEX_DEPLOY_KEY")).toBeNull();
  expect(slot.getAllByRole("tab")).toHaveLength(2);
  expect(responds).toEqual([]);
});

test("the step fills only the request bound to it, beside another pending one", async () => {
  const other: BlockedItem = {
    ...secretRequest,
    key: "blocked:pint_other",
    threadId: "thr_other",
    task: "GAMESTUDIO-40",
    claim: null,
  };
  const { slot, responds } = render(stepsAsk(boundAt(3)), [other, secretRequest], {
    secretSteps: [state("pending")],
  });
  await slot.findAllByRole("tab");
  act(() => openAskTab(slot));
  expect(slot.getAllByRole("tab")).toHaveLength(2);
  const box = await slot.findByLabelText("CONVEX_DEPLOY_KEY");
  fireEvent.change(box, { target: { value: VALUE } });
  act(() => slot.getByRole("button", { name: /Send to secret request/u }).click());
  await waitFor(() =>
    expect(responds).toEqual([expect.objectContaining({ interactionId: "pint_key" })]),
  );
});

test("Already done reads Done, not Opened", async () => {
  const { slot } = render(stepsAsk());
  const already = await slot.findByRole("button", { name: "Already done" });
  act(() => already.click());
  await slot.findByText("Done");
  expect(slot.queryByText("Opened")).toBeNull();
});
