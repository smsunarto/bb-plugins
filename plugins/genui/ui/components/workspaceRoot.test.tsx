// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiRuntimeContext, type UiRuntime } from "../runtime";
import { useWorkspaceRoot } from "./kit";

// bb's thread cache (experimental_useThread) and its environments API, recording what is asked.
const bb = vi.hoisted(() => ({
  threads: new Map<string, { environmentId: string | null; workEnvironmentIds: string[] }>(),
  environments: new Map<string, { status: string; path: string }>(),
  watched: [] as string[],
  read: [] as string[],
}));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  experimental_useThread: (threadId: string) => {
    bb.watched.push(threadId);
    const thread = bb.threads.get(threadId);
    return thread === undefined
      ? { status: "notFound", thread: null }
      : { status: "ready", thread };
  },
  experimental_useEnvironment: () => {
    throw new Error("the root needs no environment subscription");
  },
  useSdk: () => ({
    environments: {
      get: async ({ environmentId }: { environmentId: string }) => {
        bb.read.push(environmentId);
        const environment = bb.environments.get(environmentId);
        if (environment === undefined) throw new Error("404");
        return { id: environmentId, ...environment };
      },
    },
  }),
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

function Shown({ needed }: { needed: boolean }) {
  return <output>{useWorkspaceRoot(needed) ?? "none"}</output>;
}

let container: HTMLDivElement;
let root: Root | null = null;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  bb.watched = [];
  bb.read = [];
  bb.threads.set("thr_own", { environmentId: "env_own", workEnvironmentIds: [] });
  bb.threads.set("thr_harness", {
    environmentId: null,
    workEnvironmentIds: ["env_tree", "env_old"],
  });
  bb.threads.set("thr_waiting", { environmentId: null, workEnvironmentIds: ["env_new"] });
  bb.threads.set("thr_quiet", { environmentId: "env_own", workEnvironmentIds: [] });
  bb.environments.set("env_own", { status: "ready", path: "/work/repo" });
  bb.environments.set("env_tree", { status: "ready", path: "/work/tree" });
  bb.environments.set("env_new", { status: "creating", path: "/work/new" });
  container = document.createElement("div");
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
});

/** Mounts a fresh block reading the root, and lets its read settle. */
async function rootOf(threadId: string | null, needed = true): Promise<string | null | undefined> {
  act(() => root?.unmount());
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <UiRuntimeContext value={runtime(threadId)}>
        <Shown needed={needed} />
      </UiRuntimeContext>,
    );
  });
  await act(async () => {});
  return container.querySelector("output")?.textContent;
}

describe("useWorkspaceRoot", () => {
  it("is the thread's own checkout", async () => {
    expect(await rootOf("thr_own")).toBe("/work/repo");
  });

  it("is a harness thread's first work environment, once it is ready, asked again on the next mount", async () => {
    expect(await rootOf("thr_harness")).toBe("/work/tree");
    expect(await rootOf("thr_waiting")).toBe("none");
    bb.environments.set("env_new", { status: "ready", path: "/work/new" });
    expect(await rootOf("thr_waiting")).toBe("/work/new");
  });

  it("reads and watches nothing when no path needs it, or outside a thread", async () => {
    expect(await rootOf("thr_quiet", false)).toBe("none");
    expect(await rootOf(null)).toBe("none");
    expect(new Set(bb.watched)).toEqual(new Set([""]));
    expect(bb.read).toEqual([]);
  });
});
