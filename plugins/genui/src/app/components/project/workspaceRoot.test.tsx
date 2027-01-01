// @vitest-environment jsdom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { UiRuntimeContext, type UiRuntime } from "../../block/runtime";
import { useWorkspaceRoot } from "../kit/paths";

// bb's live thread and environment state, as experimental_useThread and
// experimental_useEnvironment report it: a change re-renders every reader.
const bb = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let version = 0;
  return {
    threads: new Map<string, { environmentId: string | null; workEnvironmentIds: string[] }>(),
    environments: new Map<string, { status: string; path: string }>(),
    asked: { threads: [] as string[], environments: [] as string[] },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    version: () => version,
    publish() {
      version += 1;
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  experimental_useThread: (threadId: string) => {
    useSyncExternalStore(bb.subscribe, bb.version);
    bb.asked.threads.push(threadId);
    const thread = bb.threads.get(threadId);
    return thread === undefined
      ? { status: "notFound", thread: null }
      : { status: "ready", thread: { ...thread } };
  },
  experimental_useEnvironment: (environmentId: string) => {
    useSyncExternalStore(bb.subscribe, bb.version);
    bb.asked.environments.push(environmentId);
    const environment = bb.environments.get(environmentId);
    return environment === undefined
      ? { status: "notFound", environment: null }
      : { status: "ready", environment: { id: environmentId, ...environment } };
  },
}));

const runtime = (threadId: string | null): UiRuntime => ({
  setValue() {},
  run: async () => {},
  openFile: null,
  loadImage: null,
  holdHeight: () => () => {},
  readText: null,
  loadVideo: null,
  superseded: false,
  threadId,
  blockKey: null,
});

/** A report showing the root it would read paths against, with the resolver rendered beside it. */
function Report({ needed }: { needed: boolean }) {
  const { root, pending, resolver } = useWorkspaceRoot(needed);
  return (
    <>
      {resolver}
      <output>{root ?? (pending ? "pending" : "none")}</output>
    </>
  );
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  bb.asked = { threads: [], environments: [] };
  bb.threads.clear();
  bb.environments.clear();
  bb.threads.set("thr_own", { environmentId: "env_own", workEnvironmentIds: [] });
  bb.threads.set("thr_harness", { environmentId: null, workEnvironmentIds: ["env_tree"] });
  bb.environments.set("env_own", { status: "ready", path: "/work/repo" });
  bb.environments.set("env_tree", { status: "creating", path: "/work/tree" });
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

/** Renders the report in place (the same root, so the same mounted resolver) and returns the root it shows. */
function show(threadId: string | null, needed = true): string | null | undefined {
  act(() =>
    root.render(
      <UiRuntimeContext value={runtime(threadId)}>
        <Report needed={needed} />
      </UiRuntimeContext>,
    ),
  );
  return container.querySelector("output")?.textContent;
}

function publish(change: () => void) {
  act(() => {
    change();
    bb.publish();
  });
}

describe("useWorkspaceRoot", () => {
  it("is the thread's own checkout", () => {
    expect(show("thr_own")).toBe("/work/repo");
  });

  it("follows a harness thread's work environment from creating to ready under the same id, without remounting", () => {
    expect(show("thr_harness")).toBe("pending");
    publish(() => bb.environments.set("env_tree", { status: "ready", path: "/work/tree" }));
    expect(container.querySelector("output")?.textContent).toBe("/work/tree");
  });

  it("follows a thread that is given a work environment after it rendered", () => {
    bb.threads.set("thr_late", { environmentId: null, workEnvironmentIds: [] });
    expect(show("thr_late")).toBe("none");
    publish(() =>
      bb.threads.set("thr_late", { environmentId: null, workEnvironmentIds: ["env_own"] }),
    );
    expect(container.querySelector("output")?.textContent).toBe("/work/repo");
  });

  it("reads and subscribes to nothing when no path needs a root, or outside a thread", () => {
    for (let index = 0; index < 25; index += 1) {
      bb.threads.set(`thr_${index}`, { environmentId: "env_own", workEnvironmentIds: [] });
      expect(show(`thr_${index}`, false)).toBe("none");
    }
    expect(show(null)).toBe("none");
    expect(bb.asked).toEqual({ threads: [], environments: [] });
  });
});
