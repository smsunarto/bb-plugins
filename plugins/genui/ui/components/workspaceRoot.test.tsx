// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiRuntimeContext, type UiRuntime } from "../runtime";
import { useWorkspaceRoot } from "./kit";

// bb's thread and environment caches, as the two hooks read them.
const bb = vi.hoisted(() => ({
  threads: new Map<string, { environmentId: string | null; workEnvironmentIds: string[] }>(),
  environments: new Map<string, { status: string; path: string }>(),
  asked: { threads: [] as string[], environments: [] as string[] },
}));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  experimental_useThread: (threadId: string) => {
    bb.asked.threads.push(threadId);
    const thread = bb.threads.get(threadId);
    return thread === undefined
      ? { status: "notFound", thread: null }
      : { status: "ready", thread };
  },
  experimental_useEnvironment: (environmentId: string) => {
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

function Root({ needed }: { needed: boolean }) {
  return <output>{useWorkspaceRoot(needed) ?? "none"}</output>;
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  bb.threads.clear();
  bb.environments.clear();
  bb.asked = { threads: [], environments: [] };
  bb.threads.set("thr_own", { environmentId: "env_own", workEnvironmentIds: [] });
  bb.threads.set("thr_harness", {
    environmentId: null,
    workEnvironmentIds: ["env_tree", "env_old"],
  });
  bb.threads.set("thr_waiting", { environmentId: null, workEnvironmentIds: ["env_new"] });
  bb.environments.set("env_own", { status: "ready", path: "/work/repo" });
  bb.environments.set("env_tree", { status: "ready", path: "/work/tree" });
  bb.environments.set("env_new", { status: "creating", path: "/work/new" });
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function rootOf(threadId: string | null, needed = true): string | null | undefined {
  act(() =>
    root.render(
      <UiRuntimeContext value={runtime(threadId)}>
        <Root needed={needed} />
      </UiRuntimeContext>,
    ),
  );
  return container.querySelector("output")?.textContent;
}

describe("useWorkspaceRoot", () => {
  it("is the thread's own checkout", () => {
    expect(rootOf("thr_own")).toBe("/work/repo");
  });

  it("is a harness thread's first work environment, once it is ready", () => {
    expect(rootOf("thr_harness")).toBe("/work/tree");
    expect(rootOf("thr_waiting")).toBe("none");
    bb.environments.set("env_new", { status: "ready", path: "/work/new" });
    expect(rootOf("thr_waiting")).toBe("/work/new");
  });

  it("asks bb nothing when no path needs it, or outside a thread", () => {
    expect(rootOf("thr_own", false)).toBe("none");
    expect(rootOf(null)).toBe("none");
    expect(new Set([...bb.asked.threads, ...bb.asked.environments])).toEqual(new Set([""]));
  });
});
