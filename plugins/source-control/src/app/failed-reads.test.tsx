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
import { checkoutWorkTag, checkoutWorkKey } from "../core/checkout-work.ts";
import { changeTag, threadTag } from "../core/ids.ts";
import { ChangeDirective } from "./chat-card.tsx";
import { FindingsCard } from "./findings-card.tsx";
import { FixDialog } from "./fix-dialog.tsx";
import { ChangeGroup } from "./group-card.tsx";
import { LandedDirective } from "./landed-card.tsx";
import { UncommittedDiff } from "./file-cards.tsx";
import { OtherMachinesCard } from "./other-machines.tsx";
import { SendControls, useSendControls } from "./send.tsx";

installJsdomShims();
const app = await loadPluginApp(() => import("./app.tsx"));
const Tab = app.tabs.find((each) => each.id === "changes")!.component as ComponentType<any>;

type Which = "a" | "b" | "c";
const NONE = { read: null, problem: null };
const OFFLINE = { kind: "host-offline", host: "studio-mac" } as const;
const FAILED = { kind: "failed", site: "GitHub", detail: "HTTP 502" } as const;
const keyOf = (which: Which) => makeKey(`scott/branch-${which}`);
const detailOf = (key: ReturnType<typeof makeKey>, extra = {}) =>
  makeChangeDetail({ row: makeChangeRow({ key, branch: "scott/x" }), ...extra });
const unreadReview = makeChangeReview({ forge: { at: null, problem: null } });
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

test.each(SURFACES)("%s goes back to loading while it is tried again", async (...surface) => {
  const [, method, draw, says, good] = surface;
  const on = mountOn(method, draw, good);
  await waitFor(() => expect(on.calls.length).toBeGreaterThan(0));
  await act(async () => {});
  on.answer(rejected);
  await on.show("b");
  await waitFor(() => expect(on.slot.container.textContent).toMatch(says));
  on.answer(held);
  const before = on.calls.length;
  // The last one: a group's own Retry is under its cards'.
  fireEvent.click(on.slot.getAllByRole("button", { name: /Try again|Retry/ }).at(-1)!);
  await waitFor(() => expect(on.calls.length).toBeGreaterThan(before));
  await act(async () => {});
  expect(on.slot.container.textContent).not.toMatch(says);
  expect(pulse(on.slot.container)).not.toBeNull();
});

test("an answer still being read, or a checkout GitHub has not answered for, is none once the read fails", async () => {
  const path = "/work/api";
  const unread = makeCheckoutChange({ forge: NONE });
  const cases = [
    ["changeForThread", {}, { state: "pending" }, threadTag("thread-a")],
    [
      "changeForThread",
      {},
      makeCheckoutChange({ local: NONE, forge: NONE }),
      threadTag("thread-a"),
    ],
    [
      "workAtCheckout",
      { path },
      { row: unread, reviewable: false },
      checkoutWorkTag(checkoutWorkKey({ threadId: "thread-a", path, branch: null })),
    ],
    ...[{ state: "pending" }, detailOf(keyOf("a"), { forge: { state: "unread" } })].map(
      (answer) =>
        [
          "changeDetail",
          { key: encodeURIComponent(keyOf("a")), revision: "c0ffee1" },
          answer,
          changeTag(keyOf("a")),
        ] as const,
    ),
  ] as const;
  for (const [method, attributes, answer, tag] of cases) {
    let fail = false;
    const slot = renderSourceControl(() => card(attributes as Record<string, string>), {}, {
      ...base,
      [method]: ({ keys }: { keys: string[] }) => (fail ? rejected() : mapKeys(keys, answer)),
    } as Partial<Handlers>);
    await act(async () => {});
    expect(slot.getByTestId("sc-card-loading")).toBeTruthy();
    fail = true;
    await slot.experimental_invalidateRpc([tag]).catch(() => undefined);
    expect((await slot.findByTestId("sc-card-failed")).textContent).toContain("The read failed.");
    cleanup();
  }
});

test("Send says nothing of another change's failed review", async () => {
  function Send({ which }: { which: Which }) {
    return (
      <SendControls
        controls={useSendControls(keyOf(which), 482, "c0ffee1")}
        isDraft={false}
        size="row"
      />
    );
  }
  const on = mountOn("reviewForChange", (which) => <Send which={which} />, undefined);
  const send = () => on.slot.getByTestId("sc-send") as HTMLButtonElement;
  await waitFor(() => expect(send().disabled).toBe(false));
  on.answer(rejected);
  await on.show("b");
  await waitFor(() => expect(send().disabled).toBe(false));
  on.answer(held);
  await on.show("c");
  await act(async () => {});
  expect(send().disabled).toBe(true);
  expect(pulse(send())).not.toBeNull();
});

test("a hidden tab, which reads nothing yet, takes no other thread's failure for its own", async () => {
  const slot = renderSourceControl(
    () => (
      <>
        <Tab threadId="thread-a" environment={{ id: "env" }} />
        {card({}, "thread-b")}
      </>
    ),
    {},
    { ...base, changeForThread: rejected },
    { tabVisible: false },
  );
  await slot.findByTestId("sc-card-failed");
  await act(async () => {});
  expect(slot.queryByTestId("sc-failed")).toBeNull();
  expect(slot.getByTestId("sc-loading")).toBeTruthy();
});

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

test("findings that are not on screen take no other change's failure", async () => {
  const findings = (which: Which, visible: boolean) => (
    <div data-testid={which}>
      <FindingsCard
        changeKey={keyOf(which)}
        threadId="thread-a"
        head="c0ffee1"
        forge="read"
        visible={visible}
      />
    </div>
  );
  const slot = renderSourceControl(
    () => (
      <>
        {findings("a", false)}
        {findings("b", true)}
      </>
    ),
    {},
    { ...base, reviewForChange: rejected },
  );
  await waitFor(() => expect(slot.getByTestId("b").textContent).toMatch(/Couldn't read/));
  expect(slot.getByTestId("a").textContent).not.toMatch(/Couldn't read/);
  expect(pulse(slot.getByTestId("a"))).not.toBeNull();
});

test("a card with no change to read offers no Retry for another card's failure", async () => {
  const slot = renderSourceControl(
    () => (
      <>
        <ChangeGroup threadId="thread-a" items={[{ id: "n", note: "No pull request found." }]} />
        {card({ key: encodeURIComponent(keyOf("b")), revision: "c0ffee1" })}
      </>
    ),
    {},
    { ...base, changeDetail: rejected },
  );
  await slot.findByTestId("sc-card-failed");
  await act(async () => {});
  expect(slot.queryByRole("button", { name: "Retry reading changes" })).toBeNull();
});

test("a card keeps its checks when another change's could not be read", async () => {
  const passed = {
    read: {
      value: {
        head: "c0ffee1",
        rows: [
          {
            name: "lint",
            workflow: null,
            outcome: "passed",
            url: null,
            startedAt: null,
            completedAt: null,
          },
        ],
        more: false,
      },
      at: 1,
    },
    problem: null,
  };
  const draw = (which: Which) =>
    card({ key: encodeURIComponent(keyOf(which)), revision: "c0ffee1" });
  let answer: () => unknown = () => null;
  function Two() {
    const [which, setWhich] = useState<Which>("a");
    return (
      <>
        <button type="button" onClick={() => setWhich((now) => (now === "a" ? "b" : "a"))}>
          swap
        </button>
        <div key={which}>{draw(which)}</div>
      </>
    );
  }
  const slot = renderSourceControl(Two, {}, {
    ...base,
    changeDetail: ({ keys }: { keys: string[] }) =>
      Object.fromEntries(
        keys.map((key) => [
          key,
          makeChangeDetail({
            row: makeChangeRow({ key: key as never, number: 482, state: "open" }),
            head: "c0ffee1",
          }),
        ]),
      ),
    checksForChange: ({ keys }: { keys: string[] }) => answer() ?? mapKeys(keys, passed),
  } as never);
  const badge = () => slot.container.querySelector('[data-testid="sc-card-checks"]');
  await waitFor(() => expect(badge()).not.toBeNull());
  answer = rejected;
  fireEvent.click(slot.getByText("swap"));
  await waitFor(() =>
    expect(slot.inspection.rpcCalls!.filter((c) => c.method === "checksForChange")).toHaveLength(2),
  );
  await act(async () => {});
  answer = held;
  fireEvent.click(slot.getByText("swap"));
  await waitFor(() => expect(badge()).not.toBeNull());
});

test("the tab's Try again on a checkout that could not be read goes back to loading", async () => {
  const again = deferred<{ ok: true }>();
  const row = makeCheckoutChange({ local: { read: null, problem: OFFLINE } });
  const slot = renderSourceControl(
    Tab,
    { threadId: "thread-a", environment: { id: "env" } },
    {
      changeForThread: ({ keys }) => mapKeys(keys, row),
      refreshThread: () => again.promise,
    },
  );
  await slot.findByTestId("sc-failed");
  fireEvent.click(slot.getByRole("button", { name: "Try again" }));
  expect(await slot.findByTestId("sc-loading")).toBeTruthy();
  expect(slot.queryByTestId("sc-failed")).toBeNull();
  await act(async () => again.resolve({ ok: true }));
  expect(await slot.findByTestId("sc-failed")).toBeTruthy();
});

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

test("Fix failing checks goes back to loading when a refused prompt is tried again", async () => {
  let answer: () => unknown = () => ({ ok: false, message: "The logs are gone." });
  renderSourceControl(
    FixDialog as never,
    {
      target: {
        changeKey: keyOf("a"),
        head: "c0ffee1",
        checks: [{ id: "1", name: "lint", outcome: "failed" }],
      },
      onClose: () => {},
    } as never,
    { fixChecksPrompt: (() => answer()) as never },
  );
  const body = within(document.body);
  await body.findByText("The logs are gone.");
  answer = held;
  fireEvent.click(body.getByRole("button", { name: "Try again" }));
  expect(await body.findByLabelText("Fetching the failing logs")).toBeTruthy();
  expect(body.queryByText("The logs are gone.")).toBeNull();
});

test("the findings stop loading when GitHub's comments could not be read", async () => {
  const slot = renderSourceControl(
    FindingsCard as never,
    {
      changeKey: keyOf("a"),
      threadId: "thread-a",
      head: null,
      forge: "unread",
      visible: true,
    } as never,
    {
      reviewForChange: ({ keys }) =>
        mapKeys(keys, { ...unreadReview, forge: { at: null, problem: FAILED } }),
    },
  );
  await waitFor(() => expect(pulse(slot.container)).toBeNull());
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

test("several changes offer Ship all only once GitHub answered for each", async () => {
  const keys = [keyOf("a"), keyOf("b")];
  let unread = [...keys];
  const slot = renderSourceControl(
    ChangeGroup,
    {
      threadId: "thread-a",
      items: keys.map((key) => ({ id: key, entry: { key, revision: "c0ffee1" } })),
    },
    {
      ...base,
      changeDetail: ({ keys: asked }) =>
        Object.fromEntries(
          asked.map((key) => [
            key,
            detailOf(
              key as ReturnType<typeof makeKey>,
              unread.includes(key as never) ? { forge: { state: "unread" } } : {},
            ),
          ]),
        ),
    },
  );
  await waitFor(() => expect(slot.getAllByTestId("sc-card-loading")).toHaveLength(2));
  for (const left of [[keyOf("b")], []]) {
    expect(slot.getByTestId("sc-group-reading")).toBeTruthy();
    expect(slot.queryByTestId("sc-group-ship")).toBeNull();
    unread = left;
    await slot.experimental_invalidateRpc(keys.map(changeTag));
  }
  expect((await slot.findByTestId("sc-group-ship")).textContent).toContain("Ship all 2");
});

test("a change bb does not know has no review to read", async () => {
  const slot = renderSourceControl(
    () => card({ key: encodeURIComponent(keyOf("a")), revision: "c0ffee1" }),
    {},
    { ...base, changeDetail: ({ keys }) => mapKeys(keys, { state: "missing", problem: null }) },
  );
  await slot.findByTestId("sc-card-missing");
  const watched = () => slot.inspection.rpcCalls!.filter((c) => c.method === "reviewForChange");
  const before = watched().length;
  await slot.experimental_invalidateRpc(null);
  expect(watched()).toHaveLength(before);
});
