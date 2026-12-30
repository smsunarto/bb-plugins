import { afterEach, expect, test } from "vite-plus/test";
import type { StoredAnnotation } from "../lib/afs.ts";
import { installAgentationDom, makeStoredAnnotation } from "./fixtures.ts";

installAgentationDom();

const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { act, cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { failedRead } = await import("@bb-plugins/testing/unanswered");
const { AnnotationPanel } = await import("../components/annotation-panel.tsx");

afterEach(cleanup);

function makeAnnotation(
  id: string,
  status: StoredAnnotation["status"],
  comment: string,
): StoredAnnotation {
  return makeStoredAnnotation({ id, status, comment });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("switching filters ignores slower out-of-order listAnnotations responses", async () => {
  const openResponse = deferred<{
    annotations: StoredAnnotation[];
    routings: Record<string, never>;
  }>();
  const resolvedResponse = deferred<{
    annotations: StoredAnnotation[];
    routings: Record<string, never>;
  }>();

  const slot = renderSlot(
    { component: AnnotationPanel },
    {},
    {
      pluginId: "agentation",
      rpc: {
        listAnnotations: (input) => {
          const statuses = (input as { statuses: string[] | null }).statuses;
          if (statuses?.includes("resolved")) return resolvedResponse.promise;
          return openResponse.promise;
        },
        listSessions: () => ({ sessions: [] }),
      },
    },
  );

  // Switch from default "Open" to "Resolved" before the "Open" request resolves.
  fireEvent.click(slot.getByRole("radio", { name: "Resolved" }));

  await act(async () => {
    resolvedResponse.resolve({
      annotations: [makeAnnotation("ann_resolved", "resolved", "Resolved item")],
      routings: {},
    });
  });

  await waitFor(() => expect(slot.queryByText("Resolved item")).not.toBeNull());

  // Now the slower "Open" response arrives late; it must not overwrite the "Resolved" list.
  await act(async () => {
    openResponse.resolve({
      annotations: [makeAnnotation("ann_open", "pending", "Stale open item")],
      routings: {},
    });
    await Promise.resolve();
  });

  expect(slot.queryByText("Resolved item")).not.toBeNull();
  expect(slot.queryByText("Stale open item")).toBeNull();
});

test("a late rejection from an earlier filter does not overwrite a newer filter's data", async () => {
  const openResponse = deferred<{
    annotations: StoredAnnotation[];
    routings: Record<string, never>;
  }>();
  const resolvedResponse = deferred<{
    annotations: StoredAnnotation[];
    routings: Record<string, never>;
  }>();

  const slot = renderSlot(
    { component: AnnotationPanel },
    {},
    {
      pluginId: "agentation",
      rpc: {
        listAnnotations: (input) => {
          const statuses = (input as { statuses: string[] | null }).statuses;
          if (statuses?.includes("resolved")) return resolvedResponse.promise;
          return openResponse.promise;
        },
        listSessions: () => ({ sessions: [] }),
      },
    },
  );

  fireEvent.click(slot.getByRole("radio", { name: "Resolved" }));

  await act(async () => {
    resolvedResponse.resolve({
      annotations: [makeAnnotation("ann_resolved", "resolved", "Resolved item")],
      routings: {},
    });
  });

  await waitFor(() => expect(slot.queryByText("Resolved item")).not.toBeNull());

  await act(async () => {
    openResponse.reject(new Error("stale network failure"));
    await Promise.resolve();
  });

  expect(slot.queryByText("Resolved item")).not.toBeNull();
  expect(slot.queryByText("stale network failure")).toBeNull();
});

test("a filter shows its own loading rows, never the previous filter's result", async () => {
  const answers = {
    open: deferred<{ annotations: StoredAnnotation[]; routings: Record<string, never> }>(),
    resolved: deferred<{ annotations: StoredAnnotation[]; routings: Record<string, never> }>(),
  };
  const slot = renderSlot(
    { component: AnnotationPanel },
    {},
    {
      pluginId: "agentation",
      rpc: {
        listAnnotations: (input) =>
          (input as { statuses: string[] }).statuses.includes("resolved")
            ? answers.resolved.promise
            : answers.open.promise,
      },
    },
  );
  await act(async () => answers.open.resolve({ annotations: [], routings: {} }));
  await waitFor(() => expect(slot.queryByText("Nothing open.")).not.toBeNull());

  fireEvent.click(slot.getByRole("radio", { name: "Resolved" }));
  expect(slot.queryByText("Nothing resolved yet.")).toBeNull();
  expect(slot.queryByLabelText("Loading annotations")).not.toBeNull();

  await act(async () => answers.resolved.resolve({ annotations: [], routings: {} }));
  await waitFor(() => expect(slot.queryByText("Nothing resolved yet.")).not.toBeNull());
  expect(slot.queryByLabelText("Loading annotations")).toBeNull();
});

test("a new read after a failure shows loading instead of the old error", async () => {
  let answer: () => unknown = () => {
    throw new Error("offline");
  };
  const slot = renderSlot(
    { component: AnnotationPanel },
    {},
    { pluginId: "agentation", rpc: { listAnnotations: () => answer() } },
  );
  await slot.findByText(/Could not load annotations/u);

  // Reconnecting starts the read by itself; Retry was not pressed.
  const second = deferred<unknown>();
  answer = () => second.promise;
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  await slot.behavior.setRealtimeConnectionState("connected");
  expect(slot.queryByRole("alert")).toBeNull();
  expect(slot.queryByLabelText("Loading annotations")).not.toBeNull();

  await act(async () => second.reject(new Error("still offline")));
  await slot.findByText(/still offline/u);
  expect(slot.queryByLabelText("Loading annotations")).toBeNull();
  expect(slot.queryByRole("button", { name: "Retry" })).not.toBeNull();
});

test("Retry, and coming back to a filter that failed, both show loading", async () => {
  const { read, retry } = failedRead();
  const mounted = () =>
    renderSlot(
      { component: AnnotationPanel },
      {},
      { pluginId: "agentation", rpc: { listAnnotations: read } },
    );
  await retry(mounted().container);
  cleanup();

  let open = 0;
  // Ended below: the panel shares its running read with later mounts.
  const rest = deferred<unknown>();
  const slot = renderSlot(
    { component: AnnotationPanel },
    {},
    {
      pluginId: "agentation",
      rpc: {
        listAnnotations: (input) => {
          const statuses = (input as { statuses: string[] | null }).statuses;
          if (statuses?.includes("pending") && open++ === 0) throw new Error("offline");
          return rest.promise;
        },
      },
    },
  );
  await slot.findByText(/Could not load annotations/u);
  fireEvent.click(slot.getByRole("radio", { name: "Resolved" }));
  await act(async () => {});
  fireEvent.click(slot.getByRole("radio", { name: "Open" }));
  await act(async () => {});
  expect(slot.queryByRole("alert")).toBeNull();
  expect(slot.queryByLabelText("Loading annotations")).not.toBeNull();
  await act(async () => rest.resolve({ annotations: [], routings: {} }));
});
