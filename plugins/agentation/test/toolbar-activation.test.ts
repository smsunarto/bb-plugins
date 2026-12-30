import { afterEach, expect, test, vi } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { createElement, Profiler, useState } from "react";
import type { AgentationProps } from "../vendor/agentation/dist/index.mjs";
import {
  FEEDBACK_MODE_LABEL,
  feedbackModeLauncher,
  feedbackModeLauncherLabel,
} from "../lib/feedback-mode.ts";

installDom();
const { act, render, fireEvent, cleanup, waitFor } = await import("@testing-library/react");
const { Agentation } = await import("../vendor/agentation/dist/index.mjs");
afterEach(cleanup);

test("a host launcher controls feedback mode and Escape hides the floating launcher", async () => {
  function ControlledToolbar() {
    const [active, setActive] = useState(false);
    return createElement(
      "div",
      null,
      createElement(
        "button",
        { "aria-label": FEEDBACK_MODE_LABEL, onClick: () => setActive(!active) },
        "Footer launcher",
      ),
      createElement<AgentationProps>(Agentation, {
        active,
        onActiveChange: setActive,
        hideLauncher: true,
        getLauncherElement: feedbackModeLauncher,
      }),
    );
  }
  const view = render(createElement(ControlledToolbar));
  const toolbar = () =>
    document
      .querySelector("agentation-toolbar")
      ?.shadowRoot?.querySelector<HTMLElement>("[data-agentation-toolbar]");
  await waitFor(() => expect(toolbar()?.style.display).toBe("none"));

  // The footer has not been used yet: the keyboard shortcut must still leave
  // that control exempt from annotation targeting on its very first click.
  fireEvent.keyDown(document, { key: "F", shiftKey: true, ctrlKey: true });
  await waitFor(() => expect(toolbar()?.style.display).not.toBe("none"));
  fireEvent.click(view.getByText("Footer launcher"));
  await waitFor(() => expect(toolbar()?.style.display).toBe("none"));

  fireEvent.click(view.getByText("Footer launcher"));
  await waitFor(() => expect(toolbar()?.style.display).not.toBe("none"));

  const exit = document
    .querySelector("agentation-toolbar")
    ?.shadowRoot?.querySelector<HTMLButtonElement>('button[aria-label="Exit"]');
  exit?.focus();
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(toolbar()?.style.display).toBe("none"));
  expect(document.activeElement).toBe(view.getByText("Footer launcher"));

  fireEvent.click(view.getByText("Footer launcher"));
  await waitFor(() => expect(toolbar()?.style.display).not.toBe("none"));
  fireEvent.click(view.getByText("Footer launcher"));
  await waitFor(() => expect(toolbar()?.style.display).toBe("none"));
});

test("Escape that exits feedback mode does not reach the page's own Escape handlers", async () => {
  // bb mounts the toolbar without a portalContainer. The page underneath, such
  // as a Tasks detail view or bb's own back keybinding, listens on window and
  // skips an Escape that is already handled.
  const pageClosed: string[] = [];
  const pageEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) pageClosed.push("closed");
  };
  window.addEventListener("keydown", pageEscape);
  try {
    function ControlledToolbar() {
      const [active, setActive] = useState(true);
      return createElement<AgentationProps>(Agentation, {
        active,
        onActiveChange: setActive,
        hideLauncher: true,
      });
    }
    render(createElement(ControlledToolbar));
    const toolbar = () =>
      document
        .querySelector("agentation-toolbar")
        ?.shadowRoot?.querySelector<HTMLElement>("[data-agentation-toolbar]");
    await waitFor(() => expect(toolbar()?.style.display).not.toBe("none"));

    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(toolbar()?.style.display).toBe("none"));
    expect(pageClosed).toEqual([]);

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(pageClosed).toEqual(["closed"]);
  } finally {
    window.removeEventListener("keydown", pageEscape);
  }
});

test("an initially active toolbar focuses its controls after mounting", async () => {
  render(createElement<AgentationProps>(Agentation, { active: true, hideLauncher: true }));
  await waitFor(() =>
    expect(
      document
        .querySelector("agentation-toolbar")
        ?.shadowRoot?.activeElement?.getAttribute("aria-label"),
    ).toBe("Pause animations"),
  );
});

test("the footer launcher's tooltip shows the toolbar's shortcut and still finds the launcher", () => {
  expect(feedbackModeLauncherLabel("MacIntel")).toBe("Annotate bb UI (⇧ ⌘ F)");
  expect(feedbackModeLauncherLabel("Linux x86_64")).toBe("Annotate bb UI (⌃ ⇧ F)");
  const view = render(
    createElement("button", { "aria-label": feedbackModeLauncherLabel("Linux x86_64") }, "Footer"),
  );
  expect(feedbackModeLauncher()).toBe(view.getByText("Footer"));
});

test("hover identifies page content and excludes launcher children without searching the document", () => {
  const view = render(
    createElement(
      "div",
      null,
      createElement("button", null, "Inspect this"),
      createElement(
        "button",
        { "aria-label": FEEDBACK_MODE_LABEL },
        createElement("span", null, "Launcher"),
      ),
      createElement<AgentationProps>(Agentation, {
        active: true,
        hideLauncher: true,
        getLauncherElement: feedbackModeLauncher,
      }),
    ),
  );
  const root = document.querySelector("agentation-toolbar")!.shadowRoot!;
  const target = view.getByText("Inspect this");
  const launcherIcon = view.getByText("Launcher");
  const hitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => target });
  const queries = vi.spyOn(document, "querySelector");
  try {
    fireEvent.mouseMove(target, { clientX: 20, clientY: 60 });
    expect(root.textContent).toContain("Inspect this");
    fireEvent.mouseMove(launcherIcon);
    expect(root.textContent).not.toContain("Inspect this");
    expect(
      queries.mock.calls.filter(([selector]) => selector.includes(FEEDBACK_MODE_LABEL)),
    ).toHaveLength(0);
  } finally {
    queries.mockRestore();
    if (hitTest) Object.defineProperty(document, "elementFromPoint", hitTest);
    else Reflect.deleteProperty(document, "elementFromPoint");
  }
});

test("a mounted idle toolbar skips scroll updates and still activates from a late iframe", async () => {
  let commits = 0;
  const view = render(
    createElement(
      Profiler,
      {
        id: "toolbar",
        onRender: () => {
          commits += 1;
        },
      },
      createElement<AgentationProps>(Agentation, { hideLauncher: true }),
    ),
  );
  const root = document.querySelector("agentation-toolbar")!.shadowRoot!;
  const toolbar = root.querySelector<HTMLElement>("[data-agentation-toolbar]")!;
  expect(toolbar.style.display).toBe("none");
  const idle = commits;
  fireEvent.scroll(view.container);
  expect(commits).toBe(idle);

  const leaf = document.createElement("span");
  const search = vi.spyOn(leaf, "querySelector");
  const wrapper = document.createElement("div");
  const frame = document.createElement("iframe");
  wrapper.append(frame);
  await act(async () => {
    const loaded = new Promise<void>((resolve) =>
      frame.addEventListener("load", () => resolve(), { once: true }),
    );
    view.container.append(leaf, wrapper);
    await loaded;
  });
  expect(search).not.toHaveBeenCalled();
  search.mockRestore();
  fireEvent.keyDown(frame.contentDocument!.body, { key: "F", ctrlKey: true, shiftKey: true });
  expect(toolbar.style.display).not.toBe("none");
  const active = commits;
  fireEvent.scroll(view.container);
  expect(commits).toBeGreaterThan(active);
  view.unmount();
});
