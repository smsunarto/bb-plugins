import { installDom } from "@bb-plugins/testing";
import { test, expect, afterEach, setSystemTime } from "bun:test";
import { clockSnapshot } from "../src/clock";
installDom();
HTMLElement.prototype.scrollIntoView ??= () => {};
const { fireEvent, cleanup, waitFor } = await import("@testing-library/react");
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const app = await loadPluginApp(() => import("../src/app"));
const firstEdit = "inbox:edit:Agents:First:100";
afterEach(() => {
  cleanup();
  localStorage.removeItem(firstEdit);
  localStorage.removeItem("inbox:edit:Agents:gone");
});
const titles = ["First", "Second", "Third"];
const waiting = (id: string) => ({
  id,
  displayTitle: id,
  providerId: "agent",
  latestAttentionAt: 1,
  hasPendingInteraction: true,
});
function renderInbox(panel = app.navPanels[0]!, ready = Promise.resolve()) {
  return renderSlot(
    panel,
    { subPath: "" },
    {
      sdk: { plugins: { list: async () => ({ plugins: [] }) }, subscribe: () => () => {} } as never,
      sidebarThreads: { threads: titles.map(waiting) as never },
      rpc: {
        pending: async ({ threadId }: { threadId: string }) => {
          await ready;
          return { time: 100 - titles.indexOf(threadId), body: "preview" };
        },
        history: () => [],
      } as never,
    },
  );
}

for (const scenario of ["missing", "present", "none", "expired"]) {
  const title =
    scenario === "none"
      ? "g l is a no-op on populated Needs you when Later is hidden"
      : `Later visibility and g l follow confirmed rows (${scenario})`;
  test(title, async () => {
    const key = scenario === "missing" ? "inbox:edit:Agents:gone" : firstEdit;
    if (scenario !== "none") {
      const moved = Date.now() - (scenario === "expired" ? 90000000 : 0);
      localStorage.setItem(key, JSON.stringify({ tab: "Later", moved }));
    }
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      // Isolate the query cache so each case begins with an unresolved source.
      const entry = `../src/app.tsx?${scenario}`;
      const cold = await loadPluginApp(() => import(entry));
      const slot = renderInbox(cold.navPanels[0]!, pending);
      const root = await slot.findByRole("application");
      expect(root.querySelector("section")?.getAttribute("aria-busy")).toBe("true");
      expect(slot.queryByTitle("Later")).toBeNull();
      release();
      await slot.findByText("Second");
      expect(Boolean(slot.queryByTitle("Later"))).toBe(scenario === "present");
      const before = localStorage.getItem(firstEdit);
      fireEvent.keyDown(root, { key: "g" });
      fireEvent.keyDown(root, { key: "l" });
      expect(localStorage.getItem(firstEdit)).toBe(before);
      const destination = scenario === "present" ? "Later" : "Needs you";
      expect(slot.getByTitle(destination).getAttribute("aria-pressed")).toBe("true");
      expect(slot.getByText("First")).toBeTruthy();
    } finally {
      release();
    }
  });
}

async function mount() {
  const slot = renderInbox();
  const root = await slot.findByRole("application");
  await slot.findByText("Second");
  return { slot, root, key: (key: string) => fireEvent.keyDown(root, { key }) };
}
for (const [binding, destination] of [
  ["j", "Third"],
  ["ArrowDown", "Third"],
  ["k", "First"],
  ["ArrowUp", "First"],
] as const) {
  test(binding + " moves one row from the middle", async () => {
    const { slot, root, key } = await mount();
    fireEvent.click(slot.getByText("Second"));
    key("Escape");
    expect(root.querySelector("[data-focused=true]")?.textContent).toContain("Second");
    key(binding);
    expect(root.querySelector("[data-focused=true]")?.textContent).toContain(destination);
  });
}
test("clamp at both boundaries and reopen the last row", async () => {
  const { slot, root, key } = await mount();
  key("ArrowUp");
  expect(root.querySelector("[data-focused=true]")?.textContent).toContain("First");
  key("ArrowDown");
  key("ArrowDown");
  key("ArrowDown");
  expect(root.querySelector("[data-focused=true]")?.textContent).toContain("Third");
  key("Enter");
  expect(slot.getByRole("heading").textContent).toBe("Third");
  key("Escape");
  expect(root.querySelector("[data-focused=true]")?.textContent).toContain("Third");
});
test("toggle one, select all, cancel and reselect", async () => {
  const { slot, root, key } = await mount();
  const first = slot.getByRole("button", { name: "Select First" });
  fireEvent.click(first);
  expect(slot.getByText("1 selected")).toBeTruthy();
  fireEvent.keyDown(root, { key: "a", ctrlKey: true });
  expect(slot.getByText("3 selected")).toBeTruthy();
  key("Escape");
  expect(first.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(first);
  fireEvent.click(slot.getByText("Cancel"));
  expect(slot.queryByText("1 selected")).toBeNull();
});

test("Tab, Shift+Tab and g l skip Later without a scheduled move", async () => {
  const { slot, root, key } = await mount();
  fireEvent.click(slot.getByTitle("In progress"));
  key("g");
  key("l");
  expect(slot.getByTitle("In progress").getAttribute("aria-pressed")).toBe("true");
  key("Tab");
  expect(slot.getByTitle("Closed").getAttribute("aria-pressed")).toBe("true");
  fireEvent.keyDown(root, { key: "Tab", shiftKey: true });
  expect(slot.getByTitle("In progress").getAttribute("aria-pressed")).toBe("true");
});

for (const action of ["Back to inbox", "Undo", "expiry"]) {
  test(action + " returns to Needs you when the last Later move clears", async () => {
    const { slot, key } = await mount();
    // Place the move just inside its lifetime without advancing the shared clock a day.
    if (action === "expiry") setSystemTime(clockSnapshot() - 86400000 + 1);
    try {
      key("l");
    } finally {
      setSystemTime();
    }
    await slot.findByTitle("Later");
    key("g");
    key("l");
    expect(slot.getByTitle("Later").getAttribute("aria-pressed")).toBe("true");
    key("Tab");
    expect(slot.getByTitle("Closed").getAttribute("aria-pressed")).toBe("true");
    key("g");
    key("p");
    key("Tab");
    expect(slot.getByTitle("Later").getAttribute("aria-pressed")).toBe("true");
    if (action === "expiry") {
      setSystemTime(clockSnapshot() + 1);
      try {
        fireEvent.focus(window);
      } finally {
        setSystemTime();
      }
    } else if (action === "Undo") key("u");
    else {
      fireEvent.click(slot.getByRole("button", { name: "Select First" }));
      fireEvent.click(slot.getByText("Back to inbox"));
    }
    await waitFor(() => expect(slot.queryByTitle("Later")).toBeNull());
    expect(slot.getByTitle("Needs you").getAttribute("aria-pressed")).toBe("true");
    expect(slot.getByText("First")).toBeTruthy();
  });
}

async function decisions(
  kind = "decision",
  extras = {},
  enabled = true,
  failFirst = false,
  reads?: {
    discover?: () => void;
    ids?: string[];
    asks?: (id: string) => Promise<unknown>;
  },
) {
  const entry = "../src/app.tsx?captain-" + Math.random();
  const fresh = await loadPluginApp(() => import(entry));
  const answers: unknown[] = [],
    dismissals: unknown[] = [];
  const ask = {
    kind: "ask",
    askKind: kind,
    id: "a1",
    key: "ask:a1",
    text: "Choose storage",
    detail: "For the next release",
    options: ["Disk", "Memory", "Cloud", "Hold"],
    optionDetails: ["Persistent"],
    since: 123,
    answer: null,
    ...extras,
  };
  const slot = renderSlot(
    fresh.navPanels[0]!,
    { subPath: "" },
    {
      sidebarThreads: {
        threads: [
          { id: "thr_a", displayTitle: "Atlas" },
          { id: "thr_b", displayTitle: "Beacon" },
          waiting("Agent row"),
        ] as never,
      },
      sdk: {
        plugins: {
          list: async () => {
            reads?.discover?.();
            return {
              plugins: [{ id: "captain", status: enabled ? "running" : "stopped", enabled }],
            };
          },
        },
        subscribe: () => () => {},
      } as never,
      rpc: {
        pending: () => ({ time: 1, body: "" }),
        captains: () => ({ ids: reads?.ids ?? ["thr_a", "thr_b"] }),
        asks: ({ captainId }: { captainId: string }) =>
          reads?.asks?.(captainId) ?? {
            items:
              captainId === "thr_a"
                ? [ask, { kind: "health" }, { ...ask, id: "old", text: "Sending", answer: "Disk" }]
                : [{ ...ask, id: "a2", key: "ask:a2", text: "Another decision", since: 122 }],
          },
        shipReview: () => ({ summary: null, unavailableReason: null }),
        resolveAsk: (input: unknown) => {
          answers.push(input);
          if (failFirst && answers.length === 1) throw new Error("Try again");
          return { state: "answered", warnings: [] };
        },
        dismiss: (input: unknown) => {
          dismissals.push(input);
          return { dismissedAt: 1234 };
        },
      } as never,
    },
  );
  const root = await slot.findByRole("application");
  await slot.findByText(enabled && !reads ? "Choose storage" : "Agent row");
  return {
    root,
    slot,
    key: (key: string) => fireEvent.keyDown(root, { key }),
    answers,
    dismissals,
  };
}
test("two Captains, open asks only, j/k navigate and e/h keep local triage", async () => {
  const { slot, key, answers, dismissals } = await decisions();
  expect(slot.getByTitle("Captain · Atlas")).toBeTruthy();
  expect(slot.getByTitle("Captain · Beacon")).toBeTruthy();
  expect(slot.queryByText("Sending")).toBeNull();
  key("Enter");
  key("j");
  expect(slot.getByRole("heading").textContent).toBe("Another decision");
  key("k");
  expect(slot.getByRole("heading").textContent).toBe("Choose storage");
  key("e");
  key("h");
  await waitFor(() => expect(slot.queryByText("Another decision")).toBeNull());
  expect(answers).toEqual([]);
  expect(dismissals).toEqual([]);
  localStorage.clear();
});
for (const [binding, status] of [
  ["x", "You marked done"],
  ["h", "Dream hid"],
] as const)
  test(binding + " on a Captain row shows " + status + " in Closed", async () => {
    const { slot, key } = await decisions();
    try {
      key(binding);
      await waitFor(() => expect(slot.queryByText("Choose storage")).toBeNull());
      fireEvent.click(slot.getByTitle("Closed"));
      expect(slot.getByText("Choose storage").closest("button")?.textContent).toContain(status);
    } finally {
      localStorage.clear();
    }
  });
for (const [index, answer] of ["Disk", "Memory", "Cloud", "Hold"].entries())
  test("option key " + (index + 1), async () => {
    const { slot, key, answers } = await decisions();
    key("1");
    expect(answers).toEqual([]);
    key("Enter");
    expect(slot.getByText("Persistent")).toBeTruthy();
    key(String(index + 1));
    await waitFor(() => expect(answers).toEqual([{ askId: "a1", answer }]));
  });
test("Request changes needs feedback and sends the banner payload", async () => {
  const { slot, key, answers } = await decisions("plan");
  key("Enter");
  key("2");
  expect(answers).toEqual([]);
  expect(slot.getByRole("textbox").getAttribute("maxlength")).toBe("4000");
  fireEvent.change(slot.getByRole("textbox"), { target: { value: "  Split the release  " } });
  fireEvent.click(slot.getByText("Request changes"));
  await waitFor(() =>
    expect(answers).toEqual([
      { askId: "a1", answer: "Request changes", feedback: "Split the release" },
    ]),
  );
});
test("Dismiss uses the Captain key and never answers", async () => {
  const { slot, key, answers, dismissals } = await decisions();
  key("Enter");
  fireEvent.click(slot.getByText("Dismiss"));
  await waitFor(() => expect(dismissals).toEqual([{ captainId: "thr_a", key: "ask:a1" }]));
  expect(answers).toEqual([]);
});
for (const kind of ["secret", "sudo", "browser"])
  test(kind + " requires the Captain thread", async () => {
    const { slot, key, answers } = await decisions(
      "access",
      kind === "browser"
        ? { browser: { sessionId: "browser" } }
        : { steps: [{ action: { kind } }] },
    );
    key("Enter");
    key("1");
    expect(slot.queryByText("Disk")).toBeNull();
    expect(slot.queryByRole("textbox")).toBeNull();
    fireEvent.click(slot.getByText("Open Captain thread"));
    expect(slot.inspection.navigateCalls).toMatchObject([
      { method: "toThread", threadId: "thr_a" },
    ]);
    expect(answers).toEqual([]);
  });
test("stopped Captain leaves other Inbox sources available", async () => {
  const { slot } = await decisions("decision", {}, false);
  expect(slot.queryByText("Choose storage")).toBeNull();
  expect(slot.queryByText(/Captain unavailable/)).toBeNull();
  expect(slot.getByText("Agent row")).toBeTruthy();
});
test("ship preview stays on a failed write and Hold can be retried", async () => {
  const { slot, key, answers } = await decisions(
    "ship",
    {
      options: ["Ship", "Hold"],
      optionDetails: [],
      ship: {
        pr: { number: 42, title: "Change", url: "https://example.com/atlas/pull/42" },
        head: "1234567",
        targetBranch: "main",
        checks: { status: "passed", passed: 1, pending: 0, failed: 0 },
        checksStale: false,
      },
    },
    true,
    true,
  );
  key("Enter");
  const link = slot.getByRole("link");
  expect(link.textContent).toBe("#42 Change");
  link.focus();
  expect(fireEvent.keyDown(link, { key: "Enter" })).toBe(true);
  expect(slot.inspection.navigateCalls).toEqual([]);
  expect(slot.getByText("Checks · passed")).toBeTruthy();
  fireEvent.click(slot.getByText("Hold"));
  await slot.findByRole("alert");
  expect(slot.getByText("1234567")).toBeTruthy();
  key("2");
  await waitFor(() =>
    expect(answers).toEqual(Array.from({ length: 2 }, () => ({ askId: "a1", answer: "Hold" }))),
  );
});

test("unguided access without options sends a typed answer only after nonblank input", async () => {
  const { slot, key, answers, dismissals } = await decisions("access", { options: [], task: null });
  key("Enter");
  const box = slot.getByRole("textbox", { name: "Answer" });
  const submit = slot.getByRole("button", { name: "Send answer" });
  fireEvent.change(box, { target: { value: "   " } });
  fireEvent.click(submit);
  expect(answers).toEqual([]);
  fireEvent.change(box, { target: { value: "Access granted to staging" } });
  fireEvent.click(submit);
  await waitFor(() =>
    expect(answers).toEqual([{ askId: "a1", answer: "Access granted to staging" }]),
  );
  expect(dismissals).toEqual([]);
});
test("typed answer preserves all 4,000 Unicode code points including a final Z", async () => {
  const { slot, key, answers } = await decisions("access", { options: [], task: null });
  key("Enter");
  const box = slot.getByRole("textbox", { name: "Answer" });
  expect(box.hasAttribute("maxlength")).toBe(false);
  const answer = "😀" + "a".repeat(3998) + "Z";
  fireEvent.change(box, { target: { value: answer } });
  fireEvent.click(slot.getByRole("button", { name: "Send answer" }));
  await waitFor(() => expect(answers).toEqual([{ askId: "a1", answer }]));
});
test("overlong answer stays editable and cannot submit until corrected", async () => {
  const { slot, key, answers } = await decisions("access", { options: [], task: null });
  key("Enter");
  const box = slot.getByRole("textbox", { name: "Answer" }) as HTMLTextAreaElement;
  const submit = slot.getByRole("button", { name: "Send answer" });
  const draft = "a".repeat(4000) + "Z";
  fireEvent.change(box, { target: { value: draft } });
  expect(box.value).toBe(draft);
  expect(slot.getByRole("alert").textContent).toContain("4,000");
  expect(submit.hasAttribute("disabled")).toBe(true);
  fireEvent.submit(box.form!);
  expect(answers).toEqual([]);
  const answer = draft.slice(1);
  fireEvent.change(box, { target: { value: answer } });
  expect(slot.queryByRole("alert")).toBeNull();
  fireEvent.click(submit);
  await waitFor(() => expect(answers).toEqual([{ askId: "a1", answer }]));
});
test("P on Captain rows cannot leave an invisible priority menu blocking navigation or answers", async () => {
  const { slot, key, answers } = await decisions();
  key("p");
  expect(slot.queryByRole("heading")).toBeNull();
  key("Enter");
  key("p");
  key("j");
  expect(slot.getByRole("heading").textContent).toBe("Another decision");
  key("k");
  key("p");
  key("1");
  await waitFor(() => expect(answers).toEqual([{ askId: "a1", answer: "Disk" }]));
});
test("failed plugin discovery offers a retry while Agents stay usable", async () => {
  let attempts = 0;
  const { slot } = await decisions("decision", {}, true, false, {
    discover: () => {
      if (++attempts === 1) throw new Error("offline");
    },
  });
  const retry = await slot.findByText(/Captain unavailable/);
  expect(slot.getByText("Agent row")).toBeTruthy();
  fireEvent.click(retry);
  await slot.findByText("Choose storage");
  expect(slot.queryByText(/Captain unavailable/)).toBeNull();
  expect(attempts).toBe(2);
});
test("cold pane keeps four reads active and publishes out-of-order completions", async () => {
  const ids = Array.from({ length: 20 }, (_, i) => "thr_" + i);
  const pending = new Map<string, (value: unknown) => void>();
  let peak = 0;
  const { slot } = await decisions("decision", {}, true, false, {
    ids,
    asks: (id) =>
      new Promise((resolve) => {
        pending.set(id, resolve);
        peak = Math.max(peak, pending.size);
      }),
  });
  await waitFor(() => expect(pending.size).toBe(4));
  function release(id: string, items: unknown[] = []) {
    const resolve = pending.get(id)!;
    pending.delete(id);
    resolve({ items });
  }
  release("thr_2", [
    {
      kind: "ask",
      askKind: "access",
      key: "ask:a3",
      id: "a3",
      answer: null,
      options: [],
      since: 42,
      text: "Visible early",
      detail: "",
    },
  ]);
  await slot.findByText("Visible early");
  expect(pending.has("thr_0")).toBe(true);
  await waitFor(() => expect(pending.has("thr_4")).toBe(true));
  for (let i = 5; i < ids.length; i += 4) {
    for (const id of pending.keys()) release(id);
    await waitFor(() => expect(pending.size).toBe(Math.min(4, ids.length - i)));
  }
  for (const id of pending.keys()) release(id);
  await slot.findByRole("button", { name: /^Captain ?1$/u });
  expect(peak).toBe(4);
});
