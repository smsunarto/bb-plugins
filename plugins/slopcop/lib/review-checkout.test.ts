import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vite-plus/test";
import { registerReviewCheckout } from "./review-checkout";

const HEAD = "3".repeat(40);
const SOURCE = "/repos/example";

function setup() {
  const { bb, harness } = createFakePluginHost({
    experimental_hostEntry: true,
    experimental_callHostRpc: (call) => {
      if (call.method === "resolveSource") return { source: SOURCE };
      if (call.method === "prepare") return { path: (call.input as { path: string }).path };
      return {};
    },
  });
  registerReviewCheckout(bb);
  const provider = harness.inspection.registrations.environmentProviders.get("slopcop-review");
  if (provider?.apiVersion !== 2) throw new Error("slopcop-review is not on contract v2");
  const calls = () =>
    harness.inspection.experimental_hostRpcCalls.map(({ method, input }) => ({ method, input }));
  return { provider, calls };
}

type Provider = ReturnType<typeof setup>["provider"];

// Only the members create reads; core supplies the rest.
function createContext(
  provider: Provider,
  environmentId: string,
  steps: string[] = [],
  pathKey = "thr_review",
) {
  return {
    host: { id: "host_1" },
    environment: { id: environmentId, name: null, projectId: "prj_1" },
    gitRemote: "git@github.com:example/example.git",
    projectCheckout: null,
    pathKey,
    inputs: { number: 7, head: HEAD, base: "main" },
    report: { step: (text: string) => steps.push(text), log: () => {} },
    signal: new AbortController().signal,
  } as unknown as Parameters<Provider["create"]>[0];
}

it("pins the PR head with a ref named by bb's path key", async () => {
  const { provider, calls } = setup();
  const steps: string[] = [];

  const result = await provider.create(createContext(provider, "env_review", steps));

  const resource = {
    source: SOURCE,
    path: "/repos/.slopcop-reviews/thr_review",
    ref: "refs/slopcop/thr_review",
  };
  expect(result).toEqual({
    status: "created",
    path: resource.path,
    ownsPath: true,
    resource,
    mergeBaseBranch: HEAD,
  });
  expect(calls()).toEqual([
    {
      method: "resolveSource",
      input: { remote: "git@github.com:example/example.git", preferred: null },
    },
    { method: "prepare", input: { ...resource, number: 7, head: HEAD, base: "main" } },
  ]);
  expect(steps).toEqual(["Finding a clone of the repository", "Checking out the PR head"]);
});

it("names the ref by the path key, not the environment", async () => {
  const { provider, calls } = setup();

  await provider.create(createContext(provider, "env_first"));
  await provider.create(createContext(provider, "env_retry"));

  const refs = calls()
    .filter((call) => call.method === "prepare")
    .map((call) => (call.input as { ref: string }).ref);
  expect(refs).toEqual(["refs/slopcop/thr_review", "refs/slopcop/thr_review"]);
});

it("accepts a per-attempt path key", async () => {
  const { provider, calls } = setup();

  const result = await provider.create(createContext(provider, "env_retry", [], "thr_x-2"));

  const resource = {
    source: SOURCE,
    path: "/repos/.slopcop-reviews/thr_x-2",
    ref: "refs/slopcop/thr_x-2",
  };
  expect(result).toMatchObject({ status: "created", path: resource.path, resource });
  expect(calls().at(-1)).toEqual({
    method: "prepare",
    input: { ...resource, number: 7, head: HEAD, base: "main" },
  });
});

it("removes the worktree and its ref", async () => {
  const { provider, calls } = setup();
  const resource = {
    source: SOURCE,
    path: "/repos/.slopcop-reviews/thr_review",
    ref: "refs/slopcop/thr_review",
  };
  const context = {
    environment: { id: "env_review" },
    hostId: "host_1",
    path: resource.path,
    pathKey: "thr_review",
    resource,
    attempt: 1,
    report: { step: () => {}, log: () => {} },
    signal: new AbortController().signal,
  } as unknown as Parameters<Provider["remove"]>[0];

  expect(await provider.remove(context)).toEqual({ status: "removed" });
  expect(calls()).toEqual([{ method: "remove", input: resource }]);
});
