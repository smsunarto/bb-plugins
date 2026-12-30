import { afterEach, expect, test } from "vite-plus/test";
import type { AnnotationRouting, StoredAnnotation } from "../lib/afs.ts";
import { installAgentationDom, makeStoredAnnotation } from "./fixtures.ts";

installAgentationDom();

const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { act, cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { mountUnanswered } = await import("@bb-plugins/testing/unanswered");
const { AnnotationPanel, AnnotationPanelHeader } =
  await import("../components/annotation-panel.tsx");

afterEach(cleanup);

function annotation(overrides: Partial<StoredAnnotation> = {}): StoredAnnotation {
  return makeStoredAnnotation({
    element: '<RovingFocusGroupCollectionItemSlot.Slot> <Primitive.span> button "Dismissed"',
    elementPath: "main > div > button:nth-child(3)",
    reactComponents: "<RovingFocusGroupCollectionItemSlot.Slot> <Primitive.span>",
    bb: {
      route: "/projects/proj_1/threads/thr_src",
      routeLabel: "thread thr_src",
      threadId: "thr_src",
      projectId: "proj_1",
      pluginId: "agentation",
      surface: "navPanel",
    },
    ...overrides,
  });
}

function render(rpc: Record<string, (input: unknown) => unknown>) {
  return renderSlot({ component: AnnotationPanel }, {}, { pluginId: "agentation", rpc });
}

test("a card leads with the comment and names its element and thread for people", async () => {
  const assigned: AnnotationRouting = {
    annotationId: "ann_1",
    updatedAt: "2026-10-23T00:00:00.000Z",
    state: "assigned",
    threadId: "thr_dst",
    dispatchId: "dsp_1",
  };
  const slot = render({
    listAnnotations: () => ({ annotations: [annotation()], routings: { ann_1: assigned } }),
    resolveThreadTitles: () => ({
      threadTitles: { thr_src: "Critique agentation", thr_dst: "Fix filters" },
    }),
  });

  await waitFor(() =>
    expect(slot.queryByRole("heading", { name: "Critique agentation" })).not.toBeNull(),
  );
  expect(slot.getByText('button "Dismissed"')).not.toBeNull();
  expect(slot.getByText("sent to Fix filters")).not.toBeNull();
  expect(slot.container.textContent).not.toContain("thr_src");
  expect(slot.container.textContent).not.toContain("thr_dst");

  // The selector and React chain wait behind a closed Details disclosure.
  const details = slot.container.querySelector("details");
  expect(details?.open).toBe(false);
  expect(details?.textContent).toContain("main > div > button:nth-child(3)");

  // An assigned annotation takes a reply, and its field has a name.
  expect(slot.getByRole("textbox", { name: "Reply in the assigned thread" })).not.toBeNull();
});

test("an annotation waiting in staging has no dead reply field", async () => {
  const staged: AnnotationRouting = {
    annotationId: "ann_1",
    updatedAt: "2026-10-23T00:00:00.000Z",
    state: "staged",
  };
  const slot = render({
    listAnnotations: () => ({ annotations: [annotation()], routings: { ann_1: staged } }),
    resolveThreadTitles: () => ({ threadTitles: {} }),
  });

  await waitFor(() =>
    expect(slot.queryByText("The Dismissed filter label is clipped")).not.toBeNull(),
  );
  expect(slot.queryByRole("textbox")).toBeNull();
  expect(slot.container.textContent).toContain("annotations chip");
  // bb could not read the source thread.
  await waitFor(() =>
    expect(slot.queryByRole("heading", { name: "Unavailable thread" })).not.toBeNull(),
  );
});

const settingsBb = {
  route: "/settings",
  routeLabel: "settings",
  threadId: null,
  projectId: null,
  pluginId: null,
  surface: null,
};

test("opening and refreshing a page group needs only the annotation list", async () => {
  const slot = render({
    listAnnotations: () => ({ annotations: [annotation({ bb: settingsBb })], routings: {} }),
    listSessions: () => ({ sessions: [] }),
  });
  await waitFor(() => expect(slot.queryByRole("heading", { name: "Settings" })).not.toBeNull());
  await slot.emitRealtime("annotations", { type: "routing" });
  await waitFor(() =>
    expect(slot.inspection.rpcCalls.map((call) => call.method)).toEqual([
      "listAnnotations",
      "listAnnotations",
    ]),
  );
});

test("a failed refresh of the same filter keeps the loaded list and offers Retry", async () => {
  let calls = 0;
  const slot = render({
    listAnnotations: () => {
      calls += 1;
      if (calls === 2) throw new Error("server unreachable");
      return { annotations: [annotation({ bb: settingsBb })], routings: {} };
    },
  });

  await waitFor(() => expect(slot.queryByRole("heading", { name: "Settings" })).not.toBeNull());

  // A realtime change refetches the same filter; this one fails.
  await slot.emitRealtime("annotations", { type: "annotations" });
  await waitFor(() => expect(slot.queryByRole("alert")).not.toBeNull());
  expect(slot.getByRole("alert").textContent).toContain("server unreachable");
  expect(slot.queryByText("The Dismissed filter label is clipped")).not.toBeNull();

  await act(async () => {
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  });
  await waitFor(() => expect(slot.queryByRole("alert")).toBeNull());
  expect(calls).toBe(3);
});

test("a failed filter switch drops the previous filter's cards", async () => {
  const slot = render({
    listAnnotations: (input) => {
      const statuses = (input as { statuses: string[] | null }).statuses;
      if (statuses?.includes("resolved")) throw new Error("server unreachable");
      return { annotations: [annotation({ bb: settingsBb })], routings: {} };
    },
  });

  await waitFor(() => expect(slot.queryByRole("heading", { name: "Settings" })).not.toBeNull());
  fireEvent.click(slot.getByRole("radio", { name: "Resolved" }));
  await waitFor(() => expect(slot.queryByRole("alert")).not.toBeNull());
  expect(slot.queryByText("The Dismissed filter label is clipped")).toBeNull();
  expect(slot.queryByRole("button", { name: "Resolve" })).toBeNull();
});

test("Retry after a failed first load shows loading, not the empty state", async () => {
  let calls = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slot = render({
    listAnnotations: async () => {
      calls += 1;
      if (calls === 1) throw new Error("server unreachable");
      await pending;
      return { annotations: [], routings: {} };
    },
  });

  await waitFor(() => expect(slot.queryByRole("alert")).not.toBeNull());
  await act(async () => {
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  });
  expect(slot.queryByText("Nothing open.")).toBeNull();
  expect(slot.queryByLabelText("Loading annotations")).not.toBeNull();

  await act(async () => release());
  await waitFor(() => expect(slot.queryByText("Nothing open.")).not.toBeNull());
});

test("a failed title lookup settles the heading instead of shimmering", async () => {
  const slot = render({
    listAnnotations: () => ({ annotations: [annotation()], routings: {} }),
    resolveThreadTitles: () => {
      throw new Error("server unreachable");
    },
  });

  await waitFor(() =>
    expect(slot.queryByRole("heading", { name: "Unavailable thread" })).not.toBeNull(),
  );
  expect(slot.queryByLabelText("Loading thread title")).toBeNull();
});

test("a first load that fails shows the error with Retry instead of an empty state", async () => {
  const slot = render({
    listAnnotations: () => {
      throw new Error("server unreachable");
    },
  });

  await waitFor(() => expect(slot.queryByRole("alert")).not.toBeNull());
  expect(slot.queryByRole("button", { name: "Retry" })).not.toBeNull();
  expect(slot.queryByText("Nothing open.")).toBeNull();
});

test("each filter has its own empty line", async () => {
  const slot = render({ listAnnotations: () => ({ annotations: [], routings: {} }) });

  await waitFor(() => expect(slot.queryByText("Nothing open.")).not.toBeNull());
  expect(slot.queryByRole("button", { name: "Start annotating" })).not.toBeNull();

  fireEvent.click(slot.getByRole("radio", { name: "Dismissed" }));
  await waitFor(() => expect(slot.queryByText("Nothing dismissed.")).not.toBeNull());
  expect(slot.queryByRole("button", { name: "Start annotating" })).toBeNull();
});

test("the header counts what the Open filter lists", async () => {
  const slot = renderSlot(
    { component: AnnotationPanelHeader },
    {},
    {
      pluginId: "agentation",
      rpc: {
        getConfig: () => ({
          config: { toolbarEnabled: true },
          counts: { pending: 3, acknowledged: 1, resolved: 2, dismissed: 0, total: 6 },
        }),
      },
    },
  );

  await waitFor(() => expect(slot.queryByText("4 open")).not.toBeNull());
});

test("the page claims nothing before its annotations arrive", async () => {
  const slot = await mountUnanswered(renderSlot, { component: AnnotationPanel }, {});
  expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
});

test("a badge holds the thread's name open until bb answers, then says a thread it cannot read", async () => {
  let answer!: (value: unknown) => void;
  const routing: AnnotationRouting = {
    annotationId: "ann_1",
    updatedAt: "2026-10-23T00:00:00.000Z",
    state: "assigned",
    threadId: "thr_dst",
    dispatchId: "dsp_1",
  };
  const slot = render({
    listAnnotations: () => ({ annotations: [annotation()], routings: { ann_1: routing } }),
    resolveThreadTitles: () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  });
  const label = await slot.findByText("sent to");
  expect(label.parentElement?.querySelector(".animate-pulse")).not.toBeNull();
  expect(slot.queryByText("sent to a thread")).toBeNull();

  await act(async () => answer({ threadTitles: { thr_src: "Critique agentation" } }));
  expect(await slot.findByText("sent to a thread")).toBeTruthy();
});
