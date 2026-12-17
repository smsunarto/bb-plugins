import { installDom } from "@bb-plugins/testing";
import { test, expect, afterEach, setSystemTime } from "bun:test";
import { clockSnapshot } from "../src/clock";
installDom();
HTMLElement.prototype.scrollIntoView ??= () => {};
const { fireEvent, cleanup, waitFor } = await import("@testing-library/react");
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const app = await loadPluginApp(() => import("../src/app"));
afterEach(() => {
  cleanup();
  localStorage.removeItem("inbox:edit:GitHub:First");
  localStorage.removeItem("inbox:edit:GitHub:gone");
});
function renderInbox(panel = app.navPanels[0]!, ready = Promise.resolve()) {
  return renderSlot(
    panel,
    { subPath: "" },
    {
      rpc: {
        list: async () => {
          await ready;
          return ["First", "Second", "Third"].map((title, i) => ({
            title,
            id: title,
            target: title,
            time: 100 - i,
            body: "preview",
            sender: "Sender",
            place: "Repo",
          }));
        },
        previews: () => [],
      },
    },
  );
}

for (const scenario of ["missing", "present", "none", "expired"]) {
  const title =
    scenario === "none"
      ? "g l is a no-op on populated Needs you when Later is hidden"
      : `Later visibility and g l follow confirmed rows (${scenario})`;
  test(title, async () => {
    const id = scenario === "missing" ? "gone" : "First";
    if (scenario !== "none") {
      const moved = Date.now() - (scenario === "expired" ? 90000000 : 0);
      localStorage.setItem("inbox:edit:GitHub:" + id, JSON.stringify({ tab: "Later", moved }));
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
      const before = localStorage.getItem("inbox:edit:GitHub:First");
      fireEvent.keyDown(root, { key: "g" });
      fireEvent.keyDown(root, { key: "l" });
      expect(localStorage.getItem("inbox:edit:GitHub:First")).toBe(before);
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
