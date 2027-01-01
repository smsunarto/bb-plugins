// @vitest-environment jsdom
/**
 * When a surface says its read failed: only once its own key's read has ended with no answer and no
 * retry runs. bb keeps one error for all the keys of a keyed read, so each case has read another key first.
 */
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { createElement, useState, type ComponentType } from "react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import {
  deferred,
  makeChangeDetail,
  makeChangeReview,
  makeChangeRow,
  makeCheckoutChange,
  makeKey,
  mapKeys,
} from "../../test/builders.ts";
import {
  renderSourceControl,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../test/review-harness.ts";
import { installJsdomShims } from "../../test/jsdom.ts";
import { threadTag } from "../core/ids.ts";
import { ChangeDirective } from "./chat-card.tsx";
import { FindingsCard } from "./findings-card.tsx";
import { ChangeGroup } from "./group-card.tsx";
import { LandedDirective } from "./landed-card.tsx";
import { UncommittedDiff } from "./file-cards.tsx";
import { OtherMachinesCard } from "./other-machines.tsx";

installJsdomShims();
const app = await loadPluginApp(() => import("./app.tsx"));
const Tab = app.tabs.find((each) => each.id === "changes")!.component as ComponentType<any>;

type Which = "a" | "b" | "c";
const NONE = { read: null, problem: null };
const FAILED = { kind: "failed", site: "GitHub", detail: "HTTP 502" } as const;
const keyOf = (which: Which) => makeKey(`scott/branch-${which}`);
const detailOf = (key: ReturnType<typeof makeKey>, extra = {}) =>
  makeChangeDetail({ row: makeChangeRow({ key, branch: "scott/x" }), ...extra });
const card = (attributes: Record<string, string>, threadId = "thread-a") => (
  <ChangeDirective
    {...({
      attributes,
      source: "",
      message: { id: "m1", threadId, turnId: null, projectId: null },
      openWorkspaceFile: null,
    } as any)}
  />
);
const pulse = (root: Element) => root.querySelector(".animate-pulse");
const base: Partial<Handlers> = {
  changeForThread: ({ keys }) => mapKeys(keys, makeCheckoutChange()),
  changeDetail: ({ keys }) =>
    Object.fromEntries(keys.map((key) => [key, detailOf(key as ReturnType<typeof makeKey>)])),
  checksForChange: ({ keys }) => mapKeys(keys, NONE),
  reviewForChange: ({ keys }) => mapKeys(keys, makeChangeReview()),
  publishRequests: () => ({ requests: [] }),
};

beforeEach(() => {
  localStorage.clear();
  resetReviewStores();
});
afterEach(cleanup);

/** Each surface by which of three keys it reads, the read it makes, and what it says when that failed. */
const SURFACES: [
  name: string,
  method: keyof Handlers,
  draw: (which: Which) => React.ReactNode,
  says: RegExp,
  good?: object,
][] = [
  [
    "the tab",
    "changeForThread",
    (which) => createElement(Tab, { threadId: `thread-${which}`, environment: { id: "env" } }),
    /Couldn't read this checkout/,
  ],
  [
    "a change's card",
    "changeDetail",
    (which) => card({ key: encodeURIComponent(keyOf(which)), revision: "c0ffee1" }),
    /Couldn't read this change/,
  ],
  ["a thread's card", "changeForThread", (which) => card({}, `thread-${which}`), /Couldn't read/],
  [
    "a checkout's card",
    "workAtCheckout",
    (which) => card({ path: `/work/${which}` }),
    /Couldn't read this checkout/,
    { row: makeCheckoutChange(), reviewable: false },
  ],
  [
    "a pull request's card",
    "legacyChange",
    (which) => card({ pr: `acme/api#${which.charCodeAt(0)}` }),
    /Could not look up/,
    { key: keyOf("a"), problem: null },
  ],
  [
    "several changes' card",
    "changeDetail",
    (which) => (
      <ChangeGroup
        threadId="thread-a"
        items={[{ id: which, entry: { key: keyOf(which), revision: "c0ffee1" } }]}
      />
    ),
    /could not be read/,
  ],
  [
    "the findings",
    "reviewForChange",
    (which) => (
      <FindingsCard
        changeKey={keyOf(which)}
        threadId="thread-a"
        head="c0ffee1"
        forge="read"
        visible
      />
    ),
    /Couldn't read the findings/,
  ],
];

function mountOn(
  method: keyof Handlers,
  draw: (which: Which) => React.ReactNode,
  good: object | undefined,
) {
  let answer: () => unknown = () => null;
  const calls: number[] = [];
  function Switcher() {
    const [which, setWhich] = useState<Which>("a");
    return (
      <>
        {(["b", "c"] as const).map((next) => (
          <button key={next} type="button" onClick={() => setWhich(next)}>
            to {next}
          </button>
        ))}
        <div key={which}>{draw(which)}</div>
      </>
    );
  }
  const slot = renderSourceControl(Switcher, {}, {
    ...base,
    [method]: (input: any, ...rest: any[]) => {
      calls.push(1);
      return answer() ?? (good ? mapKeys(input.keys, good) : (base[method] as any)(input, ...rest));
    },
  } as Partial<Handlers>);
  return {
    slot,
    calls,
    answer: (next: () => unknown) => (answer = next),
    show: (which: Which) =>
      act(async () => void fireEvent.click(slot.getByRole("button", { name: `to ${which}` }))),
  };
}
const held = () => new Promise(() => {});
const rejected = () => Promise.reject(new Error("The read failed."));

test.each(SURFACES)(
  "%s says its own read failed, and never another's",
  async (_, method, draw, says, good) => {
    const on = mountOn(method, draw, good);
    await waitFor(() => expect(on.calls.length).toBeGreaterThan(0));
    await act(async () => {});
    on.answer(rejected);
    await on.show("b");
    await waitFor(() => expect(on.slot.container.textContent).toMatch(says));
    // Another key's first read, still running: the failure is not its own.
    on.answer(held);
    await on.show("c");
    await act(async () => {});
    expect(on.slot.container.textContent).not.toMatch(says);
    expect(pulse(on.slot.container)).not.toBeNull();
  },
);

/** Puts what is inside `[data-testid=name]` on or off screen, which jsdom cannot tell. */
function fakeScreen() {
  const watched = new Map<Element, (on: boolean) => void>();
  globalThis.IntersectionObserver = class {
    private readonly tell: (entries: { target: Element; isIntersecting: boolean }[]) => void;
    constructor(tell: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
      this.tell = tell;
    }
    observe(element: Element) {
      watched.set(element, (on) => this.tell([{ target: element, isIntersecting: on }]));
    }
    unobserve(element: Element) {
      watched.delete(element);
    }
    disconnect() {}
  } as never;
  return (name: string, on: boolean) =>
    act(async () => {
      for (const [element, tell] of watched)
        if (element.closest("[data-testid]")?.getAttribute("data-testid") === name) tell(on);
    });
}

test.each([
  ["changeDetail", "sc-card-loading", /Couldn't read this change/],
  ["reviewForChange", "sc-card-loading", /Couldn't read the findings/],
] as const)(
  "a card scrolled away takes no other card's failed %s, and keeps its own",
  async (method, loading, says) => {
    const before = globalThis.IntersectionObserver;
    const screen = fakeScreen();
    try {
      const first = deferred<never>();
      let answer: () => Promise<never> = () => first.promise;
      const slot = renderSourceControl(
        () => (
          <>
            {(["a", "b", "c"] as const).map((which) => (
              <div key={which} data-testid={which}>
                {card({ key: encodeURIComponent(keyOf(which)), revision: "c0ffee1" })}
              </div>
            ))}
          </>
        ),
        {},
        { ...base, [method]: () => answer() } as Partial<Handlers>,
      );
      const at = (which: Which) => within(slot.getByTestId(which));
      // Seen while its read ran, then scrolled away before it answered.
      await screen("a", true);
      await screen("a", false);
      answer = rejected as never;
      await screen("b", true);
      await act(async () => first.reject(new Error("The read failed.")));
      await waitFor(() => expect(slot.getByTestId("b").textContent).toMatch(says));
      expect(slot.getByTestId("a").textContent).not.toMatch(says);
      expect(at("a").getByTestId(loading)).toBeTruthy();
      // A failed card scrolled away stays as it was drawn while another is read.
      await screen("b", false);
      answer = held as never;
      await screen("c", true);
      await act(async () => {});
      expect(slot.getByTestId("b").textContent).toMatch(says);
      expect(at("c").getByTestId(loading)).toBeTruthy();
    } finally {
      globalThis.IntersectionObserver = before;
    }
  },
);

test("the Merged card's Retry checks again: no verdict, and no Settle anyway, until it answers", async () => {
  let answer: () => unknown = () => ({ ok: false, message: "GitHub said no.", away: false });
  const thread = { id: "thread-a", projectId: "p", archivedAt: null, workEnvironmentIds: [] };
  const slot = renderSourceControl(
    LandedDirective,
    {
      attributes: { prs: "acme/api#42" },
      source: "",
      message: { id: "m1", threadId: "thread-a", turnId: null, projectId: null },
      openWorkspaceFile: null,
    } as any,
    { landedCard: (() => answer()) as never },
    { threads: { "thread-a": { status: "ready", thread } } } as any,
  );
  await slot.findByText("Couldn't check");
  answer = held;
  fireEvent.click(slot.getByRole("button", { name: "Retry checking merged work" }));
  expect((await slot.findByLabelText("Checking")).className).toContain("animate-pulse");
  expect(slot.container.textContent).not.toMatch(/Couldn't check|GitHub said no/);
  for (const button of slot.queryAllByRole("button"))
    expect((button as HTMLButtonElement).disabled).toBe(true);
});

test("a file whose diffs could not be read again is not said to be gone", async () => {
  let answer: () => unknown = () => ({ ok: true, value: { files: [] } });
  const slot = renderSourceControl(
    UncommittedDiff,
    { threadId: "thread-a", path: "src/b.ts" },
    { patches: (() => answer()) as never },
  );
  await slot.findByText(/no uncommitted change now/);
  answer = rejected;
  await slot.experimental_invalidateRpc([threadTag("thread-a")]).catch(() => undefined);
  expect(await slot.findByText("The read failed.")).toBeTruthy();
  expect(slot.queryByText(/no uncommitted change now/)).toBeNull();
});

test("another machine is loading while one of its checkouts has neither an answer nor a failure", async () => {
  const paths = ["/w/a", "/w/b"];
  const hosts = [
    {
      hostId: "host-b",
      name: "build-linux",
      checkouts: paths.map((path) => ({ path, repo: null, unread: true })),
    },
  ];
  const failed = (path: string) => ({ path, problem: FAILED, at: null });
  for (const read of [null, { rows: [], at: 1 }]) {
    let checkouts = [failed("/w/a")];
    const slot = renderSourceControl(
      OtherMachinesCard as never,
      { hostId: "host-a", repo: "acme/api", changeKey: null, now: 1, className: "" } as never,
      {
        checkoutHosts: () => ({ hosts }),
        hostChanges: ({ keys }: { keys: string[] }) =>
          mapKeys(keys, { read, problem: null, checkouts }),
      } as never,
    );
    fireEvent.click(await slot.findByRole("button", { name: /Other machines/ }));
    await waitFor(() => expect(slot.container.textContent).toContain("Reading from GitHub failed"));
    expect(pulse(slot.container)).not.toBeNull();
    checkouts = paths.map(failed);
    await slot.experimental_invalidateRpc(null);
    await waitFor(() => expect(pulse(slot.container)).toBeNull());
    cleanup();
  }
});
