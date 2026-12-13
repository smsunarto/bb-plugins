// @vitest-environment jsdom
import { loadPluginApp, renderSlot, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Task } from "../../shared/types";
import { getUI, setUI } from "./store";

const app = await loadPluginApp(() => import("../../app"));
const link = "https://example.org/task?x=1&y=2";
const task = (num: number, title: string): Task => ({
  _id: "t" + num,
  _creationTime: num,
  num,
  title,
  notes: "",
  status: "todo",
  priority: 0,
  tags: [],
  length: 60,
  link,
  checklist: [],
  createdAt: num,
  updatedAt: num,
});
const tasks = [
  task(1, "First"),
  task(2, "Second"),
  task(3, "Review the résumé and follow up tomorrow"),
];
const write = vi.fn<() => Promise<boolean>>();
let slot: RenderedSlot;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  write.mockReset().mockResolvedValue(true);
  setUI({ sel: { kind: "task", id: "t1" }, picked: [], toasts: [], layers: [] });
  slot = renderSlot(
    app.navPanels[0]!,
    { subPath: "" },
    {
      experimental_copyToClipboard: write,
      rpc: {
        snapshot: () => ({ tasks, tags: [], sessions: [], projects: [], nextNum: 4, revision: 1 }),
        changes: () => ({
          since: 1,
          revision: 1,
          tasks: [],
          tags: [],
          projects: [],
          nextNum: 4,
          deleted: [],
        }),
      },
    },
  );
  await slot.findByText("First");
});
afterEach(() => {
  slot.lifecycle.unmount();
  vi.unstubAllGlobals();
});

function pressCopy(shiftKey = false) {
  document.body.dispatchEvent(
    new KeyboardEvent("keydown", { key: ".", ctrlKey: true, shiftKey, bubbles: true }),
  );
}

function rightClickFirst() {
  slot.getByText("First").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
}

it("does nothing without a selection", async () => {
  await act(async () => {
    setUI({ sel: null });
    pressCopy();
  });
  expect(slot.inspection.experimental_clipboardWrites).toEqual([]);
  expect(getUI().toasts).toHaveLength(0);
});

it("waits for confirmation and copies IDs in picked order", async () => {
  let finish!: (ok: boolean) => void;
  write.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  act(() => {
    setUI({ picked: ["t2", "t1"] });
    pressCopy();
  });
  expect(slot.inspection.experimental_clipboardWrites).toEqual([{ text: "WS-2, WS-1" }]);
  expect(getUI().toasts).toHaveLength(0);
  await act(async () => finish(true));
  expect(slot.getByRole("status").querySelector("b")?.textContent).toBe("WS-2, WS-1");
  expect(getUI().toasts.map((t) => t.tone)).toEqual(["success"]);
});

it("truncates only the preview of a long title", async () => {
  await act(async () => {
    setUI({ sel: { kind: "task", id: "t3" } });
    pressCopy(true);
  });
  expect(slot.inspection.experimental_clipboardWrites).toEqual([
    { text: "WS-3 Review the résumé and follow up tomorrow" },
  ]);
  expect(slot.getByRole("status").querySelector("b")?.textContent).toBe(
    "WS-3 Review the résumé and follow up to…",
  );
});

it("reports one error when BB declines a multiline ID and title copy", async () => {
  write.mockResolvedValue(false);
  await act(async () => {
    setUI({ picked: ["t2", "t1"] });
    pressCopy(true);
  });
  expect(slot.inspection.experimental_clipboardWrites).toEqual([
    { text: "WS-2 Second\nWS-1 First" },
  ]);
  expect(getUI().toasts.map((t) => t.tone)).toEqual(["error"]);
  expect(slot.getByRole("alert").textContent).toContain("Could not copy");
});

it.each([true, false])("copies only the right-clicked ID when BB returns %s", async (ok) => {
  write.mockResolvedValue(ok);
  act(() => {
    setUI({ picked: ["t2", "t1"] });
    rightClickFirst();
  });
  await act(async () => slot.getByRole("menuitem", { name: "Copy ID" }).click());
  expect(slot.inspection.experimental_clipboardWrites).toEqual([{ text: "WS-1" }]);
  expect(getUI().toasts.map((t) => t.tone)).toEqual([ok ? "success" : "error"]);
  if (ok) expect(slot.getByRole("status").querySelector(".id")?.textContent).toBe("WS-1");
});

it.each(["success", "decline", "reject", "throw"])(
  "handles link copy %s with one toast",
  async (result) => {
    if (result === "decline") write.mockResolvedValue(false);
    if (result === "reject") write.mockRejectedValue(new Error("Denied"));
    if (result === "throw")
      write.mockImplementation(() => {
        throw new Error("Unavailable");
      });
    act(rightClickFirst);
    act(() => slot.getByRole("menuitem", { name: "Edit link" }).click());
    await act(async () => slot.getByText("Copy link").click());
    expect(slot.inspection.experimental_clipboardWrites).toEqual([{ text: link }]);
    expect(getUI().toasts.map((t) => t.tone)).toEqual([result === "success" ? "info" : "error"]);
    if (result === "success") expect(slot.getByRole("status").textContent).toContain("Link copied");
  },
);
