import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { installReactDom } from "./helpers.ts";

installReactDom();
const { cleanup, configure, render } = await import("@testing-library/react");
const { createElement, Suspense } = await import("react");
const { useStableThreads } = await import("../hooks/use-stable-threads.ts");

type Thread = PluginSidebarThread;

function thread(id: string, title: string): Thread {
  return { id, title, tags: ["a"] } as unknown as Thread;
}

/** Simulate a full refresh that replaces even unchanged objects. */
function rebuilt(threads: readonly Thread[]): Thread[] {
  return threads.map((entry) => structuredClone(entry));
}

let renders = 0;
let returned: readonly Thread[] = [];
function record(list: readonly Thread[]) {
  renders += 1;
  returned = list;
}

function Probe({
  threads,
  onRender,
}: {
  threads: readonly Thread[];
  onRender: (list: readonly Thread[]) => void;
}) {
  onRender(useStableThreads(threads));
  return null;
}

function mount(threads: readonly Thread[]) {
  return render(createElement(Probe, { threads, onRender: record }));
}

/** Render passes and the returned list for one new input. */
function feed(view: ReturnType<typeof render>, threads: readonly Thread[]) {
  const before = renders;
  view.rerender(createElement(Probe, { threads, onRender: record }));
  return { passes: renders - before, list: returned };
}

beforeEach(() => {
  configure({ reactStrictMode: false });
  renders = 0;
});

afterEach(cleanup);

describe("useStableThreads", () => {
  it("returns the stored list for a rebuilt but equal list, in one pass", () => {
    const first = [thread("a", "A"), thread("b", "B")];
    const view = mount(first);
    assert.equal(renders, 1);
    const mounted = returned;

    for (let round = 0; round < 3; round++) {
      const next = feed(view, rebuilt(first));
      assert.equal(next.passes, 1);
      assert.equal(next.list, mounted);
    }
  });

  it("keeps unchanged threads across a rename in one pass", () => {
    const view = mount([thread("a", "A"), thread("b", "B")]);
    const [keptA] = returned;

    const changed = feed(view, [thread("a", "A"), thread("b", "Renamed")]);
    assert.equal(changed.passes, 1);
    assert.equal(changed.list[0], keptA);
    assert.equal(changed.list[1]?.title, "Renamed");

    // The stored list is now the changed one: an equal rebuild costs no extra pass.
    const settled = feed(view, rebuilt(changed.list));
    assert.equal(settled.passes, 1);
    assert.equal(settled.list, changed.list);
  });

  it("keeps the committed identities when a replacement suspends", () => {
    const pending = new Promise<never>(() => {});
    function PendingProbe({ threads, suspend }: { threads: Thread[]; suspend: boolean }) {
      record(useStableThreads(threads));
      if (suspend) throw pending;
      return null;
    }
    const renderList = (threads: Thread[], suspend = false) =>
      createElement(
        Suspense,
        { fallback: null },
        createElement(PendingProbe, { threads, suspend }),
      );
    const first = [thread("a", "A")];
    const view = render(renderList(first));
    const mounted = returned;
    view.rerender(renderList([thread("b", "B")], true));
    assert.equal(returned[0]?.id, "b");
    view.rerender(renderList(rebuilt(first)));
    assert.equal(returned, mounted);
  });

  it("handles duplicate ids in one pass", () => {
    const twice = [thread("t", "First"), thread("t", "Second"), thread("u", "U")];
    const view = mount(twice);

    let input: readonly Thread[] = twice;
    for (let round = 0; round < 3; round++) {
      input = rebuilt(twice);
      const next = feed(view, input);
      assert.equal(next.passes, 1);
      assert.deepEqual(
        next.list.map((entry) => entry.title),
        ["First", "Second", "U"],
      );
    }
    // Re-rendering with the same input array computes nothing new.
    const last = returned;
    const same = feed(view, input);
    assert.equal(same.passes, 1);
    assert.equal(same.list, last);
  });
});
