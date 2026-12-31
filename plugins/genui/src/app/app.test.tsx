// @vitest-environment jsdom
// What each surface GenUI registers shows before bb has answered anything.
import { useLayoutEffect, useState, type FunctionComponent } from "react";
import { act, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { rememberHeight } from "./block/reservedHeight";

type Slot = ReturnType<typeof renderSlot>;
let app: Awaited<ReturnType<typeof loadPluginApp>>;
const slots: Slot[] = [];
beforeAll(async () => {
  app = await loadPluginApp(() => import("./app"));
}, 60_000);
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    value: () => ({ cancel() {}, finished: Promise.resolve() }),
  });
  Object.defineProperty(Element.prototype, "scrollTo", { configurable: true, value: () => {} });
  // jsdom has no CSS object.
  vi.stubGlobal("CSS", { supports: () => false, escape: (value: string) => value });
});
afterEach(() => {
  for (const slot of slots.splice(0)) slot.lifecycle.unmount();
  vi.unstubAllGlobals();
});
async function unanswered(registration: object, props: object, options = {}) {
  const slot = await mountUnanswered(renderSlot as never, registration, props, options);
  slots.push(slot as unknown as Slot);
  return slot as unknown as Slot;
}
const STORED = { source: 'Metric("Requests", "18.2k")', language: "ui", order: 1 };
const message = { id: "msg_1", threadId: "thr_1", turnId: "turn_1", projectId: "proj_1" };

it("a reply's block claims nothing before its data arrives", async () => {
  const code =
    'Card("Work", [Changes(), Commits(), Threads(), Environments(), Table(["a"], Load("a.json")), Plugins(["genui"])])';
  const slot = await unanswered(app.codeFenceRenderers[0]!, {
    language: "ui",
    status: "closed",
    code,
    index: 0,
    message,
    Original: () => null,
  });
  expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
});

it("a stored UI holds the height it had, and is there at once the next time", async () => {
  rememberHeight("bb.genui.state:storedui01", 600, 333);
  const props = (id: string) => ({
    attributes: { id },
    source: `::ui{id="${id}"}`,
    message,
    openWorkspaceFile: null,
  });
  const first = await unanswered(app.messageDirectives[0]!, props("storedui01"));
  const placeholder = first.container.querySelector<HTMLElement>(".animate-pulse")!;
  expect(placeholder.style.height).toBe("333px");

  const get_ui = vi.fn(async () => STORED);
  const read = await unanswered(app.messageDirectives[0]!, props("storedui02"), {
    rpc: { get_ui },
  });
  expect(read.container.textContent).toContain("18.2k");
  await act(async () => read.lifecycle.unmount());
  slots.splice(slots.indexOf(read), 1);
  const again = renderSlot(
    app.messageDirectives[0]! as never,
    props("storedui02") as never,
    {
      pluginId: "genui",
      rpc: { get_ui },
      sdk: {
        subscribe: () => () => {},
        threads: { conversationOutline: () => new Promise(() => {}) },
      },
    } as never,
  );
  slots.push(again);
  expect(again.container.textContent).toContain("18.2k");
  expect(get_ui).toHaveBeenCalledTimes(1);
});

it("a copy of a stored UI shows it when the first copy reads it as the second appears", async () => {
  const Directive = app.messageDirectives[0]!.component as unknown as FunctionComponent<object>;
  let answer!: (ui: typeof STORED) => void;
  const get_ui = vi.fn(() => new Promise<typeof STORED>((resolve) => (answer = resolve)));
  // The answer lands after the second copy rendered and before its effects run.
  function Copies(props: object) {
    const [second, setSecond] = useState(false);
    useLayoutEffect(() => {
      if (second) answer(STORED);
    }, [second]);
    return (
      <>
        <button type="button" onClick={() => setTimeout(() => setSecond(true))}>
          Show another
        </button>
        <Directive {...props} />
        {second ? <Directive {...props} /> : null}
      </>
    );
  }
  const slot = await unanswered(
    { component: Copies },
    { attributes: { id: "storedui03" }, source: "", message, openWorkspaceFile: null },
    { rpc: { get_ui } },
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  slot.container.querySelector("button")!.click();
  await waitFor(() => expect(slot.container.textContent!.match(/18\.2k/g)).toHaveLength(2));
  expect(get_ui).toHaveBeenCalledTimes(1);
});

it("the gallery claims nothing before its examples are listed", async () => {
  const slot = await unanswered(app.navPanels[0]!, { subPath: "" });
  expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
  const added = await unanswered(app.navPanels[0]!, { subPath: "AddedAfterTheBuild" });
  expect(added.container.querySelector('[aria-label="Loading the example"]')).not.toBeNull();
});

it("a ::ui line asks for its UI as its own thread, and shows an app too", async () => {
  const get_ui = vi.fn(async () => ({ ...STORED, source: "<p>Hi</p>", language: "app" }));
  const slot = await unanswered(
    app.messageDirectives[0]!,
    { attributes: { id: "storedapp1" }, source: "", message, openWorkspaceFile: null },
    { rpc: { get_ui } },
  );
  expect(get_ui).toHaveBeenCalledWith({ threadId: "thr_1", id: "storedapp1" });
  expect(slot.container.querySelector("iframe")).not.toBeNull();
});

it("one thread's copy of a ::ui line never answers from another's", async () => {
  const get_ui = vi.fn(async ({ threadId }: { threadId: string }) =>
    threadId === "thr_1" ? STORED : null,
  );
  const show = (threadId: string) =>
    unanswered(
      app.messageDirectives[0]!,
      {
        attributes: { id: "storedui04" },
        source: "",
        message: { ...message, threadId },
        openWorkspaceFile: null,
      },
      { rpc: { get_ui } },
    );
  expect((await show("thr_1")).container.textContent).toContain("18.2k");
  const other = await show("thr_2");
  expect(other.container.textContent).toBe("This UI is no longer available.");
  expect(get_ui).toHaveBeenCalledTimes(2);
});

it("a ::ui line that couldn't load shimmers again on a retry", async () => {
  const { read, retry } = failedRead();
  const slot = renderSlot(
    app.messageDirectives[0]! as never,
    { attributes: { id: "storedui05" }, source: "", message, openWorkspaceFile: null } as never,
    { rpc: { get_ui: read } } as never,
  );
  slots.push(slot);
  await waitFor(() => expect(slot.container.textContent).toContain("couldn't be loaded"));
  await retry(slot.container, "Try again");
  expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
});

it("copies of a ::ui line share one read, and a line without a UI is asked for once", async () => {
  const Directive = app.messageDirectives[0]!.component as unknown as FunctionComponent<object>;
  const get_ui = vi.fn(async () => null);
  const props = { attributes: { id: "storedui06" }, source: "", message, openWorkspaceFile: null };
  const mount = async () => {
    const slot = await unanswered(
      { component: () => [1, 2, 3].map((key) => <Directive key={key} {...props} />) },
      {},
      { rpc: { get_ui } },
    );
    expect(slot.container.textContent!.match(/no longer available/g)).toHaveLength(3);
    return slot;
  };
  const first = await mount();
  await act(async () => first.lifecycle.unmount());
  slots.splice(slots.indexOf(first), 1);
  await mount();
  expect(get_ui).toHaveBeenCalledTimes(1);
});
