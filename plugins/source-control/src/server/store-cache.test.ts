import { expect, onTestFinished, test } from "vite-plus/test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { openStore } from "./store.ts";

test("settling a thread on the branch it already has writes nothing", () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  const writes = () =>
    (bb.storage.database().prepare("SELECT total_changes() AS n").get() as { n: number }).n;
  const start = writes();
  expect(store.setBranch("thr-a", null)).toBe(false);
  expect(writes()).toBe(start);
  expect(store.setBranch("thr-a", "feat/a")).toBe(true);
  const settled = writes();
  expect(settled).toBe(start + 1);
  expect(store.setBranch("thr-a", "feat/a")).toBe(false);
  expect(writes()).toBe(settled);
  expect(store.setBranch("thr-a", null)).toBe(true);
  expect(store.branch("thr-a")).toBeNull();
});
