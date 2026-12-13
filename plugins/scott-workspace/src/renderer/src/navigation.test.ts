// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { WorkspaceChanges } from "../../server/contract";
import { Model } from "../../shared/model";
import * as titles from "../../shared/titleLinks";
import type { Task } from "../../shared/types";
import { getConn, onServerReached } from "./data";

const key = (key: string, init: KeyboardEventInit = {}) =>
  act(
    () =>
      void document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
      ),
  );
const selected = () => document.querySelector<HTMLElement>(".sel[data-task]")?.dataset.task;

it("navigates the rendered order without resorting and updates only affected card titles", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  Element.prototype.scrollIntoView ??= () => {};
  const tasks = Array.from({ length: 100 }, (_, i): Task => ({
    _id: "t" + i,
    _creationTime: i,
    title: "Task " + i,
    num: i + 1,
    status: i % 2 ? "progress" : "todo",
    tags: [],
    priority: 0,
    notes: "",
    length: 30,
    link: "",
    createdAt: i,
    updatedAt: i,
    checklist: [],
  }));
  const changes: WorkspaceChanges = {
    since: 1,
    revision: 1,
    nextNum: 101,
    deleted: [],
    tasks: [],
    projects: [],
    tags: [],
  };
  const sort = vi.spyOn(Model.prototype, "whenSort");
  const parsed = vi.spyOn(titles, "titleParts");
  const app = await loadPluginApp(() => import("../../app"));
  let offline = false;
  const slot = renderSlot(
    app.navPanels[0],
    { subPath: "" },
    {
      pluginId: "scott-workspace",
      rpc: {
        snapshot: () => ({
          tasks,
          sessions: [],
          projects: [],
          tags: [],
          revision: 1,
          nextNum: 101,
        }),
        changes: () => {
          if (offline) throw new Error("offline");
          return changes;
        },
      },
    },
  );
  const reached = vi.fn();
  const stop = onServerReached(reached);
  try {
    await slot.findByText("Task 1");
    expect(sort).toHaveBeenCalled();
    sort.mockClear();
    key("j");
    key("j");
    expect(selected()).toBe("t3");
    expect(sort).not.toHaveBeenCalled();

    key("b", { ctrlKey: true });
    expect(document.querySelectorAll(".card")).toHaveLength(100);
    sort.mockClear();
    parsed.mockClear();
    key("ArrowLeft");
    expect(selected()).toBe("t2");
    expect(parsed.mock.calls.flat().sort()).toEqual(["Task 2", "Task 3"]);
    key("ArrowDown", { shiftKey: true });
    expect(
      [...document.querySelectorAll<HTMLElement>(".card.picked")].map((el) => el.dataset.task),
    ).toEqual(["t2", "t4"]);
    expect(selected()).toBeUndefined();
    key("Escape");
    expect(selected()).toBe("t4");
    expect(sort).not.toHaveBeenCalled();

    // jsdom gives every card a midpoint of zero. Move the marker from the first card to the end.
    const drag = (el: Element, type: string, clientY = 0) =>
      act(() => {
        const event = new MouseEvent(type, { bubbles: true, clientY });
        el.dispatchEvent(Object.assign(event, { dataTransfer: { setData: vi.fn() } }));
      });
    const card = document.querySelector(".card.sel")!;
    const column = card.closest(".bcol")!;
    drag(card, "dragstart");
    drag(column, "dragover", -1);
    expect(column.querySelector<HTMLElement>(".drop-above")?.dataset.task).toBe("t0");
    drag(column, "dragover", 1);
    expect(column.querySelector(".drop-above")).toBeNull();
    expect(column.querySelector<HTMLElement>(".drop-below")?.dataset.task).toBe("t98");
    drag(card, "dragend");
    expect(column.querySelector(".drop-below")).toBeNull();

    parsed.mockClear();
    act(() => card.querySelector<HTMLElement>(".card-title span[title]")!.click());
    const input = card.querySelector("input")!;
    expect(input.value).toBe("Task 4");
    act(
      () =>
        void input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    expect(parsed.mock.calls.flat()).toEqual(["Task 4"]);

    offline = true;
    await slot.behavior.emitRealtime("changed", { revision: 1 });
    expect(getConn().error).toContain("offline");
    offline = false;
    reached.mockClear();
    parsed.mockClear();
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    expect(getConn().error).toBeNull();
    expect(reached).toHaveBeenCalledOnce();
    expect(sort).not.toHaveBeenCalled();
    expect(parsed).not.toHaveBeenCalled();

    changes.revision++;
    changes.tasks = [{ ...tasks[4], title: "Renamed", priority: 1 }];
    await slot.behavior.emitRealtime("changed", { revision: 2 });
    expect(card.textContent).toContain("Renamed");
    expect(parsed.mock.calls.flat()).toEqual(["Renamed"]);
    key("j");
    expect(selected()).toBe("t0");
  } finally {
    stop();
    slot.lifecycle.unmount();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
}, 30000);
